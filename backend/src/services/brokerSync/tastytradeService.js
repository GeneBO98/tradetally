/**
 * tastytrade broker sync (credential broker, see credentialBrokers.js).
 *
 * Auth: the user creates a personal OAuth application in their own
 * tastytrade account, creates a personal grant, and gives us the client
 * secret plus the grant's refresh token. Personal-grant refresh tokens do not
 * expire and are not rotated by a refresh, so nothing is written back to the
 * stored bundle. Access tokens last 15 minutes and are minted per sync.
 * Multi-user redirect OAuth would need tastytrade's third-party partner
 * verification, which this integration does not depend on.
 *
 * Import path: like Tradovate, API transactions are reshaped into the
 * tastytrade CSV export's columns and run through the CSV parser
 * (utils/csv/parsers/tastytrade.js) with the user's existing positions and
 * executions, then imported by ibkrService.importTrades. That keeps symbol,
 * OCC and position-key normalisation identical to CSV imports (so the two
 * dedupe), continues positions opened in an earlier sync, and closes them on
 * the existing trade instead of creating a second one. Crypto is built into
 * flat-to-flat round trips here (buildCryptoTrades) because the CSV parser
 * reads quantities as integers.
 *
 * Only `Trade` transactions are imported, matching the CSV parser, which
 * skips Receive Deliver rows (assignment, exercise, expiration). Expired
 * options are closed by brokerSync/index.js closeExpiredOptions.
 *
 * Docs (fetched 2026-12-01):
 *   https://developer.tastytrade.com/docs/authentication/oauth2
 *   https://developer.tastytrade.com/docs/concepts/instruments-and-symbology/
 *   https://developer.tastytrade.com/docs/guides/rate-limits-and-backoff
 *   https://developer.tastytrade.com/openapi/transactions.json
 *   https://developer.tastytrade.com/openapi/accounts-and-customers.json
 *   https://developer.tastytrade.com/openapi/instruments.json
 */
const { normalizePositionQuantity, addQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const { parseTastytradeTransactions } = require('../../utils/csv/parsers/tastytrade');
const { getFuturesPointValue, getFuturesTickSize, extractUnderlyingFromFuturesSymbol } = require('../../utils/futuresUtils');

const USER_AGENT = 'tradetally/1.0';
const PER_PAGE = 2000;
const MAX_PAGES = 500;
const MAX_RETRIES = 3;
const DEFAULT_HISTORY_START = '2011-01-01';

const API_BASES = {
  live: 'https://api.tastyworks.com',
  sandbox: 'https://api.cert.tastyworks.com'
};

function getApiBase(environment = 'live') {
  return API_BASES[environment] || API_BASES.live;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Debit is a cost, Credit a rebate; amounts arrive unsigned. */
function signedCost(amount, effect) {
  const value = Math.abs(toNumber(amount));
  return String(effect || '').toLowerCase() === 'credit' ? -value : value;
}

function maskAccount(accountNumber) {
  const value = String(accountNumber || '');
  return value ? `****${value.slice(-4)}` : null;
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

/** "2022-12-05" -> "12/05/2022", the CSV parser's Expiration Date format. */
function toCsvDate(isoDate) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[2]}/${match[3]}/${match[1]}` : '';
}

/** "/ESZ2" -> "ESZ2" (TradeTally futures symbols carry no slash). */
function stripFuturesSlash(symbol) {
  return String(symbol || '').trim().replace(/^\.?\//, '').toUpperCase();
}

/**
 * OCC equity option symbol: 6-char padded root, YYMMDD, C/P, strike*1000.
 * e.g. "AAPL  220617P00150000".
 */
function parseEquityOptionSymbol(symbol) {
  const match = String(symbol || '').match(/^(.{1,6}?)\s*(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
  if (!match) return null;
  const [, root, yy, mm, dd, callPut, strike] = match;
  return {
    underlying: root.trim().toUpperCase(),
    expirationDate: `20${yy}-${mm}-${dd}`,
    optionType: callPut === 'C' ? 'call' : 'put',
    strikePrice: Number(strike) / 1000
  };
}

/**
 * tastytrade future option symbol: "./ESZ2 E1AZ2 221205P3720".
 * Leading "./", future contract, option product code, YYMMDD, C/P, strike.
 */
function parseFutureOptionSymbol(symbol) {
  const match = String(symbol || '').trim().match(/^\.\/(\S+)\s+(\S+)\s+(\d{2})(\d{2})(\d{2})([CP])(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const [, future, optionCode, yy, mm, dd, callPut, strike] = match;
  return {
    futureSymbol: `/${future.toUpperCase()}`,
    optionCode,
    expirationDate: `20${yy}-${mm}-${dd}`,
    optionType: callPut === 'C' ? 'call' : 'put',
    strikePrice: Number(strike)
  };
}

function cryptoBase(symbol) {
  const [base] = String(symbol || '').toUpperCase().split('/');
  return base || null;
}

function instrumentKind(instrumentType) {
  const type = String(instrumentType || '').toLowerCase();
  if (type === 'equity option') return 'equity_option';
  if (type === 'future option') return 'future_option';
  if (type === 'future') return 'future';
  if (type === 'cryptocurrency') return 'crypto';
  if (type === 'equity') return 'equity';
  return 'other';
}

function positionKey(position) {
  if (position.instrumentType === 'option' && position.strikePrice != null && position.expirationDate && position.optionType) {
    const expiration = position.expirationDate instanceof Date
      ? position.expirationDate.toISOString().split('T')[0]
      : String(position.expirationDate).split('T')[0];
    return `${position.symbol}_${parseFloat(position.strikePrice)}_${expiration}_${position.optionType}`;
  }
  return position.symbol;
}

function authError(message, { needsReauth = false } = {}) {
  const error = new Error(message);
  error.authFailed = true;
  // The grant itself was rejected: only a new grant fixes it.
  if (needsReauth) error.needsReauth = true;
  return error;
}

/**
 * A new error in place of an axios error, which carries the request config:
 * the token request body (client secret, refresh token) or the Bearer header.
 */
function requestError(error, transient) {
  const status = error.response?.status;
  const safe = new Error(status
    ? `tastytrade request failed (HTTP ${status})`
    : 'tastytrade could not be reached');
  if (status) safe.status = status;
  if (transient) safe.transient = true;
  return safe;
}

class TastytradeService extends OAuthBrokerBase {
  constructor() {
    super({
      brokerType: 'tastytrade',
      displayName: 'tastytrade',
      logPrefix: 'TASTYTRADE'
    });

    this.descriptor = {
      brokerType: 'tastytrade',
      displayName: 'tastytrade',
      category: 'stocks',
      abbrev: 'TT',
      tagline: 'Stocks, options, futures and crypto',
      docsUrl: 'https://developer.tastytrade.com/docs/authentication/oauth2',
      credentialFields: [
        {
          key: 'clientSecret',
          label: 'Client secret',
          type: 'password',
          required: true,
          help: 'Shown once when you create the OAuth application.'
        },
        {
          key: 'refreshToken',
          label: 'Refresh token',
          type: 'textarea',
          required: true,
          help: 'From Manage > Create grant on your OAuth application.'
        },
        {
          key: 'accountNumber',
          label: 'Account number',
          type: 'text',
          required: false,
          help: 'Optional. Leave blank to sync every account the grant can read.'
        }
      ],
      environments: [
        { value: 'live', label: 'Live' },
        { value: 'sandbox', label: 'Sandbox' }
      ],
      setupSteps: [
        'Turn on two-factor authentication in tastytrade (My Profile > Security). tastytrade requires it for API grants.',
        'Go to My Profile > API > OAuth Applications and create a new OAuth client. Select only the read scope.',
        'Copy the client secret. tastytrade shows it only once.',
        'Open the application, choose Manage, then Create grant, and copy the refresh token.',
        'Paste the client secret and refresh token here. Deleting the grant in tastytrade revokes access.'
      ]
    };
  }

  isEnabled() {
    return true;
  }

  headers(accessToken = null) {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return headers;
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  backoffMs(attempt) {
    const base = Math.min(1000 * (2 ** attempt), 15000);
    return base + Math.floor(Math.random() * 500);
  }

  /** Exchange the personal-grant refresh token for a 15-minute access token. */
  async getAccessToken(credentials, environment = 'live') {
    const body = {
      grant_type: 'refresh_token',
      refresh_token: credentials.refreshToken,
      client_secret: credentials.clientSecret,
      scope: 'read'
    };

    for (let attempt = 0; ; attempt++) {
      try {
        const response = await axios.post(`${getApiBase(environment)}/oauth/token`, body, {
          headers: this.headers(),
          timeout: 15000,
          maxRedirects: 0
        });
        const token = response.data?.access_token;
        if (!token) throw new Error('tastytrade did not return an access token');
        return token;
      } catch (error) {
        const status = error.response?.status;
        if (status === 400 || status === 401 || status === 403) {
          throw authError('tastytrade rejected the client secret or refresh token. Create a new grant in tastytrade and reconnect.', { needsReauth: true });
        }
        const transient = !status || status === 408 || status === 429 || status >= 500;
        if (transient && attempt < MAX_RETRIES) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw requestError(error, transient);
      }
    }
  }

  /**
   * GET with capped, jittered backoff (tastytrade's 429s carry no rate-limit
   * headers). A 401 mid-sync means the 15-minute token lapsed: re-mint once.
   */
  async apiGet(session, path, params = {}) {
    const url = `${getApiBase(session.environment)}${path}`;
    let reminted = false;

    for (let attempt = 0; ; attempt++) {
      try {
        return await axios.get(url, {
          headers: this.headers(session.accessToken),
          params,
          paramsSerializer: { indexes: null },
          timeout: 30000,
          maxRedirects: 0
        });
      } catch (error) {
        const status = error.response?.status;
        if (status === 401 && !reminted) {
          reminted = true;
          session.accessToken = await this.getAccessToken(session.credentials, session.environment);
          attempt--;
          continue;
        }
        if (status === 401 || status === 403) {
          throw authError('tastytrade denied access. Check that the grant has the read scope and has not been deleted.');
        }
        const transient = !status || status === 408 || status === 429 || status >= 500;
        if (transient && attempt < MAX_RETRIES) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw requestError(error, transient);
      }
    }
  }

  async listAccounts(session) {
    const response = await this.apiGet(session, '/customers/me/accounts');
    const items = Array.isArray(response.data?.data?.items) ? response.data.data.items : [];
    return items
      .map(item => ({
        accountNumber: item?.account?.['account-number'] || null,
        nickname: item?.account?.nickname || null,
        accountType: item?.account?.['account-type-name'] || null,
        isClosed: item?.account?.['is-closed'] === true,
        openedAt: item?.account?.['opened-at'] || null,
        authority: item?.['authority-level'] || null
      }))
      .filter(account => account.accountNumber);
  }

  /**
   * external_account_id for the connection upsert. One requested account is
   * its own identity. An all-accounts grant is identified by the login's
   * first-opened account (closed accounts stay listed), which stays the same
   * when the login opens another account, so reconnecting refreshes this
   * connection instead of creating a second one that syncs the same history,
   * and differs between two logins, so one never overwrites the other.
   */
  connectionIdentity(accounts, requested) {
    if (requested) return accounts.length === 1 ? accounts[0].accountNumber : String(requested).trim().toUpperCase();
    const openedMs = account => {
      const ms = Date.parse(account.openedAt || '');
      return Number.isFinite(ms) ? ms : Infinity;
    };
    const [first] = [...accounts].sort((a, b) => (openedMs(a) - openedMs(b))
      || String(a.accountNumber).localeCompare(String(b.accountNumber)));
    return first ? first.accountNumber : null;
  }

  selectAccounts(accounts, requested) {
    if (!requested) return accounts;
    const wanted = String(requested).trim().toUpperCase();
    return accounts.filter(account => String(account.accountNumber).toUpperCase() === wanted);
  }

  async validateCredentials(credentials = {}, environment = 'live') {
    if (!credentials.clientSecret || !credentials.refreshToken) {
      return { valid: false, message: 'tastytrade client secret and refresh token are required' };
    }

    try {
      const session = {
        credentials,
        environment,
        accessToken: await this.getAccessToken(credentials, environment)
      };
      const accounts = this.selectAccounts(await this.listAccounts(session), credentials.accountNumber);
      if (accounts.length === 0) {
        return {
          valid: false,
          message: credentials.accountNumber
            ? 'That account number is not available to this tastytrade grant'
            : 'This tastytrade grant has no accounts'
        };
      }

      const single = accounts.length === 1 ? accounts[0] : null;
      return {
        valid: true,
        message: 'tastytrade connection is valid',
        accountId: this.connectionIdentity(accounts, credentials.accountNumber),
        accountLabel: single
          ? `tastytrade ${single.nickname || maskAccount(single.accountNumber)}`
          : `tastytrade (${accounts.length} accounts)`,
        metadata: {
          accounts: accounts.map(account => ({
            account: maskAccount(account.accountNumber),
            nickname: account.nickname,
            type: account.accountType,
            closed: account.isClosed
          }))
        }
      };
    } catch (error) {
      if (error.authFailed) return { valid: false, message: error.message };
      if (error.status === 429) {
        return { valid: false, message: 'tastytrade rate limit reached. Please wait and try again.' };
      }
      return {
        valid: false,
        message: error.transient
          ? 'tastytrade is temporarily unavailable. Please try again shortly.'
          : `Unable to validate tastytrade credentials: ${error.message}`
      };
    }
  }

  async fetchTransactions(session, accountNumber, { startDate, endDate }) {
    const transactions = [];
    const path = `/accounts/${encodeURIComponent(accountNumber)}/transactions`;
    let page = 0;
    let totalPages = 1;

    while (page < totalPages) {
      if (page >= MAX_PAGES) {
        throw new Error('tastytrade transaction history exceeded the maximum supported page count');
      }
      const params = {
        'per-page': PER_PAGE,
        'page-offset': page,
        sort: 'Asc',
        type: 'Trade',
        'start-date': startDate
      };
      if (endDate) params['end-date'] = endDate;

      const response = await this.apiGet(session, path, params);
      const items = Array.isArray(response.data?.data?.items) ? response.data.data.items : [];
      transactions.push(...items);

      const reported = Number(response.data?.pagination?.['total-pages']);
      totalPages = Number.isFinite(reported) ? reported : (items.length === PER_PAGE ? page + 2 : page + 1);
      if (items.length === 0) break;
      page++;
    }

    return transactions;
  }

  /** notional-multiplier for a futures contract, from tastytrade then futuresUtils. */
  async getFuturesMultiplier(session, futureSymbol, cache) {
    const symbol = `/${stripFuturesSlash(futureSymbol)}`;
    if (cache.has(symbol)) return cache.get(symbol);

    const root = extractUnderlyingFromFuturesSymbol(symbol);
    let result = { pointValue: null, productCode: root, tickSize: null };
    try {
      const response = await this.apiGet(session, `/instruments/futures/${encodeURIComponent(symbol)}`);
      const data = response.data?.data || {};
      const multiplier = toNumber(data['notional-multiplier']);
      result = {
        pointValue: multiplier > 0 ? multiplier : null,
        productCode: data['product-code'] || root,
        tickSize: toNumber(data['tick-size']) || null
      };
    } catch (error) {
      if (error.authFailed) throw error;
      // Expired or unknown contracts fall back to the shared contract table.
    }

    if (!result.pointValue && result.productCode) {
      result.pointValue = getFuturesPointValue(result.productCode);
    }
    if (!result.tickSize && result.productCode) {
      result.tickSize = getFuturesTickSize(result.productCode);
    }
    cache.set(symbol, result);
    return result;
  }

  /**
   * Reshape one API transaction into the tastytrade CSV export's columns.
   * Multiplier is '1' so Average Price passes through as the per-unit price
   * untouched; the real contract multiplier is applied after parsing.
   * Returns null for rows the CSV parser path does not handle.
   */
  async toCsvRecord(session, transaction, multiplierCache, warnings) {
    const kind = instrumentKind(transaction['instrument-type']);
    const quantity = Math.abs(normalizePositionQuantity(toNumber(transaction.quantity)));
    const price = Math.abs(toNumber(transaction.price));
    if (!quantity || !transaction['executed-at'] || !transaction.action) return null;

    if (kind !== 'equity' && !Number.isInteger(quantity)) {
      warnings.add(`Skipped fractional ${transaction['instrument-type'] || ''} quantities (${transaction.symbol}).`);
      return null;
    }

    const fees = signedCost(transaction['clearing-fees'], transaction['clearing-fees-effect'])
      + signedCost(transaction['regulatory-fees'], transaction['regulatory-fees-effect'])
      + signedCost(transaction['proprietary-index-option-fees'], transaction['proprietary-index-option-fees-effect'])
      + signedCost(transaction['currency-conversion-fees'], transaction['currency-conversion-fees-effect'])
      + signedCost(transaction['other-charge'], transaction['other-charge-effect']);
    const commission = signedCost(transaction.commission, transaction['commission-effect']);

    const record = {
      Date: transaction['executed-at'],
      Type: 'Trade',
      'Sub Type': transaction['transaction-sub-type'] || transaction.action,
      Action: transaction.action,
      Symbol: transaction.symbol,
      'Instrument Type': transaction['instrument-type'],
      Quantity: String(quantity),
      'Average Price': String(price),
      Commissions: String(Math.max(0, commission)),
      Fees: String(Math.max(0, fees)),
      Multiplier: '1',
      'Root Symbol': '',
      'Underlying Symbol': '',
      'Expiration Date': '',
      'Strike Price': '',
      'Call or Put': '',
      Currency: transaction.currency || 'USD'
    };
    const meta = { kind, multiplier: 1, pointValue: null, productCode: null, tickSize: null };

    if (kind === 'equity') {
      record['Root Symbol'] = String(transaction.symbol || '').toUpperCase();
      record['Underlying Symbol'] = record['Root Symbol'];
    } else if (kind === 'equity_option') {
      const occ = parseEquityOptionSymbol(transaction.symbol);
      if (!occ) {
        warnings.add(`Skipped an option with an unrecognised symbol (${transaction.symbol}).`);
        return null;
      }
      const underlying = String(transaction['underlying-symbol'] || occ.underlying).toUpperCase();
      record['Root Symbol'] = underlying;
      record['Underlying Symbol'] = underlying;
      record['Expiration Date'] = toCsvDate(occ.expirationDate);
      record['Strike Price'] = String(occ.strikePrice);
      record['Call or Put'] = occ.optionType === 'call' ? 'CALL' : 'PUT';
      meta.multiplier = 100;
    } else if (kind === 'future') {
      const futures = await this.getFuturesMultiplier(session, transaction.symbol, multiplierCache);
      if (!futures.pointValue) {
        warnings.add(`Skipped ${transaction.symbol}: unknown futures contract multiplier.`);
        return null;
      }
      const contract = stripFuturesSlash(transaction.symbol);
      record['Root Symbol'] = contract;
      record['Underlying Symbol'] = contract;
      Object.assign(meta, futures, { multiplier: futures.pointValue });
    } else if (kind === 'future_option') {
      const parsed = parseFutureOptionSymbol(transaction.symbol);
      if (!parsed) {
        warnings.add(`Skipped a futures option with an unrecognised symbol (${transaction.symbol}).`);
        return null;
      }
      const futureSymbol = transaction['underlying-symbol'] || parsed.futureSymbol;
      const futures = await this.getFuturesMultiplier(session, futureSymbol, multiplierCache);
      if (!futures.pointValue) {
        warnings.add(`Skipped ${transaction.symbol}: unknown multiplier for the underlying future.`);
        return null;
      }
      const contract = stripFuturesSlash(futureSymbol);
      record['Root Symbol'] = contract;
      record['Underlying Symbol'] = contract;
      record['Expiration Date'] = toCsvDate(parsed.expirationDate);
      record['Strike Price'] = String(parsed.strikePrice);
      record['Call or Put'] = parsed.optionType === 'call' ? 'CALL' : 'PUT';
      meta.multiplier = futures.pointValue;
      meta.productCode = futures.productCode;
    } else {
      warnings.add(`Skipped unsupported tastytrade instrument type "${transaction['instrument-type']}".`);
      return null;
    }

    // The CSV parser routes on 'option'/'future' substrings; keep its view of
    // a future option as an option, not a future.
    if (kind === 'future_option') record['Instrument Type'] = 'Future Option';

    return { record, meta };
  }

  mapCryptoFill(transaction, accountNumber) {
    const action = String(transaction.action || '').toLowerCase();
    const side = action.startsWith('buy') ? 'buy' : action.startsWith('sell') ? 'sell' : null;
    const quantity = Math.abs(normalizePositionQuantity(toNumber(transaction.quantity)));
    const price = Math.abs(toNumber(transaction.price));
    const symbol = cryptoBase(transaction.symbol);
    if (!side || !quantity || !price || !symbol || !transaction['executed-at']) return null;

    const fees = signedCost(transaction['clearing-fees'], transaction['clearing-fees-effect'])
      + signedCost(transaction['regulatory-fees'], transaction['regulatory-fees-effect'])
      + signedCost(transaction['other-charge'], transaction['other-charge-effect']);

    return {
      symbol,
      action: side,
      quantity,
      price,
      time: transaction['executed-at'],
      commission: Math.max(0, signedCost(transaction.commission, transaction['commission-effect'])),
      fees: Math.max(0, fees),
      instrumentType: 'crypto',
      accountIdentifier: accountNumber,
      orderId: transaction['order-id'] != null ? String(transaction['order-id']) : null,
      executionId: transaction.id != null ? `tastytrade-${transaction.id}` : null,
      currency: transaction.currency || 'USD'
    };
  }

  /**
   * Crypto round trips, flat to flat, one trade per position with every fill
   * at its real quantity. tastytrade crypto is spot only, so a sell never
   * opens a short: a sell with no tracked long (bought before the synced
   * window, or transferred in) is skipped and counted, and the part of a sell
   * beyond the long it closes is dropped the same way.
   *
   * Stored open crypto trades of this account (openPositions) are fed back in
   * as fills, so a sync whose window starts after the opening buy still
   * continues that trade: the trade holding its fills is sent as an update of
   * the stored row (isUpdate / existingTradeId). A fetched fill that is
   * already stored replaces its stored copy, and a position made only of
   * stored fills is not sent again.
   */
  buildCryptoTrades(fills, warnings = null, openPositions = []) {
    const seeds = this.storedCryptoFills(openPositions);
    const fetchedIds = new Set(fills.map(fill => fill.executionId).filter(Boolean));
    const seedOwner = new Map(seeds.map(seed => [seed.executionId, seed.storedTradeId]));
    const merged = [
      ...fills.map(fill => (seedOwner.has(fill.executionId) ? { ...fill, storedTradeId: seedOwner.get(fill.executionId) } : fill)),
      ...seeds.filter(seed => !fetchedIds.has(seed.executionId))
    ];

    const bySymbol = new Map();
    for (const fill of merged.sort((a, b) => new Date(a.time) - new Date(b.time))) {
      if (!bySymbol.has(fill.symbol)) bySymbol.set(fill.symbol, []);
      bySymbol.get(fill.symbol).push(fill);
    }

    const round = value => Math.round(value * 1e10) / 1e10;
    const execution = (fill, quantity, suffix = '') => ({
      action: fill.action,
      quantity,
      price: fill.price,
      datetime: fill.time,
      commission: fill.commission * (quantity / fill.quantity),
      fees: fill.fees * (quantity / fill.quantity),
      order_id: fill.orderId,
      execution_id: fill.executionId ? `${fill.executionId}${suffix}` : null
    });
    const finish = (trade, closed) => {
      const opens = trade.executions.filter(exec => exec.action === (trade.side === 'long' ? 'buy' : 'sell'));
      const closes = trade.executions.filter(exec => !opens.includes(exec));
      const avg = list => {
        const qty = list.reduce((sum, exec) => addQuantity(sum, exec.quantity), 0);
        return qty ? list.reduce((sum, exec) => sum + exec.quantity * exec.price, 0) / qty : null;
      };
      const last = trade.executions[trade.executions.length - 1];
      const update = trade.storedTradeId ? { isUpdate: true, existingTradeId: trade.storedTradeId } : {};
      return {
        ...update,
        symbol: trade.symbol,
        side: trade.side,
        quantity: opens.reduce((sum, exec) => addQuantity(sum, exec.quantity), 0),
        entryPrice: avg(opens),
        exitPrice: closed ? avg(closes) : null,
        entryTime: trade.executions[0].datetime,
        exitTime: closed ? last.datetime : null,
        tradeDate: dateOnly(closed ? last.datetime : trade.executions[0].datetime),
        commission: trade.executions.reduce((sum, exec) => sum + exec.commission, 0),
        fees: trade.executions.reduce((sum, exec) => sum + exec.fees, 0),
        instrumentType: 'crypto',
        accountIdentifier: trade.accountIdentifier,
        originalCurrency: trade.currency || 'USD',
        executionData: trade.executions,
        executions: trade.executions
      };
    };

    const trades = [];
    // A position made only of one stored trade's fills (seeded, or fetched
    // again) is unchanged: leave its row alone. Fills of a second stored
    // trade make it a change.
    const emit = (trade, closed) => {
      if (trade.hasNewFill) trades.push(finish(trade, closed));
    };
    const track = (trade, fill) => {
      if (fill.storedTradeId) trade.storedTradeId = trade.storedTradeId || fill.storedTradeId;
      if (!fill.storedTradeId || fill.storedTradeId !== trade.storedTradeId) trade.hasNewFill = true;
    };
    let unmatchedSells = 0;
    for (const [symbol, symbolFills] of bySymbol) {
      let position = 0;
      let current = null;
      for (const fill of symbolFills) {
        const signed = fill.action === 'buy' ? fill.quantity : -fill.quantity;
        if (!current) {
          if (signed < 0) {
            if (!fill.seeded) unmatchedSells++;
            continue;
          }
          current = { symbol, side: 'long', executions: [], accountIdentifier: fill.accountIdentifier, currency: fill.currency };
        }
        track(current, fill);
        const closing = position !== 0 && Math.sign(signed) !== Math.sign(position);
        if (closing && Math.abs(signed) > Math.abs(position)) {
          // Sold more than the tracked long: close it, drop the excess.
          current.executions.push(execution(fill, Math.abs(position), '-close'));
          emit(current, true);
          current = null;
          position = 0;
          unmatchedSells++;
          continue;
        }
        current.executions.push(execution(fill, fill.quantity));
        position = addQuantity(position, signed);
        if (position === 0) {
          emit(current, true);
          current = null;
          position = 0;
        }
      }
      if (current && current.executions.length) emit(current, false);
    }
    if (unmatchedSells > 0 && warnings) {
      warnings.add(`${unmatchedSells} crypto sell fill(s) had no matching buy in the synced history (bought before the sync start date or transferred in) and were skipped. Sync from an earlier start date to include them.`);
    }
    return trades;
  }

  /**
   * Stored open tastytrade crypto trades back as fills. A row is used only
   * when every execution is a whole buy/sell fill with its tastytrade id;
   * anything else (an old or hand-edited row) is left out entirely, as before.
   */
  storedCryptoFills(openPositions = []) {
    const fills = [];
    for (const position of openPositions) {
      if (position.instrumentType !== 'crypto' || position.broker !== 'tastytrade' || position.id == null) continue;
      const executions = Array.isArray(position.executions) ? position.executions : [];
      const converted = executions.map(exec => {
        const action = String(exec?.action || '').toLowerCase();
        const quantity = Math.abs(normalizePositionQuantity(exec?.quantity));
        const price = Number(exec?.price);
        const id = exec?.execution_id != null ? String(exec.execution_id) : '';
        if (!['buy', 'sell'].includes(action) || !(quantity > 0) || !(price > 0) || !exec.datetime || !id.startsWith('tastytrade-')) return null;
        return {
          symbol: String(position.symbol).toUpperCase(),
          action,
          quantity,
          price,
          time: exec.datetime instanceof Date ? exec.datetime.toISOString() : exec.datetime,
          commission: Number(exec.commission) || 0,
          fees: Number(exec.fees) || 0,
          instrumentType: 'crypto',
          accountIdentifier: position.accountIdentifier || position.account_identifier || null,
          orderId: exec.order_id != null ? String(exec.order_id) : null,
          executionId: id,
          currency: exec.currency || 'USD',
          storedTradeId: String(position.id),
          seeded: true
        };
      });
      if (converted.length && converted.every(Boolean)) fills.push(...converted);
    }
    return fills;
  }

  /** Run one account's CSV-shaped records through the tastytrade CSV parser. */
  async parseAccountRecords(entries, accountNumber, existingContext, singleAccount) {
    if (entries.length === 0) return [];

    const openPositions = (existingContext.existingOpenPositions || []).filter(position => {
      const positionAccount = position.accountIdentifier || position.account_identifier || '';
      return positionAccount === accountNumber || (singleAccount && !positionAccount);
    });
    // The shared duplicate check reads stored exit fills ({ exitTime,
    // exitPrice }) itself, so the stored executions are passed through as-is.
    const parserContext = { existingExecutions: existingContext.existingExecutions || {}, selectedAccountId: accountNumber };

    // Options and non-options are parsed separately: the parser looks up an
    // existing position by bare symbol before the option composite key, so a
    // shared run would attach an AAPL option to an open AAPL stock position.
    const groups = [
      { options: true, entries: entries.filter(entry => entry.meta.kind.endsWith('option')) },
      { options: false, entries: entries.filter(entry => !entry.meta.kind.endsWith('option')) }
    ];

    const trades = [];
    for (const group of groups) {
      if (group.entries.length === 0) continue;
      const positions = {};
      for (const position of openPositions) {
        const isOption = position.instrumentType === 'option';
        if (isOption !== group.options) continue;
        // Copy: the parser appends fills to the position's executions array.
        positions[positionKey(position)] = {
          ...position,
          executions: Array.isArray(position.executions) ? [...position.executions] : []
        };
      }

      const metaByKey = new Map();
      for (const { record, meta } of group.entries) {
        const key = group.options
          ? `${record['Root Symbol']}|${record['Expiration Date']}|${record['Strike Price']}|${record['Call or Put']}`
          : record['Root Symbol'];
        metaByKey.set(key, meta);
      }

      const parsed = await parseTastytradeTransactions(group.entries.map(entry => entry.record), positions, parserContext);
      for (const trade of parsed) {
        const key = group.options
          ? `${trade.symbol}|${toCsvDate(String(trade.expirationDate || '').slice(0, 10))}|${trade.strikePrice}|${trade.optionType === 'call' ? 'CALL' : 'PUT'}`
          : trade.symbol;
        trades.push(this.finishParsedTrade(trade, metaByKey.get(key), accountNumber));
      }
    }
    return trades;
  }

  finishParsedTrade(trade, meta, accountNumber) {
    const finished = {
      ...trade,
      broker: 'tastytrade',
      accountIdentifier: trade.accountIdentifier || accountNumber,
      originalCurrency: trade.currency || 'USD'
    };
    // The parser's own P&L used Multiplier '1'; the P&L engine recomputes it
    // from the executions with the real multiplier below.
    delete finished.pnl;
    delete finished.profitLoss;
    delete finished.realizedPnl;

    // The parser carries the open trade's id when it continued a position
    // from an earlier sync; make the importer update that row in place even
    // when the position is now fully closed (the parser flags only open ones).
    if (trade.id && !finished.existingTradeId) {
      finished.isUpdate = true;
      finished.existingTradeId = trade.id;
    }

    if (finished.instrumentType === 'option') {
      finished.contractSize = meta?.multiplier || 100;
    } else if (finished.instrumentType === 'future') {
      finished.pointValue = meta?.pointValue || null;
      finished.contractSize = meta?.pointValue || null;
      finished.underlyingAsset = meta?.productCode || extractUnderlyingFromFuturesSymbol(finished.symbol);
      if (meta?.tickSize) finished.tickSize = meta.tickSize;
    }
    return finished;
  }

  async syncTrades(connection, options = {}) {
    const { syncLogId } = options;
    const credentials = connection.apiCredentials || {};
    if (!credentials.clientSecret || !credentials.refreshToken) {
      throw new Error('tastytrade credentials are missing. Reconnect the broker account.');
    }

    const environment = connection.brokerEnvironment || 'live';
    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');

    try {
      return await this.syncConnectionTrades(connection, credentials, environment, options);
    } catch (error) {
      // A rejected grant cannot recover on retry: show the reconnect prompt
      // instead of counting failures toward the error lockout.
      if (error.needsReauth) await BrokerConnection.updateStatus(connection.id, 'expired', error.message);
      throw error;
    }
  }

  async syncConnectionTrades(connection, credentials, environment, options) {
    const { endDate, syncLogId } = options;
    const ibkrService = require('./ibkrService');
    const session = {
      credentials,
      environment,
      accessToken: await this.getAccessToken(credentials, environment)
    };
    const accounts = this.selectAccounts(await this.listAccounts(session), credentials.accountNumber);
    if (accounts.length === 0) {
      throw new Error('The tastytrade account for this connection is no longer available to the grant.');
    }

    const warnings = new Set();
    const multiplierCache = new Map();
    const perAccount = [];
    let fetchedCount = 0;

    for (const account of accounts) {
      const startDate = dateOnly(options.startDate) || dateOnly(account.openedAt) || DEFAULT_HISTORY_START;
      const transactions = await this.fetchTransactions(session, account.accountNumber, {
        startDate,
        endDate: dateOnly(endDate)
      });
      fetchedCount += transactions.length;

      const entries = [];
      const cryptoFills = [];
      for (const transaction of transactions) {
        if (String(transaction['transaction-type'] || '') !== 'Trade') continue;
        if (instrumentKind(transaction['instrument-type']) === 'crypto') {
          const fill = this.mapCryptoFill(transaction, account.accountNumber);
          if (fill) cryptoFills.push(fill);
          continue;
        }
        const entry = await this.toCsvRecord(session, transaction, multiplierCache, warnings);
        if (entry) entries.push(entry);
      }
      perAccount.push({ accountNumber: account.accountNumber, entries, cryptoFills });
    }

    if (syncLogId) {
      await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: fetchedCount });
    }

    const existingContext = await ibkrService.getExistingContext(connection.userId);
    const singleAccount = perAccount.length <= 1;
    const trades = [];
    for (const { accountNumber, entries, cryptoFills } of perAccount) {
      const parsed = await this.parseAccountRecords(entries, accountNumber, existingContext, singleAccount);
      trades.push(...parsed);

      // Crypto bypasses the CSV parser, which reads quantities as integers.
      const openCrypto = (existingContext.existingOpenPositions || []).filter(position => {
        const positionAccount = position.accountIdentifier || position.account_identifier || '';
        return positionAccount === accountNumber || (singleAccount && !positionAccount);
      });
      trades.push(...this.buildCryptoTrades(cryptoFills, warnings, openCrypto));
    }

    for (const trade of trades) {
      trade.brokerConnectionId = connection.id;
      trade.broker = 'tastytrade';
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
    const result = await ibkrService.importTrades(connection.userId, trades, existingContext, {
      importLimit: options.importLimit ?? null
    });

    if (warnings.size > 0) {
      result.warnings = [...(result.warnings || []), ...warnings];
      result.outcome = result.outcome || 'warning';
    }
    return result;
  }
}

module.exports = new TastytradeService();
module.exports.getApiBase = getApiBase;
module.exports.parseEquityOptionSymbol = parseEquityOptionSymbol;
module.exports.parseFutureOptionSymbol = parseFutureOptionSymbol;
