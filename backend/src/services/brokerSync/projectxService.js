/**
 * ProjectX Gateway API broker sync (TopstepX and other ProjectX firms).
 *
 * Built against the official ProjectX Gateway docs, fetched 2026-12-01:
 *   Auth (API key):   https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key
 *   Validate session: https://gateway.docs.projectx.com/docs/getting-started/validate-session
 *   Connection URLs:  https://gateway.docs.projectx.com/docs/getting-started/connection-urls
 *   Rate limits:      https://gateway.docs.projectx.com/docs/getting-started/rate-limits
 *   Accounts:         https://gateway.docs.projectx.com/docs/api-reference/account/search-accounts
 *   Trades:           https://gateway.docs.projectx.com/docs/api-reference/trade/trade-search
 *   Contracts:        https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts-by-id
 *   Enums (OrderSide Bid=0, Ask=1): https://gateway.docs.projectx.com/docs/realtime/
 *
 * Every Gateway response is HTTP 200 with { success, errorCode, errorMessage }
 * on logical failures, so bodies are always checked. Tokens last 24 hours and
 * are renewed with /api/Auth/validate.
 *
 * Trade/search returns one row per execution leg: an opening leg has a null
 * profitAndLoss, a closing leg carries the gross P&L of what it closed, and a
 * reversing execution returns a closing leg plus an opening leg. Legs are
 * aggregated per order and role into the same record shape as ProjectX's
 * order-history CSV export (normalizeProjectXOrderRecord) and run through the
 * same round-trip builder as that CSV import, so an API sync and a CSV import
 * of the same fills produce the same trades and recognise each other as
 * duplicates. Imports go through the IBKR importer (as Tradovate does), which
 * handles duplicates per account, open-position updates and exclusions.
 */

const { addQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const ibkrService = require('./ibkrService');
const { normalizeProjectXOrderRecord } = require('../../utils/csv/parsers/normalizedBrokerRows');
const { parseGenericTransactions } = require('../../utils/csv/parsers/generic');
const { parseInstrumentData } = require('../../utils/csv/shared');
const { executionIdentityMatches } = require('../../utils/csv/dedup');
const { dateInTimezone } = require('../pnlEngine');
const { getUserTimezone } = require('../../utils/timezone');

// The firm list published on the Connection URLs page (platform picker).
const FIRMS = Object.freeze({
  topstepx: { label: 'TopstepX', apiBase: 'https://api.topstepx.com' },
  thefuturesdesk: { label: 'The Futures Desk', apiBase: 'https://api.thefuturesdesk.projectx.com' }
});

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_LIFETIME_MS = DAY_MS;
const TOKEN_REUSE_MARGIN_MS = 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 90;
// Positions opened shortly before the requested window still need their
// opening fills to build the round trip.
const OPEN_POSITION_LOOKBACK_MS = 7 * DAY_MS;
const SEARCH_WINDOW_MS = 30 * DAY_MS;
const MIN_SEARCH_WINDOW_MS = 60 * 60 * 1000;
// Trade/search documents no paging. Split a window that returns this many
// legs and search both halves, in case the server caps result sizes.
const SPLIT_THRESHOLD = 1000;
// 200 requests / 60 s for everything except bar history.
const MIN_REQUEST_INTERVAL_MS = 320;
const MAX_RATE_LIMIT_RETRIES = 3;

const LOGIN_ERRORS = {
  3: 'ProjectX rejected the username or API key. Use your platform username (not your email) and a freshly generated API key.',
  7: 'ProjectX needs you to accept pending agreements in the trading platform before the API can be used.',
  9: 'This ProjectX login has no API access subscription. Enable API access with your firm, then try again.',
  10: 'API key sign-in is disabled for this ProjectX login. Contact your firm.'
};

function firmFor(value) {
  return Object.prototype.hasOwnProperty.call(FIRMS, value) ? FIRMS[value] : null;
}

function safeError(message, { transient = false, auth = false, status } = {}) {
  const error = new Error(message);
  if (transient) error.transient = true;
  if (auth) error.needsReauth = true;
  if (status) error.status = status;
  return error;
}

function round(value, places = 8) {
  const factor = 10 ** places;
  return Math.round(Number(value) * factor) / factor;
}

function legTime(leg) {
  const ms = Date.parse(leg.creationTimestamp);
  return Number.isFinite(ms) ? ms : NaN;
}

function isClosingLeg(leg) {
  return leg.profitAndLoss !== null && leg.profitAndLoss !== undefined;
}

class ProjectXService extends OAuthBrokerBase {
  constructor() {
    super({ brokerType: 'projectx', displayName: 'ProjectX', logPrefix: 'PROJECTX' });
    this.lastRequestAt = 0;
    this.descriptor = {
      brokerType: 'projectx',
      displayName: 'ProjectX',
      category: 'futures',
      abbrev: 'PX',
      tagline: 'TopstepX and The Futures Desk',
      docsUrl: 'https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key',
      credentialFields: [
        {
          key: 'firm',
          label: 'Firm',
          type: 'select',
          required: true,
          options: Object.entries(FIRMS).map(([value, firm]) => ({ value, label: firm.label }))
        },
        {
          key: 'username',
          label: 'Platform username',
          type: 'text',
          required: true,
          help: 'The username you sign in to the trading platform with, not your email or an account ID.'
        },
        { key: 'api_key', label: 'API key', type: 'password', required: true },
        {
          key: 'account',
          label: 'Account (optional)',
          type: 'text',
          required: false,
          help: 'Leave blank to sync every trading account under this login, or enter one account name or ID.'
        }
      ],
      setupSteps: [
        'In your firm\'s trading platform, open Settings > API (TopstepX: topstepx.com/settings?tab=api). API access may need a subscription with your firm.',
        'Generate an API key and copy the full value.',
        'Enter your platform username and the key. ProjectX keys cannot be limited to read-only; TradeTally only reads accounts, trades and contracts.',
        'Leave Account blank to sync all accounts, including closed evaluation accounts, or enter one account to sync only it.'
      ]
    };
  }

  isEnabled() {
    return true;
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Reserve the next request slot before waiting, so concurrent syncs (one
   * service instance serves every user) queue up instead of all reading the
   * same last-request time and firing together.
   */
  async throttle() {
    const now = Date.now();
    const slot = Math.max(now, this.lastRequestAt + MIN_REQUEST_INTERVAL_MS);
    this.lastRequestAt = slot;
    if (slot > now) await this.sleep(slot - now);
  }

  /**
   * POST to a fixed firm base URL. Axios errors carry the request body (API
   * key) and headers (token), so only new, sanitized errors leave here.
   */
  async post(firm, path, body, token = null, attempt = 0) {
    await this.throttle();
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    try {
      response = await axios.post(`${firm.apiBase}${path}`, body, { headers, timeout: 30000, maxRedirects: 0 });
    } catch (error) {
      const status = error.response?.status;
      if (status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(error.response?.headers?.['retry-after']);
        await this.sleep(Math.min(60000, Math.max(2000, Number.isFinite(retryAfter) ? retryAfter * 1000 : 15000)));
        return this.post(firm, path, body, token, attempt + 1);
      }
      if (status === 401) {
        throw safeError('ProjectX session expired or was rejected.', { auth: true, status: 401 });
      }
      const transient = !status || status === 408 || status === 429 || status >= 500;
      throw safeError(
        transient
          ? 'ProjectX could not be reached. Please try syncing again.'
          : `ProjectX rejected the request (HTTP ${status}).`,
        { transient }
      );
    }
    const data = response?.data;
    if (!data || typeof data !== 'object') {
      throw safeError('ProjectX returned an unexpected response.', { transient: true });
    }
    return data;
  }

  async login(credentials) {
    const firm = firmFor(credentials.firm);
    if (!firm) throw safeError('Select your ProjectX firm.', { status: 400 });
    if (!credentials.username || !credentials.api_key) {
      throw safeError('ProjectX username and API key are required.', { status: 400 });
    }
    const data = await this.post(firm, '/api/Auth/loginKey', {
      userName: credentials.username,
      apiKey: credentials.api_key
    });
    if (data.success !== true || !data.token) {
      const message = LOGIN_ERRORS[data.errorCode] || 'ProjectX sign-in failed. Check the username and API key.';
      throw safeError(message, { auth: true, status: 400 });
    }
    return { token: data.token, expiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS).toISOString() };
  }

  /**
   * Reuse a stored session token, renew it with /api/Auth/validate when it is
   * close to expiry, and fall back to a new API-key login. Returns the token
   * and the credential bundle to persist (unchanged when nothing rotated).
   */
  async getSession(credentials, { forceLogin = false } = {}) {
    const firm = firmFor(credentials.firm);
    if (!firm) throw safeError('Select your ProjectX firm.', { status: 400 });
    const expiresMs = Date.parse(credentials.session_expires_at || '');
    const remaining = Number.isFinite(expiresMs) ? expiresMs - Date.now() : -1;

    if (!forceLogin && credentials.session_token && remaining > TOKEN_REUSE_MARGIN_MS) {
      return { token: credentials.session_token, credentials, rotated: false };
    }

    if (!forceLogin && credentials.session_token && remaining > 60 * 1000) {
      try {
        const data = await this.post(firm, '/api/Auth/validate', {}, credentials.session_token);
        if (data.success === true && data.newToken) {
          const next = {
            ...credentials,
            session_token: data.newToken,
            session_expires_at: new Date(Date.now() + TOKEN_LIFETIME_MS).toISOString()
          };
          return { token: data.newToken, credentials: next, rotated: true };
        }
      } catch (error) {
        if (error.transient) throw error;
      }
    }

    const session = await this.login(credentials);
    const next = { ...credentials, session_token: session.token, session_expires_at: session.expiresAt };
    return { token: session.token, credentials: next, rotated: true };
  }

  /**
   * Run an authenticated call, logging in again once if the stored token was
   * rejected. `state` carries the token and bundle across calls in one sync.
   */
  async authed(state, path, body) {
    const firm = firmFor(state.credentials.firm);
    const data = await this.post(firm, path, body, state.token).catch(async error => {
      if (!error.needsReauth || state.relogged) throw error;
      state.relogged = true;
      const session = await this.getSession(state.credentials, { forceLogin: true });
      state.token = session.token;
      state.credentials = session.credentials;
      state.rotated = true;
      return this.post(firm, path, body, state.token);
    });
    if (data.success !== true) {
      throw safeError(`ProjectX ${path} failed${data.errorMessage ? `: ${String(data.errorMessage).slice(0, 200)}` : ` (error ${data.errorCode})`}.`);
    }
    return data;
  }

  async listAccounts(state) {
    const data = await this.authed(state, '/api/Account/search', { onlyActiveAccounts: false });
    if (!Array.isArray(data.accounts)) throw safeError('ProjectX returned an invalid account list.');
    return data.accounts
      .filter(account => account && account.id !== undefined && account.id !== null)
      .map(account => ({
        id: String(account.id),
        name: String(account.name || account.id),
        canTrade: account.canTrade !== false,
        simulated: account.simulated ?? null
      }));
  }

  selectAccount(accounts, wanted) {
    if (!wanted) return null;
    const needle = String(wanted).trim().toLowerCase();
    return accounts.find(account => account.id === needle || account.name.toLowerCase() === needle) || null;
  }

  async validateCredentials(credentials = {}, _environment = 'live') {
    const firm = firmFor(credentials.firm);
    if (!firm) return { valid: false, message: 'Select your ProjectX firm.' };
    if (!credentials.username || !credentials.api_key) {
      return { valid: false, message: 'ProjectX username and API key are required.' };
    }
    try {
      const session = await this.getSession(credentials);
      const state = { token: session.token, credentials: session.credentials, rotated: session.rotated };
      const accounts = await this.listAccounts(state);
      if (accounts.length === 0) {
        return { valid: false, message: 'ProjectX accepted the key but this login has no trading accounts.' };
      }
      let selected = null;
      if (credentials.account) {
        selected = this.selectAccount(accounts, credentials.account);
        if (!selected) {
          return { valid: false, message: `No ProjectX account named or numbered "${String(credentials.account).slice(0, 64)}" under this login.` };
        }
      }
      const username = String(credentials.username).toLowerCase();
      return {
        valid: true,
        message: selected
          ? `Connected to ${firm.label} account ${selected.name}`
          : `Connected to ${firm.label} (${accounts.length} account${accounts.length === 1 ? '' : 's'})`,
        // Stable identity per firm + login (or the selected account), so a
        // second firm or login never overwrites this connection.
        accountId: selected ? `${credentials.firm}:${selected.id}` : `${credentials.firm}:${username}`,
        accountLabel: selected ? `${firm.label} · ${selected.name}` : `${firm.label} · ${credentials.username}`,
        metadata: {
          firm: credentials.firm,
          selectedAccountId: selected ? selected.id : null,
          accounts: accounts.slice(0, 100).map(({ id, name, simulated }) => ({ id, name, simulated }))
        },
        credentials: state.credentials
      };
    } catch (error) {
      return { valid: false, message: error.message };
    }
  }

  /** Search one account's legs, splitting windows that may be capped. */
  async searchTrades(state, accountId, startMs, endMs) {
    const legs = [];
    const queue = [];
    for (let from = startMs; from < endMs; from += SEARCH_WINDOW_MS) {
      queue.push([from, Math.min(endMs, from + SEARCH_WINDOW_MS)]);
    }
    while (queue.length > 0) {
      const [from, to] = queue.shift();
      const data = await this.authed(state, '/api/Trade/search', {
        accountId: Number(accountId),
        startTimestamp: new Date(from).toISOString(),
        endTimestamp: new Date(to).toISOString()
      });
      if (!Array.isArray(data.trades)) throw safeError('ProjectX returned invalid trade history.');
      if (data.trades.length >= SPLIT_THRESHOLD && to - from > MIN_SEARCH_WINDOW_MS) {
        const mid = from + Math.floor((to - from) / 2);
        queue.unshift([from, mid], [mid, to]);
        continue;
      }
      legs.push(...data.trades);
    }
    return legs;
  }

  async getContract(state, contractId, cache) {
    if (cache.has(contractId)) return cache.get(contractId);
    let contract = null;
    try {
      const data = await this.authed(state, '/api/Contract/searchById', { contractId });
      contract = data.contract && data.contract.name ? data.contract : null;
    } catch (error) {
      if (error.transient || error.needsReauth) throw error;
      contract = null;
    }
    cache.set(contractId, contract);
    return contract;
  }

  /**
   * Point value from the contract (tickValue per tickSize), cross-checked
   * against TradeTally's futures table. The contract's own value wins.
   */
  resolveInstrument(contract, warnings) {
    const symbolRaw = String(contract.name || '').trim();
    const symbol = (symbolRaw.includes('.') ? symbolRaw.split('.').pop() : symbolRaw).toUpperCase();
    const instrument = parseInstrumentData(symbol);
    if (instrument.instrumentType !== 'future') {
      warnings.push(`${symbol} is not a recognised futures contract and was skipped.`);
      return null;
    }
    const tickSize = Number(contract.tickSize);
    const tickValue = Number(contract.tickValue);
    const brokerPointValue = tickSize > 0 && tickValue > 0 ? round(tickValue / tickSize, 6) : null;
    if (!(instrument.pointValue > 0)) {
      warnings.push(`${symbol} has no known contract multiplier in TradeTally and was skipped.`);
      return null;
    }
    if (brokerPointValue && Math.abs(brokerPointValue - instrument.pointValue) > 1e-6) {
      warnings.push(`${symbol}: ProjectX reports $${brokerPointValue} per point, TradeTally's table has $${instrument.pointValue}; using ProjectX's value.`);
    }
    return {
      symbol,
      pointValue: brokerPointValue || instrument.pointValue,
      tickSize: tickSize > 0 ? tickSize : null
    };
  }

  /**
   * Turn one account's legs into order-history CSV records. Walks positions
   * per contract (seeded with the open position already stored) so closing
   * legs whose opening is outside the fetched window are dropped instead of
   * becoming bogus opposite-side trades.
   *
   * Legs from before the stored position opened are walked from flat on
   * their own and returned as historyRecords: they are earlier round trips
   * (the importer recognises the ones already stored), and must not be
   * replayed on top of the seeded quantity. A trailing cycle there that never
   * returns to flat is dropped. Legs already on the stored position are
   * recognised by ProjectX leg id (stored as projectx_trade_ids), or, for a
   * position imported from the order-history CSV (one execution per order),
   * by comparing the whole order.
   */
  buildAccountRecords(account, legs, instruments, seedPositions, warnings) {
    const byContract = new Map();
    for (const leg of legs) {
      const instrument = instruments.get(leg.contractId);
      if (!instrument) continue;
      if (!byContract.has(leg.contractId)) byContract.set(leg.contractId, []);
      byContract.get(leg.contractId).push(leg);
    }

    const records = [];
    const historyRecords = [];
    const legMeta = new Map();
    let orphaned = 0;

    for (const [contractId, contractLegs] of byContract) {
      const instrument = instruments.get(contractId);
      const seed = seedPositions[instrument.symbol];
      const seedExecutions = Array.isArray(seed?.executions) ? seed.executions : [];
      const seedStartMs = seed ? Date.parse(seed.entryTime) - 1000 : NaN;

      const knownLegIds = new Set();
      const seedKeys = new Set();
      const legacyKeys = new Set();
      const csvExecutions = [];
      for (const execution of seedExecutions) {
        if (execution.execution_id) seedKeys.add(String(execution.execution_id));
        if (Array.isArray(execution.projectx_trade_ids)) {
          execution.projectx_trade_ids.forEach(id => knownLegIds.add(String(id)));
        } else if (execution.execution_id) {
          // Stored without leg ids: the whole order counts as known.
          legacyKeys.add(String(execution.execution_id));
        } else {
          csvExecutions.push({ ...execution, order_id: undefined, orderId: undefined });
        }
      }

      contractLegs.sort((a, b) => (legTime(a) - legTime(b))
        || (Number(isClosingLeg(b)) - Number(isClosingLeg(a)))
        || (Number(a.id) - Number(b.id)));

      const entries = [];
      for (const leg of contractLegs) {
        const action = Number(leg.side) === 0 ? 'buy' : Number(leg.side) === 1 ? 'sell' : null;
        const size = Math.abs(Number(leg.size));
        const price = Number(leg.price);
        const ms = legTime(leg);
        if (!action || !(size > 0) || !(price > 0) || !Number.isFinite(ms)) continue;
        if (knownLegIds.has(String(leg.id))) continue;
        const closing = isClosingLeg(leg);
        const role = closing ? 'close' : 'open';
        const baseKey = `projectx:${account.id}:${leg.orderId}:${role}`;
        if (legacyKeys.has(baseKey)) continue;
        entries.push({
          leg, action, size, price, ms, closing, role, baseKey,
          historical: Number.isFinite(seedStartMs) && ms < seedStartMs
        });
      }

      // CSV-seeded fills: compare each order (and, for per-fill exports,
      // each leg) with the stored executions by time, quantity and price.
      if (csvExecutions.length > 0) {
        const orders = new Map();
        for (const entry of entries) {
          if (entry.historical) continue;
          if (!orders.has(entry.baseKey)) orders.set(entry.baseKey, []);
          orders.get(entry.baseKey).push(entry);
        }
        const matchesCsv = candidate => csvExecutions.some(execution => executionIdentityMatches(candidate, execution));
        for (const orderEntries of orders.values()) {
          const quantity = orderEntries.reduce((sum, entry) => sum + entry.size, 0);
          const price = round(orderEntries.reduce((sum, entry) => sum + entry.size * entry.price, 0) / quantity, 9);
          const times = [orderEntries[0].ms, orderEntries[orderEntries.length - 1].ms];
          const wholeOrder = times.some(ms => matchesCsv({ action: orderEntries[0].action, quantity, price, datetime: new Date(ms).toISOString() }));
          for (const entry of orderEntries) {
            entry.known = wholeOrder || matchesCsv({
              action: entry.action, quantity: entry.size, price: entry.price, datetime: new Date(entry.ms).toISOString()
            });
          }
        }
      }

      const walks = {
        current: { groups: new Map(), position: seed ? (seed.side === 'long' ? 1 : -1) * Number(seed.quantity || 0) : 0 },
        history: { groups: new Map(), position: 0, sinceFlat: new Set() }
      };
      for (const entry of entries) {
        if (entry.known) continue;
        const walk = entry.historical ? walks.history : walks.current;
        const signed = entry.action === 'buy' ? 1 : -1;
        let size = entry.size;
        if (entry.closing) {
          // A closing leg must reduce an open position on the other side.
          const open = Math.sign(walk.position) === -signed ? Math.abs(walk.position) : 0;
          if (open <= 0) { orphaned++; continue; }
          if (size > open) { orphaned++; size = open; }
        }
        walk.position = addQuantity(walk.position, signed * size);

        let group = walk.groups.get(entry.baseKey);
        if (!group) {
          // A later partial fill of an order already on the stored position
          // needs its own identity, or the importer would treat it as the
          // stored execution.
          const key = !entry.historical && seedKeys.has(entry.baseKey)
            ? `${entry.baseKey}:${entry.leg.id}`
            : entry.baseKey;
          group = {
            key, orderId: String(entry.leg.orderId), role: entry.role, action: entry.action, symbol: instrument.symbol,
            firstMs: entry.ms, quantity: 0, notional: 0, fees: 0, commissions: 0,
            brokerGrossPnl: 0, legIds: []
          };
          walk.groups.set(entry.baseKey, group);
        }
        const fraction = size / entry.size;
        group.quantity = addQuantity(group.quantity, size);
        group.notional += size * entry.price;
        group.fees += Math.abs(Number(entry.leg.fees) || 0) * fraction;
        group.commissions += Math.abs(Number(entry.leg.commissions) || 0) * fraction;
        if (entry.closing) group.brokerGrossPnl += (Number(entry.leg.profitAndLoss) || 0) * fraction;
        group.legIds.push(String(entry.leg.id));

        if (entry.historical) {
          if (walks.history.position === 0) {
            walks.history.position = 0;
            walks.history.sinceFlat.clear();
          } else {
            walks.history.sinceFlat.add(entry.baseKey);
          }
        }
      }
      // History that never returned to flat before the stored position
      // opened is not a complete round trip.
      for (const baseKey of walks.history.sinceFlat) walks.history.groups.delete(baseKey);

      for (const [walk, target] of [[walks.current, records], [walks.history, historyRecords]]) {
        for (const group of walk.groups.values()) {
          const raw = {
            Id: group.key,
            AccountName: account.name,
            ContractName: group.symbol,
            Status: 'Filled',
            Size: String(group.quantity),
            Side: group.action === 'buy' ? 'Bid' : 'Ask',
            FilledAt: new Date(group.firstMs).toISOString(),
            ExecutePrice: String(round(group.notional / group.quantity, 9)),
            PositionDisposition: group.role === 'close' ? 'Closing' : 'Opening',
            Type: ''
          };
          const record = normalizeProjectXOrderRecord(raw);
          if (!record) continue;
          record.Commission = round(group.commissions, 6);
          record.Fees = round(group.fees, 6);
          target.push({ record, sortMs: group.firstMs, closing: group.role === 'close' });
          legMeta.set(group.key, group);
        }
      }
    }

    if (orphaned > 0) {
      warnings.push(`${account.name}: ${orphaned} closing fill${orphaned === 1 ? '' : 's'} belonged to positions opened before the synced period and were skipped. Sync from an earlier start date to include them.`);
    }

    // Closing fills sort ahead of opening fills at the same instant (reversals).
    const ordered = list => list
      .sort((a, b) => (a.sortMs - b.sortMs) || (Number(b.closing) - Number(a.closing)))
      .map(entry => entry.record);
    return { records: ordered(records), historyRecords: ordered(historyRecords), legMeta };
  }

  async buildTrades(accountLegs, instruments, existingContext, connection, { requestedStartMs, timezone, warnings }) {
    const openPositions = existingContext.existingOpenPositions || [];
    const singleAccount = accountLegs.length <= 1;
    const trades = [];

    for (const { account, legs } of accountLegs) {
      const seedPositions = {};
      for (const position of openPositions) {
        if (position.instrumentType && position.instrumentType !== 'future') continue;
        const positionAccount = position.accountIdentifier || '';
        if (positionAccount === account.name || (singleAccount && !positionAccount)) {
          // Copy: the parser appends fills to the position's executions
          // array, and the importer reads the same context afterwards.
          seedPositions[position.symbol] = {
            ...position,
            executions: Array.isArray(position.executions) ? [...position.executions] : []
          };
        }
      }

      const { records, historyRecords, legMeta } = this.buildAccountRecords(account, legs, instruments, seedPositions, warnings);
      if (records.length === 0 && historyRecords.length === 0) continue;

      const parserContext = { accountColumnName: 'Account', hasAccountColumn: true, existingExecutions: {} };
      const parsed = [
        // Round trips closed before the stored position opened: no seed.
        ...(historyRecords.length ? await parseGenericTransactions(historyRecords, {}, null, parserContext) : []),
        ...(records.length ? await parseGenericTransactions(records, seedPositions, null, parserContext) : [])
      ];

      for (const trade of parsed) {
        const executions = Array.isArray(trade.executions) ? trade.executions : [];
        let brokerGross = 0;
        let hasBrokerGross = false;
        for (const execution of executions) {
          const meta = execution.orderId ? legMeta.get(execution.orderId) : null;
          if (!meta) continue;
          // The record key is a TradeTally identity, not a ProjectX order id:
          // keep it out of orderId so CSV-imported fills still match by time,
          // quantity and price.
          execution.execution_id = meta.key;
          execution.projectx_order_id = meta.orderId;
          execution.projectx_trade_ids = meta.legIds;
          delete execution.orderId;
          if (meta.role === 'close') {
            brokerGross += meta.brokerGrossPnl;
            hasBrokerGross = true;
          }
        }

        const latestMs = Math.max(...executions.map(execution => Date.parse(execution.datetime)).filter(Number.isFinite));
        if (Number.isFinite(requestedStartMs) && Number.isFinite(latestMs) && latestMs < requestedStartMs && !trade.isExistingPosition) {
          continue;
        }

        const instrument = [...instruments.values()].find(item => item && item.symbol === trade.symbol);
        if (instrument) {
          trade.pointValue = instrument.pointValue;
          if (instrument.tickSize) trade.tickSize = instrument.tickSize;
        }

        // ProjectX's closing legs carry the gross P&L it booked. TradeTally
        // recomputes P&L from fills and the contract multiplier; flag any
        // difference rather than silently storing a different number.
        if (hasBrokerGross && trade.exitPrice != null && instrument && !trade.isExistingPosition) {
          const direction = trade.side === 'long' ? 1 : -1;
          const computed = (Number(trade.exitPrice) - Number(trade.entryPrice)) * Number(trade.quantity) * instrument.pointValue * direction;
          if (Math.abs(computed - brokerGross) > 0.01) {
            warnings.push(`${account.name} ${trade.symbol} ${String(trade.entryTime).slice(0, 16)}: computed gross P&L ${computed.toFixed(2)} differs from ProjectX's ${brokerGross.toFixed(2)}.`);
          }
        }

        trades.push({
          ...trade,
          tradeDate: dateInTimezone(trade.entryTime, timezone) || trade.tradeDate,
          broker: 'projectx',
          brokerConnectionId: connection.id,
          accountIdentifier: trade.accountIdentifier || account.name
        });
      }
    }
    return trades;
  }

  /**
   * The ProjectX completed-trades CSV writes one trade per closing fill. A
   * synced round trip that scales out therefore matches several stored
   * trades, and the importer would rewrite one of them into the whole round
   * trip while the others stay, double counting contracts. Such trades are
   * already in the journal: leave them alone.
   */
  async dropTradesSplitAcrossImports(userId, trades) {
    if (trades.length === 0 || typeof ibkrService.getExistingTradesForDuplicateCheck !== 'function') {
      return { trades, covered: 0 };
    }
    const existing = await ibkrService.getExistingTradesForDuplicateCheck(userId, trades);
    const kept = [];
    let covered = 0;
    for (const trade of trades) {
      if (trade.isExistingPosition) { kept.push(trade); continue; }
      const symbol = String(trade.symbol).toUpperCase();
      const executions = trade.executionData || trade.executions || [];
      const matches = (existing || []).filter(row => {
        if (String(row.symbol || '').toUpperCase() !== symbol) return false;
        if (row.account_identifier && trade.accountIdentifier && row.account_identifier !== trade.accountIdentifier) return false;
        let stored = row.executions;
        if (typeof stored === 'string') {
          try { stored = JSON.parse(stored); } catch { stored = []; }
        }
        return Array.isArray(stored) && executions.some(execution => stored.some(other => executionIdentityMatches(execution, other)));
      });
      if (matches.length >= 2) covered++;
      else kept.push(trade);
    }
    return { trades: kept, covered };
  }

  resolveWindow(_connection, { startDate, endDate } = {}) {
    const now = Date.now();
    let requestedStartMs;
    // Without a start date every sync re-reads the default lookback. Narrowing
    // to the last sync would strand history a capped free sync left behind.
    if (startDate) {
      requestedStartMs = Date.parse(`${String(startDate).slice(0, 10)}T00:00:00Z`);
    } else {
      requestedStartMs = now - DEFAULT_LOOKBACK_DAYS * DAY_MS;
    }
    let endMs = endDate ? Date.parse(`${String(endDate).slice(0, 10)}T23:59:59.999Z`) : now;
    if (!Number.isFinite(endMs) || endMs > now) endMs = now;
    if (!Number.isFinite(requestedStartMs)) requestedStartMs = now - DEFAULT_LOOKBACK_DAYS * DAY_MS;
    return { requestedStartMs, fetchStartMs: requestedStartMs - OPEN_POSITION_LOOKBACK_MS, endMs };
  }

  async syncTrades(connection, options = {}) {
    const { syncLogId } = options;
    const stored = connection.apiCredentials;
    if (!stored || !stored.username || !stored.api_key || !firmFor(stored.firm)) {
      throw new Error('ProjectX credentials are missing. Reconnect the account.');
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    const warnings = [];
    let state;
    try {
      const session = await this.getSession(stored);
      state = { token: session.token, credentials: session.credentials, rotated: session.rotated };

      const accounts = await this.listAccounts(state);
      const selectedId = connection.brokerMetadata?.selectedAccountId || null;
      const targets = selectedId ? accounts.filter(account => account.id === String(selectedId)) : accounts;
      if (selectedId && targets.length === 0) {
        throw safeError('The selected ProjectX account is no longer available under this login. Reconnect to choose another.');
      }

      const { requestedStartMs, fetchStartMs, endMs } = this.resolveWindow(connection, options);
      const accountLegs = [];
      let legCount = 0;
      for (const account of targets) {
        let raw;
        try {
          raw = await this.searchTrades(state, account.id, fetchStartMs, endMs);
        } catch (error) {
          // A closed or restricted account must not block the others.
          if (error.transient || error.needsReauth) throw error;
          warnings.push(`${account.name} was skipped: ${error.message}`);
          continue;
        }
        const unique = new Map();
        for (const leg of raw) {
          if (!leg || leg.voided === true || leg.id === undefined) continue;
          unique.set(String(leg.id), leg);
        }
        const legs = [...unique.values()];
        legCount += legs.length;
        if (legs.length) accountLegs.push({ account, legs });
      }

      const contractCache = new Map();
      const instruments = new Map();
      for (const contractId of new Set(accountLegs.flatMap(entry => entry.legs.map(leg => leg.contractId)))) {
        const contract = await this.getContract(state, contractId, contractCache);
        if (!contract) {
          warnings.push(`Contract ${String(contractId).slice(0, 40)} could not be looked up and its fills were skipped.`);
          instruments.set(contractId, null);
          continue;
        }
        instruments.set(contractId, this.resolveInstrument(contract, warnings));
      }

      if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: legCount });

      const existingContext = await ibkrService.getExistingContext(connection.userId);
      const timezone = await getUserTimezone(connection.userId);
      const trades = await this.buildTrades(accountLegs, instruments, existingContext, connection, {
        requestedStartMs, timezone, warnings
      });

      const { trades: importable, covered } = await this.dropTradesSplitAcrossImports(connection.userId, trades);
      if (covered > 0) {
        warnings.push(`${covered} synced trade${covered === 1 ? ' matches' : 's match'} fills already imported as several separate trades (for example from the ProjectX trades CSV) and ${covered === 1 ? 'was' : 'were'} left unchanged.`);
      }

      if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
      const result = await ibkrService.importTrades(connection.userId, importable, existingContext, {
        importLimit: options.importLimit ?? null
      });
      result.duplicates = (result.duplicates || 0) + covered;
      const allWarnings = [...(result.warnings || []), ...warnings.slice(0, 50)];
      if (warnings.length > 50) allWarnings.push(`${warnings.length - 50} more ProjectX warnings were omitted.`);
      return { ...result, warnings: allWarnings, outcome: result.outcome || (allWarnings.length ? 'warning' : undefined) };
    } catch (error) {
      if (error.needsReauth && !error.transient && /rejected|sign-in|agreements|subscription|disabled/i.test(error.message)) {
        await BrokerConnection.updateStatus(connection.id, 'expired', error.message);
      }
      throw error;
    } finally {
      if (state?.rotated) {
        await BrokerConnection.updateApiCredentials(connection.id, state.credentials).catch(error => {
          console.warn(`[PROJECTX] Could not store the renewed session for connection ${connection.id}: ${error.message}`);
        });
      }
    }
  }
}

module.exports = new ProjectXService();
module.exports.FIRMS = FIRMS;
