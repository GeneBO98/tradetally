/**
 * E*TRADE broker sync (credential-broker registry entry, custom connect flow).
 *
 * Operator-gated: multi-user access needs a Vendor Use consumer key, which
 * E*TRADE issues after a developer agreement, questionnaire and vendor demo.
 * Individual keys are for the key holder's own accounts and may not be
 * shared, so users cannot paste their own. isEnabled() is false unless
 * ETRADE_CONSUMER_KEY and ETRADE_CONSUMER_SECRET are set.
 *
 * Auth is OAuth 1.0a (HMAC-SHA1) with the out-of-band verifier:
 *   1. startAuthorization(userId): request token (oauth_callback=oob, valid
 *      5 minutes) -> authorize URL plus an encrypted pending blob.
 *   2. The user approves on us.etrade.com and copies the verification code.
 *   3. completeAuthorization(userId, pending, verifier): access token.
 * The generic credential form cannot express this, so credentialFields is
 * empty and validateCredentials() refuses a bundle without a token.
 *
 * Access tokens expire at midnight US Eastern every day and go inactive after
 * two idle hours (renewable). A new day always needs the user to authorize
 * again, so scheduled syncs can only succeed on the day of authorization.
 *
 * Fills come from List Orders (status EXECUTED): orders carry the execution
 * timestamp, while List Transactions only has a date. Rows are shaped like
 * the E*TRADE CSV normaliser's output (OCC option symbols) and parsed by the
 * generic position-tracking parser, as CSV imports are. Expirations and
 * assignments are not orders; closeExpiredOptions closes expired options.
 *
 * Docs (fetched 2026-12-01; developer.etrade.com itself returned 403):
 *   https://apisb.etrade.com/docs/api/authorization/request_token.html
 *   https://apisb.etrade.com/docs/api/authorization/authorize.html
 *   https://apisb.etrade.com/docs/api/authorization/get_access_token.html
 *   https://apisb.etrade.com/docs/api/authorization/renew_access_token.html
 *   https://apisb.etrade.com/docs/api/authorization/revoke_access_token.html
 *   https://apisb.etrade.com/docs/api/account/api-account-v1.html
 *   https://apisb.etrade.com/docs/api/order/api-order-v1.html
 *   https://us.etrade.com/l/f/agreement-library/api-developer-licensing-agreement
 */
const crypto = require('crypto');
const { normalizePositionQuantity, addQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const encryptionService = require('./encryptionService');
const { parseGenericTransactions } = require('../../utils/csv/parsers/generic');
const { buildOccOptionSymbol } = require('../../utils/csv/parsers/normalizedBrokerRows');

const OAUTH_BASE = 'https://api.etrade.com/oauth';
const AUTHORIZE_URL = 'https://us.etrade.com/e/t/etws/authorize';
const REQUEST_TOKEN_TTL_MS = 5 * 60 * 1000;
const ORDERS_PAGE_SIZE = 100;
const MAX_PAGES = 500;
const MAX_RETRIES = 3;
const HISTORY_DAYS = 730;
const REAUTH_MESSAGE = 'E*TRADE sessions end at midnight US Eastern time. Authorize E*TRADE again to sync.';

function apiBase() {
  return process.env.ETRADE_SANDBOX === 'true' ? 'https://apisb.etrade.com' : 'https://api.etrade.com';
}

/** RFC 3986 percent-encoding, as OAuth 1.0a requires. */
function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * OAuth 1.0a HMAC-SHA1 signature over method, base URL and every oauth_* and
 * query parameter (RFC 5849 section 3.4).
 */
function signRequest({ method, url, params = {}, consumerSecret, tokenSecret = '' }) {
  const normalized = Object.entries(params)
    .map(([key, value]) => [percentEncode(key), percentEncode(value)])
    .sort(([aKey, aValue], [bKey, bValue]) => (aKey === bKey ? (aValue < bValue ? -1 : 1) : (aKey < bKey ? -1 : 1)))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const base = [method.toUpperCase(), percentEncode(url), percentEncode(normalized)].join('&');
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return crypto.createHmac('sha1', key).update(base).digest('base64');
}

function authorizationHeader(oauthParams) {
  const fields = Object.entries(oauthParams)
    .map(([key, value]) => `${percentEncode(key)}="${percentEncode(value)}"`);
  return `OAuth realm="",${fields.join(',')}`;
}

/** Calendar date in US Eastern time, for the midnight token expiry. */
function easternDate(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

function isSessionExpired(credentials, now = new Date()) {
  if (!credentials?.accessToken || !credentials?.accessTokenSecret || !credentials?.issuedAt) return true;
  const issued = new Date(credentials.issuedAt);
  if (Number.isNaN(issued.getTime())) return true;
  return easternDate(issued) !== easternDate(now);
}

/** "2025-01-02" -> "01022025" (E*TRADE MMDDYYYY). */
function toEtradeDate(isoDate) {
  const [year, month, day] = String(isoDate).slice(0, 10).split('-');
  return `${month}${day}${year}`;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value == null ? [] : [value];
}

function pick(object, ...keys) {
  for (const key of keys) {
    if (object && object[key] !== undefined) return object[key];
  }
  return undefined;
}

function toNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function maskAccount(accountId) {
  const value = String(accountId || '');
  return value ? `****${value.slice(-4)}` : null;
}

function reauthError(message = REAUTH_MESSAGE) {
  const error = new Error(message);
  error.needsReauth = true;
  return error;
}

/**
 * A new error in place of an axios error, whose config carries the signed
 * OAuth header (consumer key, access token).
 */
function requestError(error, transient) {
  const status = error.response?.status;
  const safe = new Error(status ? `E*TRADE request failed (HTTP ${status})` : 'E*TRADE could not be reached');
  if (status) safe.status = status;
  if (transient) safe.transient = true;
  return safe;
}

/** "2025-01-17" -> "250117" (OCC YYMMDD). */
function occExpiry(value) {
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
  const match = text.match(/^\d{2}(\d{2})-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}${match[2]}${match[3]}` : null;
}

/**
 * The key the generic parser looks a stored position up by: the row's
 * Symbol, which for options is the OCC symbol. Options stored by another
 * importer under the underlying ('AAPL') are re-keyed from their contract
 * fields, so they never take a stock fill on the same underlying.
 */
function seedPositionKey(position) {
  const symbol = String(position.symbol || '').trim().toUpperCase();
  if (position.instrumentType !== 'option') return symbol || null;
  const compact = symbol.replace(/\s+/g, '');
  if (/^[A-Z0-9.]{1,6}\d{6}[CP]\d{8}$/.test(compact)) return compact;
  const expiry = occExpiry(position.expirationDate);
  if (!expiry || !position.optionType || position.strikePrice == null) return null;
  return buildOccOptionSymbol(symbol, expiry, position.optionType, position.strikePrice);
}

/**
 * Alias composite option keys (SYMBOL_strike_date_type) under the bare
 * symbol and, when the stored symbol is the underlying (another importer),
 * under the OCC symbol the parser looks fills up by.
 */
function aliasExecutionKeys(existingExecutions = {}) {
  const aliased = { ...existingExecutions };
  const add = (name, executions) => {
    aliased[name] = [...(aliased[name] || []), ...(executions || [])];
  };
  for (const [key, executions] of Object.entries(existingExecutions || {})) {
    const match = key.match(/^(.+)_([\d.]+)_(\d{4}-\d{2}-\d{2})_(call|put)$/);
    if (!match) continue;
    const [, symbol, strike, expiration, optionType] = match;
    add(symbol, executions);
    const occ = seedPositionKey({ instrumentType: 'option', symbol, strikePrice: strike, expirationDate: expiration, optionType });
    if (occ && occ !== symbol) add(occ, executions);
  }
  return aliased;
}

class EtradeService extends OAuthBrokerBase {
  constructor() {
    super({
      brokerType: 'etrade',
      displayName: 'E*TRADE',
      logPrefix: 'ETRADE'
    });

    this.descriptor = {
      brokerType: 'etrade',
      displayName: 'E*TRADE',
      category: 'stocks',
      abbrev: 'ET',
      tagline: 'Stocks and options',
      docsUrl: 'https://apisb.etrade.com/docs/api/authorization/authorize.html',
      connectFlow: 'oauth1_verifier',
      credentialFields: [],
      setupSteps: [
        'Choose Authorize with E*TRADE. A new window opens on E*TRADE.',
        'Log in, review the access request, and accept it. E*TRADE shows a verification code.',
        'Copy the code back here within five minutes.',
        'E*TRADE ends API sessions at midnight US Eastern time, so authorize again before each day\'s sync.',
        'E*TRADE does not endorse this application. Disconnecting here revokes the access token.'
      ]
    };
  }

  get consumerKey() {
    return process.env.ETRADE_CONSUMER_KEY || '';
  }

  get consumerSecret() {
    return process.env.ETRADE_CONSUMER_SECRET || '';
  }

  isEnabled() {
    return Boolean(this.consumerKey && this.consumerSecret);
  }

  oauthParams(extra = {}) {
    return {
      oauth_consumer_key: this.consumerKey,
      oauth_nonce: crypto.randomBytes(16).toString('hex'),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_version: '1.0',
      ...extra
    };
  }

  /** Signed GET. `token`/`tokenSecret` are the request or access token pair. */
  async signedGet(url, { query = {}, token = null, tokenSecret = '', extraOauth = {}, accept = 'application/json' } = {}) {
    const oauth = this.oauthParams({ ...(token ? { oauth_token: token } : {}), ...extraOauth });
    oauth.oauth_signature = signRequest({
      method: 'GET',
      url,
      params: { ...oauth, ...query },
      consumerSecret: this.consumerSecret,
      tokenSecret
    });
    return axios.get(url, {
      params: query,
      headers: { Authorization: authorizationHeader(oauth), Accept: accept },
      timeout: 30000,
      maxRedirects: 0
    });
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** API GET with backoff; 401 means the session lapsed and needs the user. */
  async apiGet(credentials, path, query = {}) {
    const url = `${apiBase()}${path}`;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.signedGet(url, {
          query,
          token: credentials.accessToken,
          tokenSecret: credentials.accessTokenSecret
        });
      } catch (error) {
        const status = error.response?.status;
        if (status === 401) throw reauthError();
        const transient = !status || status === 408 || status === 429 || status >= 500;
        if (transient && attempt < MAX_RETRIES) {
          await this.sleep(Math.min(1000 * (2 ** attempt), 15000) + Math.floor(Math.random() * 500));
          continue;
        }
        throw requestError(error, transient);
      }
    }
  }

  parseFormResponse(data) {
    return Object.fromEntries(new URLSearchParams(String(data || '')));
  }

  /** Step 1: request token and authorize URL. */
  async startAuthorization(userId) {
    if (!this.isEnabled()) throw new Error('E*TRADE is not configured on this server');
    let response;
    try {
      response = await this.signedGet(`${OAUTH_BASE}/request_token`, {
        extraOauth: { oauth_callback: 'oob' },
        accept: 'application/x-www-form-urlencoded'
      });
    } catch (error) {
      // Never let the axios error (signed headers, consumer key) escape.
      const failure = new Error('E*TRADE could not start authorization. Please try again shortly.');
      const status = error.response?.status;
      failure.transient = !status || status >= 500 || status === 429;
      throw failure;
    }
    const parsed = this.parseFormResponse(response.data);
    if (!parsed.oauth_token || !parsed.oauth_token_secret) {
      throw new Error('E*TRADE did not return a request token');
    }

    const expiresAt = new Date(Date.now() + REQUEST_TOKEN_TTL_MS).toISOString();
    const pending = encryptionService.encrypt(JSON.stringify({
      userId: String(userId),
      requestToken: parsed.oauth_token,
      requestTokenSecret: parsed.oauth_token_secret,
      expiresAt
    }));
    const authorizeUrl = `${AUTHORIZE_URL}?key=${encodeURIComponent(this.consumerKey)}&token=${encodeURIComponent(parsed.oauth_token)}`;
    return { authorizeUrl, pending, expiresAt };
  }

  /**
   * Step 3: exchange the verifier for an access token. Returns the same shape
   * as validateCredentials, with `credentials` to store on the connection.
   */
  async completeAuthorization(userId, pending, verifier) {
    if (!this.isEnabled()) throw new Error('E*TRADE is not configured on this server');
    const code = String(verifier || '').trim();
    if (!/^[A-Za-z0-9]{3,32}$/.test(code)) {
      return { valid: false, message: 'Enter the verification code E*TRADE showed you' };
    }

    let state;
    try {
      state = JSON.parse(encryptionService.decrypt(pending));
    } catch (error) {
      return { valid: false, message: 'This authorization has expired. Start again.' };
    }
    if (!state || String(state.userId) !== String(userId) || !state.requestToken) {
      return { valid: false, message: 'This authorization has expired. Start again.' };
    }
    if (new Date(state.expiresAt).getTime() < Date.now()) {
      return { valid: false, message: 'The E*TRADE code expired after five minutes. Start again.' };
    }

    let tokens;
    try {
      const response = await this.signedGet(`${OAUTH_BASE}/access_token`, {
        token: state.requestToken,
        tokenSecret: state.requestTokenSecret,
        extraOauth: { oauth_verifier: code },
        accept: 'application/x-www-form-urlencoded'
      });
      tokens = this.parseFormResponse(response.data);
    } catch (error) {
      const status = error.response?.status;
      if (status === 400 || status === 401) {
        return { valid: false, message: 'E*TRADE rejected the verification code. Start again.' };
      }
      return { valid: false, message: 'E*TRADE is temporarily unavailable. Please try again shortly.' };
    }
    if (!tokens.oauth_token || !tokens.oauth_token_secret) {
      return { valid: false, message: 'E*TRADE did not return an access token' };
    }

    const credentials = {
      accessToken: tokens.oauth_token,
      accessTokenSecret: tokens.oauth_token_secret,
      issuedAt: new Date().toISOString()
    };
    const validation = await this.validateCredentials(credentials);
    return validation.valid ? { ...validation, credentials } : validation;
  }

  async listAccounts(credentials) {
    const response = await this.apiGet(credentials, '/v1/accounts/list');
    const root = response.data?.AccountListResponse || {};
    const accounts = asArray(pick(root.Accounts || root.accounts, 'Account', 'account'));
    return accounts
      .filter(account => !account.institutionType || account.institutionType === 'BROKERAGE')
      .map(account => ({
        accountId: account.accountId ? String(account.accountId) : null,
        accountIdKey: account.accountIdKey || null,
        name: account.accountName || account.accountDesc || null,
        status: account.accountStatus || null
      }))
      .filter(account => account.accountIdKey);
  }

  async validateCredentials(credentials = {}) {
    if (!credentials.accessToken) {
      return { valid: false, message: 'Use Authorize with E*TRADE to connect this account' };
    }
    if (isSessionExpired(credentials)) {
      return { valid: false, message: REAUTH_MESSAGE };
    }
    try {
      const accounts = await this.listAccounts(credentials);
      if (accounts.length === 0) {
        return { valid: false, message: 'No E*TRADE brokerage accounts are available to this login' };
      }
      const single = accounts.length === 1 ? accounts[0] : null;
      return {
        valid: true,
        message: 'E*TRADE connection is valid',
        accountId: single ? single.accountId : null,
        accountLabel: single ? `E*TRADE ${single.name || maskAccount(single.accountId)}` : `E*TRADE (${accounts.length} accounts)`,
        metadata: {
          accounts: accounts.map(account => ({ account: maskAccount(account.accountId), name: account.name, status: account.status }))
        }
      };
    } catch (error) {
      if (error.needsReauth) return { valid: false, message: error.message };
      return {
        valid: false,
        message: error.transient
          ? 'E*TRADE is temporarily unavailable. Please try again shortly.'
          : `Unable to validate the E*TRADE connection: ${error.message}`
      };
    }
  }

  /**
   * Revoke the access token. Call when the user disconnects; a failure is
   * logged and ignored because the token dies at midnight ET regardless.
   */
  async revokeAuthorization(credentials = {}) {
    if (!this.isEnabled() || !credentials.accessToken || !credentials.accessTokenSecret) return false;
    try {
      await this.signedGet(`${OAUTH_BASE}/revoke_access_token`, {
        token: credentials.accessToken,
        tokenSecret: credentials.accessTokenSecret,
        accept: 'application/x-www-form-urlencoded'
      });
      return true;
    } catch (error) {
      console.warn(`[ETRADE] Token revoke failed (status ${error.response?.status || 'none'})`);
      return false;
    }
  }

  /** Wake a token idle for two hours. Harmless on an active token. */
  async renewSession(credentials) {
    try {
      await this.signedGet(`${OAUTH_BASE}/renew_access_token`, {
        token: credentials.accessToken,
        tokenSecret: credentials.accessTokenSecret,
        accept: 'application/x-www-form-urlencoded'
      });
    } catch (error) {
      const status = error.response?.status;
      if (status === 400 || status === 401) throw reauthError();
      throw requestError(error, !status || status >= 500);
    }
  }

  async fetchExecutedOrders(credentials, accountIdKey, { fromDate, toDate }) {
    const orders = [];
    let marker = null;
    const seen = new Set();

    for (let page = 0; page < MAX_PAGES; page++) {
      const query = {
        status: 'EXECUTED',
        count: ORDERS_PAGE_SIZE,
        fromDate: toEtradeDate(fromDate),
        toDate: toEtradeDate(toDate)
      };
      if (marker) query.marker = marker;

      const response = await this.apiGet(credentials, `/v1/accounts/${encodeURIComponent(accountIdKey)}/orders`, query);
      if (response.status === 204 || !response.data) break;
      const root = response.data.OrdersResponse || {};
      orders.push(...asArray(pick(root, 'Order', 'order')));

      const next = root.marker;
      if (!next) return orders;
      if (seen.has(next)) throw new Error('E*TRADE returned a repeated pagination marker');
      seen.add(next);
      marker = next;
    }
    if (marker) throw new Error('E*TRADE order history exceeded the maximum supported page count');
    return orders;
  }

  /**
   * One row per filled instrument leg, shaped like the E*TRADE CSV
   * normaliser's output so the generic parser treats it identically.
   */
  orderToRows(order, accountId) {
    const rows = [];
    const details = asArray(pick(order, 'OrderDetail', 'orderDetail'));
    const legs = [];
    details.forEach((detail, detailIndex) => {
      const executedTime = Number(detail.executedTime);
      if (!executedTime) return;
      for (const instrument of asArray(pick(detail, 'Instrument', 'instrument'))) {
        const quantity = Math.abs(normalizePositionQuantity(toNumber(instrument.filledQuantity)));
        if (!quantity) continue;
        legs.push({ detailIndex, instrument, quantity, executedTime });
      }
    });

    const totalQuantity = legs.reduce((sum, leg) => addQuantity(sum, leg.quantity), 0);
    const totalCommission = Math.abs(toNumber(order.totalCommission));

    for (const { detailIndex, instrument, quantity, executedTime } of legs) {
      const product = pick(instrument, 'Product', 'product') || {};
      const action = String(instrument.orderAction || '').toUpperCase();
      const side = action.startsWith('BUY') ? 'Buy' : action.startsWith('SELL') ? 'Sell' : null;
      const price = toNumber(instrument.averageExecutionPrice);
      if (!side || !price) continue;

      let symbol = String(product.symbol || '').trim().toUpperCase();
      if (product.securityType === 'OPTN') {
        const expiry = `${String(product.expiryYear || '').slice(-2)}${String(product.expiryMonth || '').padStart(2, '0')}${String(product.expiryDay || '').padStart(2, '0')}`;
        symbol = buildOccOptionSymbol(symbol, expiry, product.callPut, product.strikePrice);
        if (!symbol) continue;
      } else if (product.securityType && product.securityType !== 'EQ') {
        continue;
      }
      if (!symbol) continue;

      const timestamp = new Date(executedTime).toISOString();
      rows.push({
        Symbol: symbol,
        // E*TRADE's trading day is US Eastern; a UTC date would move evening
        // extended-hours fills to the next day.
        'Trade Date': easternDate(new Date(executedTime)),
        'Execution Time': timestamp,
        Side: side,
        Quantity: quantity,
        Price: price,
        Commission: totalQuantity ? Math.round((totalCommission * quantity / totalQuantity) * 10000) / 10000 : 0,
        Fees: 0,
        Description: `E*TRADE order ${order.orderId}`,
        Broker: 'etrade',
        'Order ID': order.orderId != null ? `${order.orderId}-${detailIndex}-${symbol}` : '',
        _accountId: accountId
      });
    }
    return rows;
  }

  async syncTrades(connection, options = {}) {
    const { syncLogId } = options;
    const credentials = connection.apiCredentials || {};
    if (isSessionExpired(credentials)) {
      await BrokerConnection.updateStatus(connection.id, 'expired', REAUTH_MESSAGE);
      throw reauthError();
    }

    const ibkrService = require('./ibkrService');
    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');

    let accounts;
    try {
      await this.renewSession(credentials);
      accounts = await this.listAccounts(credentials);
    } catch (error) {
      if (error.needsReauth) await BrokerConnection.updateStatus(connection.id, 'expired', REAUTH_MESSAGE);
      throw error;
    }
    if (connection.externalAccountId) {
      accounts = accounts.filter(account => account.accountId === String(connection.externalAccountId));
    }

    // E*TRADE dates are US Eastern; a UTC "today" is tomorrow after 8pm ET.
    const today = easternDate(new Date());
    const floor = easternDate(new Date(Date.now() - HISTORY_DAYS * 86400000));
    const requestedStart = options.startDate ? String(options.startDate).slice(0, 10) : floor;
    const fromDate = requestedStart < floor ? floor : requestedStart;
    const requestedEnd = options.endDate ? String(options.endDate).slice(0, 10) : today;
    const toDate = requestedEnd > today ? today : requestedEnd;
    // A window entirely before the history E*TRADE serves has nothing to
    // fetch (and fromDate > toDate is a request error).
    if (fromDate > toDate) accounts = [];

    const rowsByAccount = [];
    let fetched = 0;
    for (const account of accounts) {
      let orders;
      try {
        orders = await this.fetchExecutedOrders(credentials, account.accountIdKey, { fromDate, toDate });
      } catch (error) {
        if (error.needsReauth) await BrokerConnection.updateStatus(connection.id, 'expired', REAUTH_MESSAGE);
        throw error;
      }
      fetched += orders.length;
      const rows = orders.flatMap(order => this.orderToRows(order, account.accountId));
      rowsByAccount.push({ accountId: account.accountId, rows });
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: fetched });

    const existingContext = await ibkrService.getExistingContext(connection.userId);
    const executions = aliasExecutionKeys(existingContext.existingExecutions);
    const singleAccount = rowsByAccount.length <= 1;
    const trades = [];

    for (const { accountId, rows } of rowsByAccount) {
      if (rows.length === 0) continue;
      const accountIdentifier = maskAccount(accountId);
      const positions = {};
      for (const position of existingContext.existingOpenPositions || []) {
        const positionAccount = position.accountIdentifier || position.account_identifier || '';
        if (positionAccount === accountIdentifier || (singleAccount && !positionAccount)) {
          const key = seedPositionKey(position);
          if (!key) continue;
          positions[key] = {
            ...position,
            executions: Array.isArray(position.executions) ? [...position.executions] : []
          };
        }
      }
      const parsed = await parseGenericTransactions(
        rows.map(({ _accountId, ...row }) => row),
        positions,
        null,
        { existingExecutions: executions, selectedAccountId: accountIdentifier, brokerTag: 'etrade' }
      );
      for (const trade of parsed) {
        trades.push({
          ...trade,
          broker: 'etrade',
          brokerConnectionId: connection.id,
          accountIdentifier: trade.accountIdentifier || accountIdentifier
        });
      }
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
    return ibkrService.importTrades(connection.userId, trades, existingContext, {
      importLimit: options.importLimit ?? null
    });
  }
}

module.exports = new EtradeService();
module.exports.signRequest = signRequest;
module.exports.percentEncode = percentEncode;
module.exports.isSessionExpired = isSessionExpired;
module.exports.REAUTH_MESSAGE = REAUTH_MESSAGE;
