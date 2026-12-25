/**
 * TradeZero broker sync (official Developer API, API-key authentication).
 *
 *   Base URL: https://webapi.tradezero.com (the key selects paper or live)
 *   Auth:     TZ-API-KEY-ID and TZ-API-SECRET-KEY headers on every request
 *   Accounts: GET /v1/api/accounts -> { accounts: [{ account }] }
 *   Fills:    GET /v1/api/accounts/{id}/orders-with-pagination/start-date/{YYYY-MM-DD}
 *               ?numberOfDays=1..365&limit<=100&offset=n
 *             -> { pagination: { totalRecords }, tradingHistory: [fill] }
 *
 * Personal self-hosted use only. See docs/integrations/tradezero.md.
 * One connection tracks one account. Check its identity on every sync.
 *
 * Fills are imported as position cycles (positionCycles.js). `tradeId` is the
 * fill identity; with the account id it becomes execution_id, so re-syncs and
 * overlapping 365-day windows never create duplicates. Direction follows the
 * running position per account and symbol, so short sides ("SellShort",
 * "Short", "BuyToCover", ...) only need to be read as a sell or a buy. A fill
 * the API labels as a cover (or sell-to-close) with nothing to close in the
 * synced history is dropped rather than opening a bogus opposite position.
 *
 * Secrets: only fixed, sanitized errors leave this module. Axios errors carry
 * the request headers, so they are never rethrown or logged.
 */

const axios = require('axios');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const { localToUTC } = require('../../utils/timezone');
const { parseInstrumentData } = require('../../utils/csv/shared');
const { getEnvKey } = require('../../utils/envKeys');
const { addQuantity } = require('../../utils/tradeQuantity');

const API_BASE = 'https://webapi.tradezero.com';
const EASTERN = 'America/New_York';

const PAGE_LIMIT = 100;
const MAX_WINDOW_DAYS = 365;
// Consecutive windows overlap by one day: whether `numberOfDays` counts the
// start day inclusively is unverified, and duplicates are removed by tradeId.
const WINDOW_STEP_DAYS = MAX_WINDOW_DAYS - 1;
// Without a start date: about a year, which fits one request window.
const DEFAULT_LOOKBACK_DAYS = 360;
// TradeZero has no history before this; bounds the window count for a typo.
const MIN_START_DATE = '2015-01-01';
const HISTORY_INTERVAL_MS = 1000;
// Bounds a runaway offset loop (100,000 fills per account window).
const MAX_PAGES_PER_WINDOW = 1000;
const ACCOUNT_ATTEMPTS = 3;
const ACCOUNT_RETRY_DELAYS_MS = [1000, 2000];
const MAX_RATE_LIMIT_RETRIES = 6;
const MAX_RETRY_AFTER_MS = 60000;
const DAY_MS = 24 * 60 * 60 * 1000;

const STOCK_TYPES = new Set(['stock', 'equity', 'etf']);
const OCC_SYMBOL = /^([A-Z][A-Z0-9.]{0,5}) *(\d{6})([CP])(\d{8})$/;

const AUTH_MESSAGE = 'TradeZero rejected the API key. Check the API Key ID and API Secret Key.';
const NO_ACCOUNTS_MESSAGE = 'TradeZero returned no accounts. Please try again in a moment.';
const UNREACHABLE_MESSAGE = 'TradeZero could not be reached. Please try syncing again.';

function safeError(message, { transient = false, auth = false, status } = {}) {
  const error = new Error(message);
  if (transient) error.transient = true;
  if (auth) error.needsReauth = true;
  if (status) error.status = status;
  return error;
}

function mask(accountId) {
  const text = String(accountId);
  return text.length > 4 ? `****${text.slice(-4)}` : '****';
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function dayNumber(date) {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function easternToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: EASTERN, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  return dateOnly(parts) || now.toISOString().slice(0, 10);
}

/**
 * Consecutive request windows from `startDate` through today (US/Eastern),
 * each at most 365 days. Windows are anchored at the start and the last one
 * runs two days past today, so the most recent days are never cut off.
 */
function buildWindows(startDate, today = easternToday()) {
  if (!Number.isFinite(dayNumber(startDate)) || !Number.isFinite(dayNumber(today))) {
    throw safeError('Choose a valid TradeZero sync start date.');
  }
  let cursor = startDate < MIN_START_DATE ? MIN_START_DATE : startDate;
  if (cursor > today) return [];
  const windows = [];
  for (;;) {
    const span = dayNumber(today) - dayNumber(cursor) + 2;
    if (span <= MAX_WINDOW_DAYS) {
      windows.push({ startDate: cursor, days: Math.max(1, span) });
      return windows;
    }
    windows.push({ startDate: cursor, days: MAX_WINDOW_DAYS });
    cursor = addDays(cursor, WINDOW_STEP_DAYS);
  }
}

/**
 * Map TradeZero's side label to a buy or a sell. Position direction is derived
 * from the running position, so a short sale is just a sell and a cover a buy.
 * `closes` marks labels that can only reduce an existing position.
 */
function parseSide(raw) {
  const side = String(raw || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!side) return null;
  if (['cover', 'buytocover', 'buytoclose', 'btc'].includes(side)) return { action: 'buy', closes: 'short' };
  if (['sell', 'short', 'sellshort', 'sellshortexempt', 's', 'ss', 'selltoopen', 'selltoclose', 'sellclose'].includes(side)) {
    return { action: 'sell', closes: /(close|toclose)$/.test(side) ? 'long' : null };
  }
  if (['buy', 'long', 'buytoopen', 'b'].includes(side)) {
    return { action: 'buy', closes: null };
  }
  return null;
}

/**
 * Fill time as an ISO instant. `tradeDate` is either a full UTC instant or a
 * date-only midnight timestamp, in which case `execTime` is the US/Eastern
 * wall-clock time of the fill (DST-aware through localToUTC).
 */
function fillInstant(row) {
  const tradeDate = String(row.tradeDate || '').trim();
  const execTime = String(row.execTime || '').trim();
  const midnight = tradeDate.match(/^(\d{4}-\d{2}-\d{2})(?:[T ]00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)?)?$/);
  if (midnight) {
    const time = execTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!time) return null;
    const hour = Number(time[1]);
    const minute = Number(time[2]);
    const second = Number(time[3] || 0);
    if (hour > 23 || minute > 59 || second > 59) return null;
    const pad = value => String(value).padStart(2, '0');
    const utc = localToUTC(`${midnight[1]}T${pad(hour)}:${pad(minute)}:${pad(second)}`, EASTERN);
    const ms = Date.parse(utc);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(tradeDate)) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(tradeDate);
  const ms = Date.parse(hasZone ? tradeDate : `${tradeDate.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function amount(value) {
  const number = Math.abs(Number(value));
  return Number.isFinite(number) ? number : 0;
}

class TradeZeroService extends OAuthBrokerBase {
  constructor() {
    super({ brokerType: 'tradezero', displayName: 'TradeZero', logPrefix: 'TRADEZERO' });
    // WeakMaps keyed by per-sync arrays carry sync state to the base class
    // hooks without storing it on this shared, per-process instance.
    this.runsByExecutions = new WeakMap();
    this.runsByFills = new WeakMap();
    // The singleton shares the history limit across windows and concurrent syncs.
    this.historyQueue = Promise.resolve();
    this.lastHistoryEnd = 0;
    this.descriptor = {
      brokerType: 'tradezero',
      displayName: 'TradeZero',
      category: 'stocks',
      abbrev: 'TZ',
      docsUrl: 'https://developer.tradezero.com/docs/documentation/api-keys',
      environments: [{ value: 'live', label: 'Live' }],
      defaultAutoSync: false,
      credentialFields: [
        { key: 'keyId', label: 'API Key ID (Public Key)', type: 'password', required: true },
        { key: 'secretKey', label: 'API Secret Key', type: 'password', required: true },
        {
          key: 'accountId',
          label: 'Account ID (optional)',
          type: 'text',
          required: false,
          help: 'Required if the key can access multiple accounts.'
        }
      ],
      setupSteps: [
        'For your own account on a private server. Keys have full trading permissions. TradeTally only reads accounts and trade history.',
        'Paper accounts have no order history. Enable API Trading for your Live account in the TradeZero Portal and sign the agreements. Open API Keys → API Key Management.',
        'Use your existing Public Key and Secret if available. Regenerating the secret immediately breaks other apps using it.',
        'Choose a start date that includes opening fills. After connecting, select Sync Now and review Sync History.'
      ]
    };
  }

  isEnabled() {
    return process.env.ENABLE_TRADEZERO_PERSONAL_SYNC === 'true'
      && process.env.BILLING_ENABLED !== 'true'
      && process.env.FEATURES_BILLING_ENABLED !== 'true'
      && (getEnvKey('BROKER_ENCRYPTION_KEY') || '').length >= 32;
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** Strip the credential values from any text that could reach a log or a response. */
  scrub(text, credentials = {}) {
    let result = String(text);
    for (const value of [credentials.secretKey, credentials.keyId]) {
      if (typeof value === 'string' && value.length >= 4) result = result.split(value).join('[redacted]');
    }
    return result;
  }

  /**
   * GET one endpoint. 401/403/404 mean the key was rejected (the API answers
   * 404 for a bad key on the order history endpoint too), 429 is retried with
   * exponential backoff, anything else becomes a sanitized transient error.
   */
  async get(credentials, path, params, attempt = 0) {
    let response;
    try {
      response = await axios.get(`${API_BASE}${path}`, {
        headers: {
          Accept: 'application/json',
          'TZ-API-KEY-ID': credentials.keyId,
          'TZ-API-SECRET-KEY': credentials.secretKey
        },
        params,
        timeout: 30000,
        maxRedirects: 0
      });
    } catch (error) {
      const status = error.response?.status;
      if (status === 401 || status === 403 || status === 404) {
        throw safeError(AUTH_MESSAGE, { auth: true, status });
      }
      if (status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(error.response?.headers?.['retry-after']);
        const backoff = 2000 * (2 ** attempt);
        await this.sleep(Math.min(MAX_RETRY_AFTER_MS, Number.isFinite(retryAfter) ? Math.max(backoff, retryAfter * 1000) : backoff));
        return this.get(credentials, path, params, attempt + 1);
      }
      const transient = !status || status === 408 || status === 429 || status >= 500;
      throw safeError(
        transient ? UNREACHABLE_MESSAGE : `TradeZero rejected the request (HTTP ${status}).`,
        { transient, status }
      );
    }
    const data = response?.data;
    if (!data || typeof data !== 'object') {
      throw safeError('TradeZero returned an unexpected response.', { transient: true });
    }
    return data;
  }

  /**
   * Select a single account for this key. The endpoint sometimes answers 200 with an empty
   * list, so an empty answer is retried (1 s, then 2 s) before giving up.
   */
  async selectAccount(credentials, environment) {
    for (let attempt = 0; attempt < ACCOUNT_ATTEMPTS; attempt++) {
      const data = await this.get(credentials, '/v1/api/accounts');
      const accounts = Array.isArray(data.accounts)
        ? data.accounts.filter(row => typeof row?.account === 'string' && row.account.trim())
        : [];
      if (accounts.length) {
        const wanted = credentials.accountId?.trim().toUpperCase();
        if (!wanted && accounts.length !== 1) {
          throw safeError('Enter an Account ID to select one TradeZero account.');
        }
        const selected = wanted
          ? accounts.find(row => row.account.trim().toUpperCase() === wanted)
          : accounts[0];
        if (!selected) {
          throw safeError('The selected TradeZero account is unavailable to this key. Check the Account ID.');
        }
        if (!selected.accountType) {
          throw safeError('TradeZero did not report the account type. Retry the connection.', { transient: true });
        }
        if (environment !== 'live' || String(selected.accountType).trim().toLowerCase() === 'paper') {
          throw safeError('TradeZero Paper accounts have no order history. Connect a Live account.');
        }
        const accountId = selected.account.trim();
        // Trade.create truncates account_identifier to 50 characters. A
        // truncated ID would no longer identify the same position on replay.
        if (accountId.length > 50) {
          throw safeError('This TradeZero account ID exceeds the journal limit of 50 characters.');
        }
        return accountId;
      }
      if (attempt < ACCOUNT_ATTEMPTS - 1) await this.sleep(ACCOUNT_RETRY_DELAYS_MS[attempt]);
    }
    throw safeError(NO_ACCOUNTS_MESSAGE, { transient: true });
  }

  async validateCredentials(credentials = {}, environment = 'live') {
    if (!credentials.keyId || !credentials.secretKey) {
      return { valid: false, message: 'TradeZero API Key ID and API Secret Key are required.' };
    }
    try {
      const accountId = await this.selectAccount(credentials, environment);
      return {
        valid: true,
        message: `Connected to TradeZero account ${mask(accountId)}`,
        accountId,
        accountLabel: mask(accountId),
        metadata: { selectedAccountId: mask(accountId) }
      };
    } catch (error) {
      return { valid: false, message: this.scrub(error.message, credentials) };
    }
  }

  // TradeZero allows one history request per second with no burst. Keep
  // retries inside the queue and release the next caller even after failure.
  historyPage(credentials, path, params) {
    const page = this.historyQueue.then(async () => {
      const elapsed = Math.max(0, Date.now() - this.lastHistoryEnd);
      if (elapsed < HISTORY_INTERVAL_MS) await this.sleep(HISTORY_INTERVAL_MS - elapsed);
      try {
        return await this.get(credentials, path, params);
      } finally {
        this.lastHistoryEnd = Date.now();
      }
    });
    this.historyQueue = page.then(() => {}, () => {});
    return page;
  }

  async fetchWindow(credentials, accountId, window) {
    const path = `/v1/api/accounts/${encodeURIComponent(accountId)}/orders-with-pagination/start-date/${window.startDate}`;
    const page = offset => this.historyPage(credentials, path, { numberOfDays: window.days, limit: PAGE_LIMIT, offset });
    const rowsOf = data => {
      if (!Array.isArray(data.tradingHistory) || data.tradingHistory.length > PAGE_LIMIT) {
        throw safeError('TradeZero returned an invalid history page.', { transient: true });
      }
      return data.tradingHistory;
    };

    const first = await page(0);
    const rows = [...rowsOf(first)];
    const reported = first.pagination?.totalRecords;
    const tooMany = () => safeError('TradeZero returned too many fills. Sync again with a more recent start date.');

    if (reported != null) {
      const total = Number(reported);
      if (!Number.isSafeInteger(total) || total < rows.length) {
        throw safeError('TradeZero returned an invalid history count.', { transient: true });
      }
      if (total > MAX_PAGES_PER_WINDOW * PAGE_LIMIT) throw tooMany();
      for (let offset = PAGE_LIMIT; offset < total; offset += PAGE_LIMIT) {
        rows.push(...rowsOf(await page(offset)));
      }
      if (rows.length !== total) {
        throw safeError('TradeZero returned incomplete history. Retry the sync.', { transient: true });
      }
    } else if (rows.length >= PAGE_LIMIT) {
      // No total reported: keep reading until a short page.
      for (let index = 1, batch = rows; batch.length >= PAGE_LIMIT; index++) {
        batch = rowsOf(await page(index * PAGE_LIMIT));
        if (index >= MAX_PAGES_PER_WINDOW && batch.length) throw tooMany();
        rows.push(...batch);
      }
    }
    return rows;
  }

  /**
   * Raw fills for the selected account from `startDate` to now, reduced to
   * importable executions. Returns { executions, warnings }; both are also
   * tracked in `run` so the sync can report skipped rows.
   */
  async fetchExecutions(credentials, { startDate } = {}, run = { skipped: 0, warnings: [] }) {
    const accountId = await this.selectAccount(credentials, run.environment || 'live');
    if (startDate && !dateOnly(startDate)) throw safeError('Choose a valid TradeZero sync start date.');
    const start = dateOnly(startDate) || addDays(easternToday(), -DEFAULT_LOOKBACK_DAYS);
    const windows = buildWindows(start);
    const seen = new Set();
    const executions = [];
    const skipped = { nonStock: 0, invalid: 0, sideCount: 0 };

    for (const window of windows) {
      const rows = await this.fetchWindow(credentials, accountId, window);
      for (const row of rows) {
        if (!row || typeof row !== 'object' || row.canceled === true || row.canceled === 'true') continue;
        // Two real fills can have the same timestamp, price and quantity.
        // Never invent an ID that silently collapses one into the other.
        const tradeId = String(row.tradeId ?? '').trim();
        if (!tradeId || (typeof row.tradeId === 'number' && !Number.isSafeInteger(row.tradeId))) {
          throw safeError('TradeZero returned a fill without a reliable trade ID. Check the statement before retrying.');
        }
        if (row.currency && String(row.currency).trim().toUpperCase() !== 'USD') {
          throw safeError('TradeZero sync currently supports USD fills only. Check the account currency.');
        }
        const key = `${accountId}:${tradeId}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const symbol = String(row.symbol || '').trim().toUpperCase();
        const securityType = String(row.securityType || 'Stock').trim().toLowerCase();
        let instrumentType = 'stock';
        if (!STOCK_TYPES.has(securityType)) {
          // Options only when the symbol itself spells out the contract.
          const occ = securityType.includes('option') && OCC_SYMBOL.test(symbol)
            && parseInstrumentData(symbol).instrumentType === 'option';
          if (!occ) { skipped.nonStock++; continue; }
          instrumentType = 'option';
        }
        const side = parseSide(row.side);
        if (!side) { skipped.sideCount++; continue; }
        const quantity = Math.abs(Number(row.qty));
        const price = Number(row.price);
        const time = fillInstant(row);
        if (!symbol || !(quantity > 0) || !Number.isFinite(quantity) || !(price > 0) || !Number.isFinite(price) || !time) { skipped.invalid++; continue; }

        executions.push({
          // Stored positions survive disconnects. Matching by the display
          // suffix can join fills from unrelated accounts on a later sync.
          accountIdentifier: accountId,
          tradeId,
          key,
          symbol: instrumentType === 'option' ? symbol.replace(/ +/g, ' ') : symbol,
          instrumentType,
          action: side.action,
          closes: side.closes,
          quantity,
          price,
          time,
          commission: amount(row.commission),
          fees: amount(row.totalFees)
        });
      }
    }

    // Same-second fills keep trade-id order (ids rise with each fill).
    const idOf = execution => (/^\d+$/.test(execution.tradeId) ? BigInt(execution.tradeId) : null);
    executions.sort((a, b) => {
      const byTime = Date.parse(a.time) - Date.parse(b.time);
      if (byTime) return byTime;
      const first = idOf(a);
      const second = idOf(b);
      return first === null || second === null ? 0 : Number(first - second);
    });

    run.skipped += skipped.nonStock + skipped.sideCount + skipped.invalid;
    if (skipped.nonStock) {
      run.warnings.push(`${skipped.nonStock} TradeZero fill(s) were skipped because their security type is not a stock or an option with a standard contract symbol.`);
    }
    if (skipped.sideCount) {
      run.warnings.push(`${skipped.sideCount} TradeZero fill(s) were skipped because of an unrecognised side.`);
    }
    if (skipped.invalid) {
      run.warnings.push(`${skipped.invalid} TradeZero fill(s) were skipped because the symbol, quantity, price or time was missing or invalid.`);
    }

    this.runsByExecutions.set(executions, run);
    return { executions, warnings: run.warnings };
  }

  mapExecutionToFill(execution) {
    return {
      symbol: execution.symbol,
      action: execution.action,
      quantity: execution.quantity,
      price: execution.price,
      time: execution.time,
      commission: execution.commission,
      fees: execution.fees,
      instrumentType: execution.instrumentType,
      accountIdentifier: execution.accountIdentifier,
      orderId: execution.tradeId,
      executionId: execution.key,
      closes: execution.closes
    };
  }

  toCycleFills(rawExecutions = []) {
    const fills = super.toCycleFills(rawExecutions);
    const run = this.runsByExecutions.get(rawExecutions);
    if (run) this.runsByFills.set(fills, run);
    return fills;
  }

  /**
   * Stored fills seed the position walk first; then labelled covers (and
   * sells-to-close) that have no matching position are dropped, since they
   * belong to a position opened before the synced history.
   */
  async seedStoredFills(connection, fetched, startDate) {
    const seeded = await super.seedStoredFills(connection, fetched, startDate);
    const position = new Map();
    const dropped = new Set();
    const ordered = [...seeded.fills].sort((a, b) =>
      (Date.parse(a.time) - Date.parse(b.time)) || ((a.sequence ?? 0) - (b.sequence ?? 0)));
    for (const fill of ordered) {
      const current = position.get(fill.marketKey) || 0;
      const signed = fill.action === 'buy' ? fill.quantity : -fill.quantity;
      const matchesPosition = fill.closes === 'short' ? current < 0 : fill.closes === 'long' ? current > 0 : true;
      if (!matchesPosition || (fill.closes && fill.quantity > Math.abs(current))) { dropped.add(fill); continue; }
      position.set(fill.marketKey, addQuantity(current, signed));
    }
    if (dropped.size === 0) return seeded;
    const run = this.runsByFills.get(fetched);
    if (run) {
      run.warnings.push(`${dropped.size} TradeZero cover or sell-to-close fill(s) had no matching position of sufficient size in the synced history and were skipped.`);
      run.skipped += dropped.size;
    }
    return { ...seeded, fills: seeded.fills.filter(fill => !dropped.has(fill)) };
  }

  async syncTrades(connection, options = {}) {
    const credentials = connection.apiCredentials || {};
    if (!credentials.keyId || !credentials.secretKey) {
      throw new Error('TradeZero credentials are missing. Reconnect the broker account.');
    }
    const run = { skipped: 0, warnings: [], environment: connection.brokerEnvironment };
    try {
      const result = await this.syncFillHistory(connection, options,
        window => this.fetchExecutions({
          ...credentials, accountId: connection.externalAccountId || credentials.accountId
        }, window, run));
      result.skipped = (result.skipped || 0) + run.skipped;
      return result;
    } catch (error) {
      // A rejected key cannot recover on retry: show the reconnect prompt.
      if (error.needsReauth) await BrokerConnection.updateStatus(connection.id, 'expired', error.message);
      throw error.message ? Object.assign(error, { message: this.scrub(error.message, credentials) }) : error;
    }
  }
}

module.exports = new TradeZeroService();
module.exports.API_BASE = API_BASE;
module.exports.buildWindows = buildWindows;
module.exports.parseSide = parseSide;
module.exports.fillInstant = fillInstant;
