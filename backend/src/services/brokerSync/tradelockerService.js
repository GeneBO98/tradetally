/**
 * TradeLocker broker sync (forex/CFD brokers and prop firms on TradeLocker).
 *
 * Built against the official TradeLocker Public API docs, fetched 2026-12-01:
 *   Getting started (base URLs, accNum, rate/data limits):
 *     https://public-api.tradelocker.com/docs/getting-started
 *   Order vs position ids:
 *     https://public-api.tradelocker.com/docs/difference-between-orderid-and-positionid
 *   POST /auth/jwt/token      https://public-api.tradelocker.com/reference/getjwttokens
 *   POST /auth/jwt/refresh    https://public-api.tradelocker.com/reference/getjwtrefreshtokens
 *   GET  /auth/jwt/all-accounts  https://public-api.tradelocker.com/reference/getallaccounts
 *   GET  /trade/config        https://public-api.tradelocker.com/reference/getconfigusingget
 *   GET  /trade/accounts/{accountId}/ordersHistory
 *                             https://public-api.tradelocker.com/reference/getordershistory
 *   GET  /trade/instruments/{tradableInstrumentId}
 *                             https://public-api.tradelocker.com/reference/getinstrumentdetails
 * and the official client (github.com/TradeLocker/tradelocker-python), which
 * sums signed filled-order quantities per positionId to size a position.
 *
 * TradeLocker has no API keys: the public API signs in with the trader's
 * email, password and server and returns a short-lived access token plus a
 * rotating refresh token. The password is kept in the encrypted credential
 * bundle so the sync can sign in again when the refresh token lapses.
 *
 * The public API has no closed-position history, realized P&L, commission or
 * swap data; only final orders (ordersHistory, columnar rows described by
 * /trade/config). Filled orders are grouped by positionId into round trips.
 * Quantities are units (lots x the instrument's lotSize) and prices are
 * converted from the quote currency to USD at the position's opening date, as
 * the OANDA sync does, so P&L is gross of commission and swap.
 */

const { normalizePositionQuantity, addQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const ibkrService = require('./ibkrService');
const currencyConverter = require('../../utils/currencyConverter');
const { parseForexPair } = require('../../utils/forexSymbols');
const { dateInTimezone } = require('../pnlEngine');
const { getUserTimezone } = require('../../utils/timezone');

const API_BASES = Object.freeze({
  demo: 'https://demo.tradelocker.com/backend-api',
  live: 'https://live.tradelocker.com/backend-api'
});

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCESS_REUSE_MARGIN_MS = 2 * 60 * 1000;
const DEFAULT_REFRESH_LIFETIME_MS = 7 * DAY_MS;
const DEFAULT_LOOKBACK_DAYS = 90;
// Swing positions can be open for weeks; fetch their opening orders too.
const OPEN_POSITION_LOOKBACK_MS = 30 * DAY_MS;
const MIN_HISTORY_WINDOW_MS = 60 * 1000;
const MAX_HISTORY_REQUESTS = 400;
const MAX_RATE_LIMIT_RETRIES = 3;
// Documented defaults (/trade/config rateLimits): ordersHistory 1/s, others 2/s.
const DEFAULT_INTERVAL_MS = { history: 1100, other: 550 };

const DEFAULT_HISTORY_COLUMNS = [
  'id', 'tradableInstrumentId', 'routeId', 'qty', 'side', 'type', 'status', 'filledQty',
  'avgPrice', 'price', 'stopPrice', 'validity', 'expireDate', 'createdDate', 'lastModified',
  'isOpen', 'positionId', 'stopLoss', 'stopLossType', 'takeProfit', 'takeProfitType', 'strategyId'
];

const DEFAULT_POSITION_COLUMNS = [
  'id', 'tradableInstrumentId', 'routeId', 'side', 'qty', 'avgPrice', 'stopLossId', 'takeProfitId',
  'openDate', 'unrealizedPl', 'strategyId'
];

// TradeLocker instrument type -> TradeTally instrument type. Futures,
// options and spread bets need contract terms the public API does not give.
const INSTRUMENT_TYPES = Object.freeze({
  FOREX: 'forex',
  CRYPTO: 'cfd',
  INDICES: 'cfd',
  EQUITY_CFD: 'cfd',
  FUTURES_CFD: 'cfd',
  EQUITY: 'stock',
  ETF: 'stock'
});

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

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function apiBase(environment) {
  return API_BASES[environment === 'demo' ? 'demo' : 'live'];
}

function normalizeSymbol(name, type) {
  const raw = String(name || '').trim().toUpperCase();
  if (type === 'FOREX') {
    for (const candidate of [raw, raw.replace(/[._-][A-Z0-9]+$/, '')]) {
      try {
        return parseForexPair(candidate).pair;
      } catch { /* try the next form */ }
    }
  }
  return raw;
}

class TradeLockerService extends OAuthBrokerBase {
  constructor() {
    super({ brokerType: 'tradelocker', displayName: 'TradeLocker', logPrefix: 'TRADELOCKER' });
    this.lastRequestAt = { history: 0, other: 0 };
    this.intervalMs = { ...DEFAULT_INTERVAL_MS };
    this.descriptor = {
      brokerType: 'tradelocker',
      displayName: 'TradeLocker',
      category: 'forex',
      abbrev: 'TL',
      tagline: 'Forex and CFD brokers and prop firms on TradeLocker',
      docsUrl: 'https://public-api.tradelocker.com/docs/getting-started',
      environments: [
        { value: 'live', label: 'Live' },
        { value: 'demo', label: 'Demo' }
      ],
      credentialFields: [
        { key: 'email', label: 'TradeLocker email', type: 'text', required: true },
        { key: 'password', label: 'TradeLocker password', type: 'password', required: true },
        {
          key: 'server',
          label: 'Server',
          type: 'text',
          required: true,
          help: 'The server you choose when signing in to TradeLocker (your broker or prop firm).'
        },
        {
          key: 'account',
          label: 'Account number (optional)',
          type: 'text',
          required: false,
          help: 'Leave blank to sync every account on this login, or enter the number shown after # in the account switcher.'
        }
      ],
      setupSteps: [
        'TradeLocker\'s API has no API keys or read-only logins: it signs in with your TradeLocker email, password and server.',
        'TradeTally stores the password encrypted and uses it only to sign in again when TradeLocker\'s session lapses. Changing the password stops syncing until you reconnect.',
        'Pick Demo or Live to match where you sign in, and enter the server name exactly as shown on the TradeLocker sign-in screen.',
        'TradeLocker\'s API does not report commissions, swaps or realized P&L, so synced P&L is calculated from fill prices and excludes those costs.'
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
  async throttle(kind) {
    const now = Date.now();
    const slot = Math.max(now, this.lastRequestAt[kind] + this.intervalMs[kind]);
    this.lastRequestAt[kind] = slot;
    if (slot > now) await this.sleep(slot - now);
  }

  headers(token, accNum) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (accNum !== undefined && accNum !== null) headers.accNum = String(accNum);
    if (process.env.TRADELOCKER_DEVELOPER_API_KEY) headers['developer-api-key'] = process.env.TRADELOCKER_DEVELOPER_API_KEY;
    return headers;
  }

  /**
   * One request to a fixed TradeLocker base URL. Axios errors carry the
   * request body (password) and headers (token), so only new, sanitized
   * errors leave this function.
   */
  async request(environment, method, path, { body, params, token, accNum, kind = 'other' } = {}, attempt = 0) {
    await this.throttle(kind);
    let response;
    try {
      response = await axios({
        method,
        url: `${apiBase(environment)}${path}`,
        data: body,
        params,
        headers: { ...this.headers(token, accNum), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        timeout: 30000,
        maxRedirects: 0
      });
    } catch (error) {
      const status = error.response?.status;
      if (status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(error.response?.headers?.['retry-after']);
        await this.sleep(Math.min(30000, Math.max(1500, Number.isFinite(retryAfter) ? retryAfter * 1000 : 3000 * (attempt + 1))));
        return this.request(environment, method, path, { body, params, token, accNum, kind }, attempt + 1);
      }
      if (status === 401) throw safeError('TradeLocker session expired or was rejected.', { auth: true, status: 401 });
      if (status === 403) throw safeError('TradeLocker denied access to this account.', { status: 403 });
      const transient = !status || status === 408 || status === 429 || status >= 500;
      throw safeError(
        transient ? 'TradeLocker could not be reached. Please try syncing again.' : `TradeLocker rejected the request (HTTP ${status}).`,
        { transient, status }
      );
    }
    const data = response?.data;
    if (!data || typeof data !== 'object') throw safeError('TradeLocker returned an unexpected response.', { transient: true });
    if (data.s && data.s !== 'ok') {
      throw safeError(`TradeLocker request failed${data.errmsg ? `: ${String(data.errmsg).slice(0, 200)}` : ''}.`);
    }
    return data;
  }

  tokensFrom(data) {
    if (!data?.accessToken || !data?.refreshToken) throw safeError('TradeLocker did not return a session.', { transient: true });
    const accessMs = Date.parse(data.expireDate || '') || jwtExpiryMs(data.accessToken) || Date.now() + 60 * 60 * 1000;
    const refreshMs = jwtExpiryMs(data.refreshToken) || Date.now() + DEFAULT_REFRESH_LIFETIME_MS;
    return {
      access_token: data.accessToken,
      access_expires_at: new Date(accessMs).toISOString(),
      refresh_token: data.refreshToken,
      refresh_expires_at: new Date(refreshMs).toISOString()
    };
  }

  async login(credentials, environment) {
    if (!credentials.email || !credentials.password || !credentials.server) {
      throw safeError('TradeLocker email, password and server are required.', { status: 400 });
    }
    try {
      const data = await this.request(environment, 'post', '/auth/jwt/token', {
        body: { email: credentials.email, password: credentials.password, server: credentials.server }
      });
      return this.tokensFrom(data);
    } catch (error) {
      if (error.transient) throw error;
      throw safeError(
        `TradeLocker rejected the email, password or server for the ${environment === 'demo' ? 'Demo' : 'Live'} environment.`,
        { auth: true, status: 400 }
      );
    }
  }

  /**
   * Reuse the stored access token, rotate it with the refresh token, and
   * fall back to a password sign-in. Returns the bundle to persist.
   */
  async getSession(credentials, environment, { forceLogin = false } = {}) {
    const now = Date.now();
    const accessMs = Date.parse(credentials.access_expires_at || '');
    if (!forceLogin && credentials.access_token && accessMs - now > ACCESS_REUSE_MARGIN_MS) {
      return { token: credentials.access_token, credentials, rotated: false };
    }
    const refreshMs = Date.parse(credentials.refresh_expires_at || '');
    if (!forceLogin && credentials.refresh_token && refreshMs - now > 60 * 1000) {
      try {
        const data = await this.request(environment, 'post', '/auth/jwt/refresh', {
          body: { refreshToken: credentials.refresh_token }
        });
        const tokens = this.tokensFrom(data);
        return { token: tokens.access_token, credentials: { ...credentials, ...tokens }, rotated: true };
      } catch (error) {
        if (error.transient) throw error;
      }
    }
    const tokens = await this.login(credentials, environment);
    return { token: tokens.access_token, credentials: { ...credentials, ...tokens }, rotated: true };
  }

  /** Authenticated GET with one forced sign-in if the token was rejected. */
  async authed(state, path, options = {}) {
    try {
      return await this.request(state.environment, 'get', path, { ...options, token: state.token });
    } catch (error) {
      if (!error.needsReauth || state.relogged) throw error;
      state.relogged = true;
      const session = await this.getSession(state.credentials, state.environment, { forceLogin: true });
      state.token = session.token;
      state.credentials = session.credentials;
      state.rotated = true;
      return this.request(state.environment, 'get', path, { ...options, token: state.token });
    }
  }

  async listAccounts(state) {
    const data = await this.authed(state, '/auth/jwt/all-accounts');
    if (!Array.isArray(data.accounts)) throw safeError('TradeLocker returned an invalid account list.');
    return data.accounts
      .filter(account => account && /^\d{1,20}$/.test(String(account.id)) && /^\d{1,6}$/.test(String(account.accNum)))
      .map(account => ({
        id: String(account.id),
        accNum: String(account.accNum),
        name: account.name ? String(account.name) : null,
        currency: /^[A-Z]{3}$/.test(account.currency || '') ? account.currency : null,
        status: account.status || null
      }));
  }

  selectAccount(accounts, wanted) {
    if (!wanted) return null;
    const needle = String(wanted).trim().replace(/^#/, '');
    return accounts.find(account => account.id === needle) || null;
  }

  identity(credentials) {
    return `${String(credentials.server).trim().toLowerCase()}:${String(credentials.email).trim().toLowerCase()}`;
  }

  async validateCredentials(credentials = {}, environment = 'live') {
    if (!credentials.email || !credentials.password || !credentials.server) {
      return { valid: false, message: 'TradeLocker email, password and server are required.' };
    }
    try {
      const session = await this.getSession(credentials, environment);
      const state = { environment, token: session.token, credentials: session.credentials, rotated: session.rotated };
      const accounts = await this.listAccounts(state);
      if (accounts.length === 0) {
        return { valid: false, message: 'TradeLocker signed in but this login has no trading accounts.' };
      }
      let selected = null;
      if (credentials.account) {
        selected = this.selectAccount(accounts, credentials.account);
        if (!selected) {
          return { valid: false, message: `No TradeLocker account #${String(credentials.account).replace(/^#/, '').slice(0, 24)} on this login.` };
        }
      }
      const server = String(credentials.server).trim();
      return {
        valid: true,
        message: selected
          ? `Connected to TradeLocker account #${selected.id}`
          : `Connected to TradeLocker (${accounts.length} account${accounts.length === 1 ? '' : 's'})`,
        accountId: selected ? `${server.toLowerCase()}:${selected.id}` : this.identity(credentials),
        accountLabel: selected ? `TradeLocker · ${server} #${selected.id}` : `TradeLocker · ${server}`,
        metadata: {
          server,
          selectedAccountId: selected ? selected.id : null,
          accounts: accounts.slice(0, 50).map(({ id, currency, status }) => ({ id, currency, status }))
        },
        credentials: state.credentials
      };
    } catch (error) {
      return { valid: false, message: error.message };
    }
  }

  async loadConfig(state, accNum) {
    try {
      const data = await this.authed(state, '/trade/config', { accNum });
      const config = data.d || {};
      const columnsOf = panel => (Array.isArray(panel?.columns) ? panel.columns.map(column => column?.id).filter(Boolean) : []);
      const columns = columnsOf(config.ordersHistoryConfig);
      const positionColumns = columnsOf(config.positionsConfig);
      for (const limit of Array.isArray(config.rateLimits) ? config.rateLimits : []) {
        const per = limit.measure === 'MINUTES' ? 60000 : 1000;
        const intervalMs = Math.ceil((Number(limit.intervalNum) * per) / Number(limit.limit)) + 100;
        if (!Number.isFinite(intervalMs) || intervalMs <= 0) continue;
        if (limit.rateLimitType === 'GET_ORDERS_HISTORY') this.intervalMs.history = Math.max(intervalMs, 250);
        if (limit.rateLimitType === 'GET_INSTRUMENT_DETAILS') this.intervalMs.other = Math.max(intervalMs, 250);
      }
      return {
        history: columns.includes('positionId') && columns.includes('filledQty') ? columns : DEFAULT_HISTORY_COLUMNS,
        positions: positionColumns.includes('id') && positionColumns.includes('qty') ? positionColumns : DEFAULT_POSITION_COLUMNS
      };
    } catch (error) {
      if (error.transient || error.needsReauth) throw error;
      return { history: DEFAULT_HISTORY_COLUMNS, positions: DEFAULT_POSITION_COLUMNS };
    }
  }

  /** Fetch final orders, halving any window that reports hasMore. */
  async fetchOrdersHistory(state, account, columns, startMs, endMs) {
    const rows = new Map();
    const queue = [[startMs, endMs]];
    let requests = 0;
    while (queue.length > 0) {
      const [from, to] = queue.shift();
      if (++requests > MAX_HISTORY_REQUESTS) throw safeError('TradeLocker order history is too large to sync in one run. Choose a later start date.');
      const data = await this.authed(state, `/trade/accounts/${account.id}/ordersHistory`, {
        accNum: account.accNum,
        params: { from, to },
        kind: 'history'
      });
      const list = data.d?.ordersHistory;
      if (!Array.isArray(list)) throw safeError('TradeLocker returned invalid order history.');
      if (data.d.hasMore === true) {
        if (to - from <= MIN_HISTORY_WINDOW_MS) throw safeError('TradeLocker order history could not be paged. Please try a narrower date range.');
        const mid = from + Math.floor((to - from) / 2);
        queue.unshift([from, mid], [mid + 1, to]);
        continue;
      }
      for (const raw of list) {
        if (!Array.isArray(raw)) continue;
        const row = Object.fromEntries(columns.map((column, index) => [column, raw[index]]));
        if (row.id !== undefined && row.id !== null) rows.set(String(row.id), row);
      }
    }
    return [...rows.values()];
  }

  /** Current open positions as positionId -> signed lots. */
  async fetchOpenPositions(state, account, columns) {
    const data = await this.authed(state, `/trade/accounts/${account.id}/positions`, { accNum: account.accNum, kind: 'history' });
    const list = data.d?.positions;
    if (!Array.isArray(list)) throw safeError('TradeLocker returned invalid open positions.');
    const open = new Map();
    for (const raw of list) {
      if (!Array.isArray(raw)) continue;
      const position = Object.fromEntries(columns.map((column, index) => [column, raw[index]]));
      const lots = Math.abs(Number(position.qty));
      if (position.id === undefined || position.id === null || !(lots > 0)) continue;
      open.set(String(position.id), String(position.side).toLowerCase() === 'sell' ? -lots : lots);
    }
    return open;
  }

  async getInstrument(state, account, tradableInstrumentId, routeId, cache) {
    const key = String(tradableInstrumentId);
    if (cache.has(key)) return cache.get(key);
    let instrument = null;
    try {
      const data = await this.authed(state, `/trade/instruments/${encodeURIComponent(key)}`, {
        accNum: account.accNum,
        params: { routeId }
      });
      instrument = data.d && data.d.name ? data.d : null;
    } catch (error) {
      if (error.transient || error.needsReauth) throw error;
    }
    cache.set(key, instrument);
    return instrument;
  }

  toFill(row) {
    const status = String(row.status || '').toLowerCase();
    if (status === 'rejected') return null;
    const lots = Math.abs(Number(row.filledQty));
    const price = Number(row.avgPrice);
    const action = String(row.side || '').toLowerCase();
    const timeMs = Number(row.lastModified) || Number(row.createdDate);
    if (!(lots > 0) || !(price > 0) || !['buy', 'sell'].includes(action) || !Number.isFinite(timeMs) || timeMs <= 0) return null;
    if (row.positionId === undefined || row.positionId === null || row.positionId === '' || row.positionId === '0') return null;
    return {
      orderId: String(row.id),
      positionId: String(row.positionId),
      instrumentId: String(row.tradableInstrumentId),
      routeId: row.routeId,
      action,
      lots,
      price,
      timeMs,
      isOpen: String(row.isOpen).toLowerCase() === 'true'
    };
  }

  /**
   * Is part of this position's history missing (opened before the fetched
   * window)? With the window ending now, the filled lots must net to the
   * position's current size (0 once closed). Otherwise fall back to the
   * undocumented isOpen flag, when the server sets it on some fills.
   */
  isIncompletePosition(fills, currentLots, { useIsOpen }) {
    if (currentLots !== null && currentLots !== undefined) {
      const net = fills.reduce((total, fill) => addQuantity(total, fill.action === 'buy' ? fill.lots : -fill.lots), 0);
      return normalizePositionQuantity(net) !== normalizePositionQuantity(currentLots);
    }
    return useIsOpen && !fills[0].isOpen;
  }

  /**
   * Walk one position's fills flat-to-flat. Seeded positions start from the
   * open trade already stored.
   */
  buildPositionTrades({ fills, seed, instrument, account, accountIdentifier, quoteUsd, connection, timezone, environment }) {
    const executionId = fill => `tradelocker:${environment}:${account.id}:${fill.orderId}`;
    const seedExecutions = Array.isArray(seed?.executions) ? seed.executions : [];
    const known = new Set(seedExecutions.map(execution => execution.execution_id).filter(Boolean));
    const fresh = fills.filter(fill => !known.has(executionId(fill)));
    if (fresh.length === 0) return { trades: [] };

    const lotSize = Number(instrument.lotSize);
    const trades = [];
    let position = seed ? (seed.side === 'long' ? 1 : -1) * normalizePositionQuantity(seed.quantity) : 0;
    let current = seed
      ? { side: seed.side, executions: [...seedExecutions], existingTradeId: seed.id, isUpdate: true }
      : null;

    const finish = (open) => {
      if (!current || current.executions.length === 0) return;
      const entries = current.executions.filter(execution => (current.side === 'long') === (execution.action === 'buy'));
      const exits = current.executions.filter(execution => (current.side === 'long') !== (execution.action === 'buy'));
      const sum = (list, field) => list.reduce((total, execution) => total + Number(execution[field] || 0), 0);
      const sumQuantity = list => list.reduce((total, execution) => addQuantity(total, execution.quantity), 0);
      const entryQty = sumQuantity(entries);
      const exitQty = sumQuantity(exits);
      const vwap = list => list.reduce((total, execution) => total + Number(execution.quantity) * Number(execution.price), 0)
        / sumQuantity(list);
      const entryTime = current.executions[0].datetime;
      const exitTime = open ? null : current.executions[current.executions.length - 1].datetime;
      const entryPrice = entryQty > 0 ? round(vwap(entries)) : null;
      const exitPrice = !open && exitQty > 0 ? round(vwap(exits)) : null;
      trades.push({
        symbol: instrument.symbol,
        side: current.side,
        quantity: entryQty,
        entryPrice,
        exitPrice,
        entryTime,
        exitTime,
        tradeDate: dateInTimezone(exitTime || entryTime, timezone),
        commission: 0,
        fees: 0,
        broker: 'tradelocker',
        brokerConnectionId: connection.id,
        accountIdentifier,
        instrumentType: instrument.instrumentType,
        originalCurrency: instrument.quoteCurrency,
        exchangeRate: quoteUsd,
        originalEntryPriceCurrency: entryPrice == null ? null : round(entryPrice / quoteUsd),
        originalExitPriceCurrency: exitPrice == null ? null : round(exitPrice / quoteUsd),
        executionData: current.executions,
        ...(current.existingTradeId ? { existingTradeId: current.existingTradeId, isUpdate: true } : {})
      });
      current = null;
    };

    for (const fill of fresh) {
      const signed = fill.action === 'buy' ? 1 : -1;
      let remaining = normalizePositionQuantity(fill.lots * lotSize);
      while (remaining > 0) {
        if (position === 0) current = { side: signed > 0 ? 'long' : 'short', executions: [] };
        const closing = Math.sign(position) === -signed;
        const quantity = closing ? Math.min(remaining, Math.abs(position)) : remaining;
        current.executions.push({
          action: fill.action,
          quantity,
          price: round(fill.price * quoteUsd),
          datetime: new Date(fill.timeMs).toISOString(),
          commission: 0,
          fees: 0,
          execution_id: executionId(fill),
          tradelocker_order_id: fill.orderId,
          tradelocker_position_id: fill.positionId,
          lots: normalizePositionQuantity(quantity / lotSize),
          native_price: fill.price
        });
        position = addQuantity(position, signed * quantity);
        remaining = addQuantity(remaining, -quantity);
        if (position === 0) finish(false);
      }
    }
    if (current && position !== 0) finish(true);
    return { trades };
  }

  resolveWindow(_connection, { startDate, endDate } = {}) {
    const now = Date.now();
    // Without a start date every sync re-reads the default lookback. Narrowing
    // to the last sync would strand history a capped free sync left behind.
    let requestedStartMs = startDate
      ? Date.parse(`${String(startDate).slice(0, 10)}T00:00:00Z`)
      : now - DEFAULT_LOOKBACK_DAYS * DAY_MS;
    if (!Number.isFinite(requestedStartMs)) requestedStartMs = now - DEFAULT_LOOKBACK_DAYS * DAY_MS;
    let endMs = endDate ? Date.parse(`${String(endDate).slice(0, 10)}T23:59:59.999Z`) : now;
    if (!Number.isFinite(endMs) || endMs > now) endMs = now;
    return { requestedStartMs, fetchStartMs: requestedStartMs - OPEN_POSITION_LOOKBACK_MS, endMs, endsNow: endMs >= now - 60 * 1000 };
  }

  async quoteToUsd(currency, date, cache) {
    const key = `${currency}:${date}`;
    if (!cache.has(key)) {
      const value = currency === 'USD' ? 1 : Number(await currencyConverter.getForexRate(currency, 'USD', date));
      if (!Number.isFinite(value) || value <= 0) throw new Error(`No USD conversion rate for ${currency} on ${date}`);
      cache.set(key, value);
    }
    return cache.get(key);
  }

  async syncTrades(connection, options = {}) {
    const { syncLogId } = options;
    const environment = connection.brokerEnvironment === 'demo' ? 'demo' : 'live';
    const stored = connection.apiCredentials;
    if (!stored || !stored.email || !stored.password || !stored.server) {
      throw new Error('TradeLocker credentials are missing. Reconnect the account.');
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    const warnings = [];
    let state;
    try {
      const session = await this.getSession(stored, environment);
      state = { environment, token: session.token, credentials: session.credentials, rotated: session.rotated };

      const accounts = await this.listAccounts(state);
      const selectedId = connection.brokerMetadata?.selectedAccountId || null;
      const targets = selectedId ? accounts.filter(account => account.id === String(selectedId)) : accounts;
      if (selectedId && targets.length === 0) {
        throw safeError('The selected TradeLocker account is no longer available on this login. Reconnect to choose another.');
      }

      const { requestedStartMs, fetchStartMs, endMs, endsNow } = this.resolveWindow(connection, options);
      const columns = targets.length
        ? await this.loadConfig(state, targets[0].accNum)
        : { history: DEFAULT_HISTORY_COLUMNS, positions: DEFAULT_POSITION_COLUMNS };
      const perAccount = [];
      let fetched = 0;
      for (const account of targets) {
        try {
          const rows = await this.fetchOrdersHistory(state, account, columns.history, fetchStartMs, endMs);
          const fills = rows.map(row => this.toFill(row)).filter(Boolean);
          fetched += fills.length;
          if (fills.length === 0) continue;
          let openPositions = null;
          if (endsNow) {
            try {
              openPositions = await this.fetchOpenPositions(state, account, columns.positions);
            } catch (error) {
              if (error.transient || error.needsReauth) throw error;
              openPositions = null;
            }
          }
          perAccount.push({ account, fills, openPositions });
        } catch (error) {
          // A closed or restricted account must not block the others.
          if (error.transient || error.needsReauth) throw error;
          warnings.push(`Account #${account.id} was skipped: ${error.message}`);
        }
      }
      if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: fetched });

      const existingContext = await ibkrService.getExistingContext(connection.userId);
      const timezone = await getUserTimezone(connection.userId);
      const instrumentCache = new Map();
      const rateCache = new Map();
      const trades = [];
      let orphanedPositions = 0;

      for (const { account, fills, openPositions } of perAccount) {
        const accountIdentifier = `tradelocker:${environment}:${account.id}`;
        const seeds = new Map();
        for (const position of existingContext.existingOpenPositions || []) {
          if (position.accountIdentifier !== accountIdentifier) continue;
          const positionId = (position.executions || []).find(execution => execution?.tradelocker_position_id)?.tradelocker_position_id;
          if (positionId) seeds.set(String(positionId), position);
        }

        const useIsOpen = fills.some(fill => fill.isOpen);
        const byPosition = new Map();
        for (const fill of fills) {
          if (!byPosition.has(fill.positionId)) byPosition.set(fill.positionId, []);
          byPosition.get(fill.positionId).push(fill);
        }

        for (const [positionId, positionFills] of byPosition) {
          positionFills.sort((a, b) => (a.timeMs - b.timeMs) || a.orderId.localeCompare(b.orderId));
          const first = positionFills[0];
          const details = await this.getInstrument(state, account, first.instrumentId, first.routeId, instrumentCache);
          if (!details) {
            warnings.push(`Instrument ${first.instrumentId} could not be looked up; position ${positionId} was skipped.`);
            continue;
          }
          const instrumentType = INSTRUMENT_TYPES[details.type];
          const lotSize = Number(details.lotSize);
          const quoteCurrency = String(details.quotingCurrency || '').toUpperCase();
          if (!instrumentType || !(lotSize > 0) || !/^[A-Z]{3}$/.test(quoteCurrency)) {
            warnings.push(`${details.name} (${details.type || 'unknown type'}) is not supported for sync; position ${positionId} was skipped.`);
            continue;
          }
          const seed = seeds.get(positionId) || null;
          const currentLots = openPositions ? (openPositions.get(positionId) || 0) : null;
          if (!seed && this.isIncompletePosition(positionFills, currentLots, { useIsOpen })) {
            orphanedPositions++;
            continue;
          }
          const openedAt = seed?.entryTime || new Date(first.timeMs).toISOString();
          let quoteUsd;
          try {
            quoteUsd = await this.quoteToUsd(quoteCurrency, dateInTimezone(openedAt, 'UTC'), rateCache);
          } catch (error) {
            warnings.push(`${details.name}: ${error.message}; position ${positionId} was skipped.`);
            continue;
          }
          const instrument = { symbol: normalizeSymbol(details.name, details.type), instrumentType, lotSize, quoteCurrency };
          const built = this.buildPositionTrades({
            fills: positionFills, seed, instrument, account, accountIdentifier, quoteUsd, connection, timezone, environment
          });
          for (const trade of built.trades) {
            const latestMs = Math.max(...trade.executionData.map(execution => Date.parse(execution.datetime)));
            if (!trade.isUpdate && Number.isFinite(latestMs) && latestMs < requestedStartMs) continue;
            trades.push(trade);
          }
        }
      }

      if (orphanedPositions > 0) {
        warnings.push(`${orphanedPositions} position${orphanedPositions === 1 ? ' was' : 's were'} opened before the synced period (or ${orphanedPositions === 1 ? 'is' : 'are'} missing fills) and skipped. Sync from an earlier start date to include ${orphanedPositions === 1 ? 'it' : 'them'}.`);
      }

      if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
      const result = await ibkrService.importTrades(connection.userId, trades, existingContext, {
        importLimit: options.importLimit ?? null
      });
      const allWarnings = [...(result.warnings || []), ...warnings.slice(0, 50)];
      if (warnings.length > 50) allWarnings.push(`${warnings.length - 50} more TradeLocker warnings were omitted.`);
      return { ...result, warnings: allWarnings, outcome: result.outcome || (allWarnings.length ? 'warning' : undefined) };
    } catch (error) {
      if (error.needsReauth && /rejected the email/.test(error.message)) {
        await BrokerConnection.updateStatus(connection.id, 'expired', error.message);
      }
      throw error;
    } finally {
      if (state?.rotated) {
        await BrokerConnection.updateApiCredentials(connection.id, state.credentials).catch(error => {
          console.warn(`[TRADELOCKER] Could not store the renewed session for connection ${connection.id}: ${error.message}`);
        });
      }
    }
  }
}

module.exports = new TradeLockerService();
module.exports.API_BASES = API_BASES;
module.exports.normalizeSymbol = normalizeSymbol;
