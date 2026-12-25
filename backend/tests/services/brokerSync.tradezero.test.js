jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateApiCredentials: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({ rebuildUserGroupsSafe: jest.fn() }));
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn().mockResolvedValue() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({
  ...jest.requireActual('../../src/utils/timezone'),
  getUserTimezone: jest.fn().mockResolvedValue('UTC')
}));

const axios = require('axios');
const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');
const BrokerConnection = require('../../src/models/BrokerConnection');
const credentialBrokers = require('../../src/services/brokerSync/credentialBrokers');
const tradezero = require('../../src/services/brokerSync/tradezeroService');

const { buildWindows, parseSide, fillInstant, API_BASE } = tradezero;

const KEY_ID = 'KEYID-abc123';
const SECRET = 'SECRET-xyz789';
const ACCOUNT = 'TZP12345';
const credentials = (overrides = {}) => ({ keyId: KEY_ID, secretKey: SECRET, ...overrides });
const connection = (overrides = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  brokerType: 'tradezero',
  brokerEnvironment: 'live',
  apiCredentials: credentials(),
  ...overrides
});

let nextTradeId = 1;
function row(overrides = {}) {
  return {
    symbol: 'AAPL',
    securityType: 'Stock',
    side: 'Buy',
    qty: 100,
    price: 10,
    commission: 0,
    totalFees: 0,
    tradeDate: '2026-12-14T15:00:00Z',
    canceled: false,
    tradeId: nextTradeId++,
    currency: 'USD',
    ...overrides
  };
}

function httpError(status, extra = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, headers: {} },
    config: { headers: { 'TZ-API-KEY-ID': KEY_ID, 'TZ-API-SECRET-KEY': SECRET } },
    ...extra
  });
}

/**
 * Fake TradeZero API. `accounts` is a list of ids or an array of per-call
 * responses; `rows` maps account id to its fills (served in pages).
 */
function mockApi({ accounts = [ACCOUNT], accountResponses = null, rows = {}, ordersError = null } = {}) {
  const calls = [];
  let accountCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  axios.get.mockImplementation(async (url, config = {}) => {
    const path = url.replace(API_BASE, '');
    calls.push({ path, params: config.params, headers: config.headers });
    if (path === '/v1/api/accounts') {
      const response = accountResponses ? accountResponses[Math.min(accountCalls, accountResponses.length - 1)] : accounts;
      accountCalls++;
      if (response instanceof Error) throw response;
      return { data: { accounts: response.map(id => ({ account: id, accountType: 'Margin', currency: 'USD' })) } };
    }
    const match = path.match(/^\/v1\/api\/accounts\/([^/]+)\/orders-with-pagination\/start-date\/(\d{4}-\d{2}-\d{2})$/);
    if (!match) throw new Error(`Unexpected TradeZero request ${url}`);
    if (ordersError) throw ordersError;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise(resolve => setImmediate(resolve));
      const all = typeof rows === 'function' ? rows(match[1], match[2], config.params) : (rows[decodeURIComponent(match[1])] || []);
      const { offset, limit } = config.params;
      return {
        data: {
          pagination: { currentLimit: limit, currentOffset: offset, totalRecords: all.length },
          tradingHistory: all.slice(offset, offset + limit)
        }
      };
    } finally {
      inFlight--;
    }
  });
  return { calls, orderCalls: () => calls.filter(call => call.path.includes('orders-with-pagination')), maxInFlight: () => maxInFlight };
}

/** Make the import see a previously created trade as already stored. */
function storedTradesFrom(created) {
  db.query.mockImplementation(async sql => {
    if (String(sql).includes('sync_fingerprint')) {
      return {
        rows: created.map((trade, index) => ({
          id: `stored-${index}`,
          broker_trade_id: trade.broker_trade_id,
          fingerprint: trade.executionData[0].sync_fingerprint,
          fill_ids: trade.executionData[0].sync_fill_ids,
          fill_legs: trade.executionData[0].sync_fill_legs
        }))
      };
    }
    return { rows: [] };
  });
}

const createdTrades = () => Trade.create.mock.calls.map(call => call[1]);

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: new Date('2026-12-23T15:00:00Z'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  nextTradeId = 1;
  db.query.mockResolvedValue({ rows: [] });
  jest.spyOn(tradezero, 'sleep').mockResolvedValue();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('tradezero registration', () => {
  test('requires explicit personal use and a configured encryption key', () => {
    const env = { ...process.env };
    delete env.ENABLE_TRADEZERO_PERSONAL_SYNC;
    delete env.FEATURES_BILLING_ENABLED;
    env.BILLING_ENABLED = 'false';
    jest.replaceProperty(process, 'env', env);
    expect(credentialBrokers.getProvider('tradezero')).toBeNull();
    env.ENABLE_TRADEZERO_PERSONAL_SYNC = 'true';
    env.BROKER_ENCRYPTION_KEY = 'too-short';
    expect(credentialBrokers.getProvider('tradezero')).toBeNull();
    env.BROKER_ENCRYPTION_KEY = 'x'.repeat(32);
    env.BILLING_ENABLED = 'true';
    expect(credentialBrokers.getProvider('tradezero')).toBeNull();
    env.BILLING_ENABLED = 'false';
    expect(credentialBrokers.isCredentialBroker('tradezero')).toBe(true);
    expect(credentialBrokers.getProvider('tradezero')).toBe(tradezero);
    const descriptor = credentialBrokers.listEnabledDescriptors().find(item => item.brokerType === 'tradezero');
    expect(descriptor).toMatchObject({
      displayName: 'TradeZero',
      category: 'stocks',
      abbrev: 'TZ',
      docsUrl: 'https://developer.tradezero.com/docs/documentation/api-keys',
      defaultAutoSync: false
    });
    expect(descriptor.environments.map(e => e.value)).toEqual(['live']);
    expect(descriptor.credentialFields.map(field => [field.key, field.type, field.required])).toEqual([
      ['keyId', 'password', true],
      ['secretKey', 'password', true],
      ['accountId', 'text', false]
    ]);
  });

  test('sanitizeCredentials keeps declared fields and reports missing ones', () => {
    const { credentials: kept, missing } = credentialBrokers.sanitizeCredentials(tradezero.descriptor, {
      keyId: ' id ', secretKey: '', extra: 'x'
    });
    expect(kept).toEqual({ keyId: 'id' });
    expect(missing).toEqual(['API Secret Key']);
  });

  test('migration 964 extends the broker_type constraint with tradezero', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '../../migrations');
    const original = fs.readFileSync(path.join(dir, '923_add_credential_broker_connections.sql'), 'utf8');
    const migration = fs.readFileSync(path.join(dir, '964_add_tradezero_broker_type.sql'), 'utf8');
    const listOf = sql => [...sql.match(/CHECK \(broker_type IN \(([\s\S]*?)\)\)/)[1].matchAll(/'([a-z0-9]+)'/g)].map(match => match[1]);
    expect(listOf(migration)).toEqual([...listOf(original), 'tradezero']);
    expect(migration).toMatch(/DROP CONSTRAINT IF EXISTS broker_connections_broker_type_check/);
  });
});

describe('tradezero accounts and credentials', () => {
  test('sends both API key headers and returns a stable identity', async () => {
    const api = mockApi();
    const result = await tradezero.validateCredentials(credentials(), 'live');

    expect(result).toMatchObject({ valid: true, accountId: ACCOUNT, accountLabel: '****2345' });
    expect(result.metadata).toEqual({ selectedAccountId: '****2345' });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].headers).toMatchObject({ 'TZ-API-KEY-ID': KEY_ID, 'TZ-API-SECRET-KEY': SECRET });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(KEY_ID);
  });

  test('requires an explicit selection when the key sees multiple accounts', async () => {
    mockApi({ accounts: ['TZP1', 'TZP2'] });
    expect(await tradezero.validateCredentials(credentials())).toMatchObject({
      valid: false, message: expect.stringMatching(/Enter an Account ID/)
    });
  });

  test('rejects account IDs that would be truncated in stored trades', async () => {
    mockApi({ accounts: ['A'.repeat(51)] });
    expect(await tradezero.validateCredentials(credentials())).toMatchObject({
      valid: false, message: expect.stringMatching(/50 characters/)
    });
  });

  test('checks the environment against accountType, never the ID prefix', async () => {
    axios.get.mockResolvedValue({ data: { accounts: [{ account: 'SIM12345', accountType: 'Paper' }] } });
    expect((await tradezero.validateCredentials(credentials(), 'live')).valid).toBe(false);
    expect(await tradezero.validateCredentials(credentials(), 'paper')).toMatchObject({
      valid: false, message: expect.stringMatching(/Paper accounts have no order history/)
    });
    await expect(tradezero.fetchExecutions(credentials())).rejects.toThrow(/Connect a Live account/);
    expect(axios.get.mock.calls.every(([url]) => url.endsWith('/accounts'))).toBe(true);
    axios.get.mockResolvedValue({ data: { accounts: [{ account: 'SIM12345' }] } });
    expect((await tradezero.validateCredentials(credentials(), 'paper')).valid).toBe(false);
  });

  test('a named account must exist and becomes the identity', async () => {
    mockApi({ accounts: ['TZP1', 'TZP2'] });
    const ok = await tradezero.validateCredentials(credentials({ accountId: 'tzp2' }), 'live');
    expect(ok).toMatchObject({ valid: true, accountId: 'TZP2', accountLabel: '****' });
    const missing = await tradezero.validateCredentials(credentials({ accountId: 'NOPE' }), 'live');
    expect(missing.valid).toBe(false);
    expect(missing.message).toMatch(/Check the Account ID/);
  });

  test('retries an empty account list with 1 s then 2 s backoff', async () => {
    const api = mockApi({ accountResponses: [[], [], [ACCOUNT]] });
    const result = await tradezero.validateCredentials(credentials(), 'live');
    expect(result.valid).toBe(true);
    expect(api.calls).toHaveLength(3);
    expect(tradezero.sleep.mock.calls.map(call => call[0])).toEqual([1000, 2000]);
  });

  test('reports no accounts after three empty answers', async () => {
    const api = mockApi({ accountResponses: [[]] });
    const result = await tradezero.validateCredentials(credentials(), 'live');
    expect(result).toEqual({ valid: false, message: 'TradeZero returned no accounts. Please try again in a moment.' });
    expect(api.calls).toHaveLength(3);
  });

  test.each([401, 403, 404])('HTTP %i means the credentials are invalid', async status => {
    mockApi({ accountResponses: [httpError(status)] });
    const result = await tradezero.validateCredentials(credentials(), 'live');
    expect(result.valid).toBe(false);
    expect(result.message).toMatch(/rejected the API key/);
    expect(result.message).not.toContain(SECRET);
    expect(result.message).not.toContain(KEY_ID);
  });

  test('missing credentials are rejected without a request', async () => {
    mockApi();
    const result = await tradezero.validateCredentials({ keyId: KEY_ID }, 'live');
    expect(result.valid).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('network failures give a retryable message with no request details', async () => {
    mockApi({ accountResponses: [Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), { config: { headers: { 'TZ-API-SECRET-KEY': SECRET } } })] });
    const result = await tradezero.validateCredentials(credentials(), 'live');
    expect(result.valid).toBe(false);
    expect(result.message).toBe('TradeZero could not be reached. Please try syncing again.');
  });

  test('429 is retried with exponential backoff, capped at 60 seconds and six retries', async () => {
    let attempts = 0;
    axios.get.mockImplementation(async () => {
      attempts++;
      if (attempts <= 2) throw httpError(429);
      return { data: { accounts: [{ account: ACCOUNT, accountType: 'Cash' }] } };
    });
    expect((await tradezero.validateCredentials(credentials(), 'live')).valid).toBe(true);
    expect(tradezero.sleep.mock.calls.map(call => call[0])).toEqual([2000, 4000]);

    tradezero.sleep.mockClear();
    axios.get.mockReset();
    axios.get.mockImplementation(async () => { throw httpError(429); });
    const result = await tradezero.validateCredentials(credentials(), 'live');
    expect(result.valid).toBe(false);
    expect(axios.get).toHaveBeenCalledTimes(7);
    expect(tradezero.sleep.mock.calls.map(call => call[0])).toEqual([2000, 4000, 8000, 16000, 32000, 60000]);
  });
});

describe('tradezero request windows', () => {
  test('a short range is one window that runs past today', () => {
    expect(buildWindows('2026-12-01', '2026-12-23')).toEqual([{ startDate: '2026-12-01', days: 24 }]);
    expect(buildWindows('2026-12-23', '2026-12-23')).toEqual([{ startDate: '2026-12-23', days: 2 }]);
    expect(buildWindows('2027-01-01', '2026-12-23')).toEqual([]);
  });

  test('long ranges walk overlapping 365-day windows that always reach today', () => {
    const today = '2026-12-23';
    const windows = buildWindows('2020-03-15', today);
    const end = window => Date.parse(`${window.startDate}T00:00:00Z`) / 86400000 + window.days - 1;
    expect(windows[0].startDate).toBe('2020-03-15');
    windows.forEach(window => expect(window.days).toBeLessThanOrEqual(365));
    windows.slice(1).forEach((window, index) => {
      const previous = windows[index];
      expect(Date.parse(`${window.startDate}T00:00:00Z`) / 86400000).toBeLessThanOrEqual(end(previous));
      expect(Date.parse(`${window.startDate}T00:00:00Z`)).toBeGreaterThan(Date.parse(`${previous.startDate}T00:00:00Z`));
    });
    expect(end(windows[windows.length - 1])).toBeGreaterThanOrEqual(Date.parse(`${today}T00:00:00Z`) / 86400000 + 1);
  });

  test('a start before TradeZero existed is clamped', () => {
    expect(buildWindows('1999-01-01', '2015-06-01')[0].startDate).toBe('2015-01-01');
  });

  test('fetchExecutions requests every window for every account and de-duplicates the overlap', async () => {
    jest.useFakeTimers({
      now: new Date('2026-12-23T15:00:00Z'),
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance']
    });
    const shared = row({ tradeDate: '2025-12-29T15:00:00Z' });
    // The same fill is returned by two consecutive windows.
    const api = mockApi({ rows: (_account, start) => (start === '2025-01-01' || start === '2025-12-31' ? [shared] : []) });
    const { executions } = await tradezero.fetchExecutions(credentials(), { startDate: '2025-01-01' });
    const starts = api.orderCalls().map(call => call.path.split('/').pop());
    expect(starts).toEqual(['2025-01-01', '2025-12-31']);
    expect(api.orderCalls()[0].params).toEqual({ numberOfDays: 365, limit: 100, offset: 0 });
    expect(api.orderCalls()[1].params.numberOfDays).toBeLessThanOrEqual(365);
    expect(executions).toHaveLength(1);
  });

  test('without a start date the lookback is one window ending after today', async () => {
    jest.useFakeTimers({
      now: new Date('2026-12-23T15:00:00Z'),
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance']
    });
    const api = mockApi();
    await tradezero.fetchExecutions(credentials(), {});
    expect(api.orderCalls()).toHaveLength(1);
    expect(api.orderCalls()[0].params.numberOfDays).toBe(362);
  });
});

describe('tradezero pagination', () => {
  test.each([
    [{}, /invalid history page/],
    [{ tradingHistory: [], pagination: { totalRecords: 1e12 } }, /too many fills/],
    [{ tradingHistory: [row()], pagination: { totalRecords: 2 } }, /incomplete history/],
    [{ tradingHistory: [row()], pagination: { totalRecords: -1 } }, /invalid history count/]
  ])('rejects invalid history before saving partial trades %#', async (data, error) => {
    axios.get.mockResolvedValueOnce({ data: { accounts: [{ account: ACCOUNT, accountType: 'Cash' }] } })
      .mockResolvedValueOnce({ data });
    await expect(tradezero.syncTrades(connection(), { startDate: '2026-12-01' })).rejects.toThrow(error);
    expect(axios.get).toHaveBeenCalledTimes(2);
    expect(Trade.create).not.toHaveBeenCalled();
  });

  test('paces 25 pages and the next date window at one request per second without bursts', async () => {
    tradezero.sleep.mockImplementation(async ms => jest.setSystemTime(Date.now() + ms));
    const all = Array.from({ length: 2500 }, (_, index) => row({ tradeId: 5000 + index }));
    let last = -Infinity;
    const api = mockApi({ rows: (_, start) => {
      if (Date.now() - last < 1000) throw httpError(429);
      last = Date.now();
      return start === '2025-12-01' ? all : [all[0]];
    } });
    const { executions } = await tradezero.fetchExecutions(credentials(), { startDate: '2025-12-01' });

    expect(api.orderCalls().map(call => call.params.offset)).toEqual([
      ...Array.from({ length: 25 }, (_, index) => index * 100), 0
    ]);
    expect(api.orderCalls().every(call => call.params.limit === 100)).toBe(true);
    expect(api.maxInFlight()).toBe(1);
    expect(executions).toHaveLength(2500);
    expect(new Set(executions.map(execution => execution.tradeId)).size).toBe(2500);
  });

  test('concurrent windows share the limit and a failed page releases the queue', async () => {
    tradezero.sleep.mockImplementation(async ms => jest.setSystemTime(Date.now() + ms));
    const times = [];
    const api = mockApi({ rows: () => {
      times.push(Date.now());
      if (times.length === 1) throw httpError(500);
      return [];
    } });
    const request = () => tradezero.fetchWindow(credentials(), ACCOUNT, { startDate: '2026-12-01', days: 1 });
    const [first, second] = await Promise.allSettled([request(), request()]);
    expect(first.status).toBe('rejected');
    expect(second).toEqual({ status: 'fulfilled', value: [] });
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
    expect(api.maxInFlight()).toBe(1);
  });

  test('without a reported total it reads until a short page', async () => {
    const all = Array.from({ length: 230 }, (_, index) => row({ tradeId: 9000 + index }));
    axios.get.mockImplementation(async (url, config = {}) => {
      if (url.endsWith('/v1/api/accounts')) return { data: { accounts: [{ account: ACCOUNT, accountType: 'Cash' }] } };
      return { data: { tradingHistory: all.slice(config.params.offset, config.params.offset + config.params.limit) } };
    });
    const { executions } = await tradezero.fetchExecutions(credentials(), { startDate: '2026-12-01' });
    expect(executions).toHaveLength(230);
  });

  test('a 404 from the order history endpoint is an auth failure', async () => {
    mockApi({ ordersError: httpError(404) });
    await expect(tradezero.fetchExecutions(credentials(), { startDate: '2026-12-01' }))
      .rejects.toMatchObject({ needsReauth: true, message: expect.stringMatching(/rejected the API key/) });
  });
});

describe('tradezero fill normalization', () => {
  test.each([
    [{ tradeId: null }, /reliable trade ID/],
    [{ currency: 'CAD' }, /USD fills only/]
  ])('does not write partial history for an unsafe fill %#', async (invalid, message) => {
    mockApi({ rows: { [ACCOUNT]: [row(), row(invalid)] } });
    await expect(tradezero.syncTrades(connection())).rejects.toThrow(message);
    expect(Trade.create).not.toHaveBeenCalled();
  });

  test('keeps multiple partial exits on a single position', async () => {
    mockApi({ rows: { [ACCOUNT]: [row(), row({ side: 'SellToClose', qty: 25 }), row({ side: 'SellToClose', qty: 75 })] } });
    const result = await tradezero.syncTrades(connection());
    expect(result.imported).toBe(1);
    expect(createdTrades()[0].executionData.map(fill => fill.quantity)).toEqual([100, 25, 75]);
  });

  test('skips canceled rows', async () => {
    mockApi({ rows: { [ACCOUNT]: [row(), row({ canceled: true }), row({ canceled: 'true' })] } });
    const { executions } = await tradezero.fetchExecutions(credentials(), { startDate: '2026-12-01' });
    expect(executions).toHaveLength(1);
  });

  test('fees are commission plus totalFees, stored separately on the execution', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, qty: 100, price: 10, commission: 1, totalFees: 0.5, tradeDate: '2026-12-14T15:00:00Z' }),
          row({ tradeId: 2, side: 'Sell', qty: 100, price: 11, commission: 1, totalFees: 0.75, tradeDate: '2026-12-14T16:00:00Z' })
        ]
      }
    });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });

    const [trade] = createdTrades();
    expect(trade.commission + trade.fees).toBeCloseTo(3.25);
    expect(trade.executionData.map(execution => [execution.commission, execution.fees])).toEqual([[1, 0.5], [1, 0.75]]);
  });

  test('converts date-only timestamps with execTime from US/Eastern, including across DST', () => {
    const at = (tradeDate, execTime) => fillInstant({ tradeDate, execTime });
    // Standard time (UTC-5)
    expect(at('2024-03-08T00:00:00', '09:30:00')).toBe('2024-03-08T14:30:00.000Z');
    // Daylight time (UTC-4)
    expect(at('2024-03-11T00:00:00', '09:30:00')).toBe('2024-03-11T13:30:00.000Z');
    // The spring-forward day itself: 01:30 is still EST, 10:00 is EDT
    expect(at('2024-03-10T00:00:00', '01:30:00')).toBe('2024-03-10T06:30:00.000Z');
    expect(at('2024-03-10T00:00:00', '10:00:00')).toBe('2024-03-10T14:00:00.000Z');
    // The fall-back day: 10:00 is EST again
    expect(at('2024-11-03T00:00:00', '10:00:00')).toBe('2024-11-03T15:00:00.000Z');
    expect(at('2024-11-02T00:00:00', '10:00:00')).toBe('2024-11-02T14:00:00.000Z');
    // Evening extended-hours fill and other date-only spellings
    expect(at('2024-06-03T00:00:00Z', '19:59:59')).toBe('2024-06-03T23:59:59.000Z');
    expect(at('2024-06-03', '09:30')).toBe('2024-06-03T13:30:00.000Z');
    expect(at('2024-06-03T00:00:00.000', '9:30:00')).toBe('2024-06-03T13:30:00.000Z');
  });

  test('keeps a full UTC instant as it is and rejects unusable times', () => {
    expect(fillInstant({ tradeDate: '2026-12-14T15:04:05Z', execTime: '09:30:00' })).toBe('2026-12-14T15:04:05.000Z');
    expect(fillInstant({ tradeDate: '2026-12-14T15:04:05.250Z' })).toBe('2026-12-14T15:04:05.250Z');
    expect(fillInstant({ tradeDate: '2026-12-14T15:04:05' })).toBe('2026-12-14T15:04:05.000Z');
    expect(fillInstant({ tradeDate: '2026-12-14T00:00:00' })).toBeNull();
    expect(fillInstant({ tradeDate: '2026-12-14T00:00:00', execTime: '25:00:00' })).toBeNull();
    expect(fillInstant({ tradeDate: 'not a date' })).toBeNull();
    expect(fillInstant({})).toBeNull();
  });

  test('a date-only row with execTime is stored at the Eastern fill time', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, tradeDate: '2024-03-11T00:00:00', execTime: '09:30:00' }),
          row({ tradeId: 2, side: 'Sell', price: 12, tradeDate: '2024-03-11T00:00:00', execTime: '15:45:10' })
        ]
      }
    });
    await tradezero.syncTrades(connection(), { startDate: '2024-03-01' });
    const [trade] = createdTrades();
    expect(trade.entryTime).toBe('2024-03-11T13:30:00.000Z');
    expect(trade.exitTime).toBe('2024-03-11T19:45:10.000Z');
  });

  test.each([
    ['Buy', 'buy', null],
    ['BUY', 'buy', null],
    ['Sell', 'sell', null],
    ['SellShort', 'sell', null],
    ['Sell Short', 'sell', null],
    ['SELL_SHORT', 'sell', null],
    ['Short', 'sell', null],
    ['BuyToCover', 'buy', 'short'],
    ['Buy to Cover', 'buy', 'short'],
    ['BuyToClose', 'buy', 'short'],
    ['Cover', 'buy', 'short'],
    ['SellToClose', 'sell', 'long'],
    ['B', 'buy', null],
    ['S', 'sell', null]
  ])('side %s -> %s', (raw, action, closes) => {
    expect(parseSide(raw)).toEqual({ action, closes });
  });

  test.each([[''], [null], ['Exchange'], ['Dividend']])('side %p is unrecognised', raw => {
    expect(parseSide(raw)).toBeNull();
  });

  test('unknown sides, other securities and unusable rows are skipped and reported', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1 }),
          row({ tradeId: 2, side: 'Journal' }),
          row({ tradeId: 3, securityType: 'Crypto', symbol: 'BTC' }),
          row({ tradeId: 4, securityType: 'Option', symbol: 'AAPL 2412 CALL' }),
          row({ tradeId: 5, price: 0 }),
          row({ tradeId: 6, tradeDate: '2026-12-14T00:00:00' })
        ]
      }
    });
    const run = { skipped: 0, warnings: [] };
    const { executions } = await tradezero.fetchExecutions(credentials(), { startDate: '2026-12-01' }, run);
    expect(executions).toHaveLength(1);
    expect(run.skipped).toBe(5);
    expect(run.warnings.join('\n')).toMatch(/2 TradeZero fill\(s\) were skipped because their security type/);
    expect(run.warnings.join('\n')).toMatch(/unrecognised side/);
    expect(run.warnings.join('\n')).toMatch(/2 TradeZero fill\(s\) were skipped because the symbol, quantity, price or time/);
  });

  test('imports an option only when the symbol is a standard contract symbol', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, securityType: 'Option', symbol: 'AAPL241220C00200000', qty: 2, price: 3.5 }),
          row({ tradeId: 2, securityType: 'Option', symbol: 'AAPL241220C00200000', side: 'Sell', qty: 2, price: 4, tradeDate: '2026-12-14T16:00:00Z' }),
          row({ tradeId: 3, securityType: 'Option', symbol: 'AAPL DEC 200 CALL' })
        ]
      }
    });
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    const [trade] = createdTrades();
    expect(createdTrades()).toHaveLength(1);
    expect(trade).toMatchObject({ symbol: 'AAPL241220C00200000', instrumentType: 'option', underlyingSymbol: 'AAPL', optionType: 'call', strikePrice: 200 });
    expect(result.skipped).toBe(1);
    expect(result.warnings.join('\n')).toMatch(/1 TradeZero fill\(s\) were skipped/);
  });

  test('fills sharing a second are ordered by trade id, whatever order the API returns', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 21, side: 'Sell', price: 11, tradeDate: '2026-12-14T15:00:00Z' }),
          row({ tradeId: 20, side: 'Buy', price: 10, tradeDate: '2026-12-14T15:00:00Z' })
        ]
      }
    });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(createdTrades()).toHaveLength(1);
    expect(createdTrades()[0]).toMatchObject({ side: 'long', entryPrice: 10, exitPrice: 11 });
    expect(createdTrades()[0].exitTime).not.toBeNull();
  });
});

describe('tradezero sync', () => {
  test('imports a long round trip with stable fill ids', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 101, qty: 100, price: 10, tradeDate: '2026-12-14T15:00:00Z' }),
          row({ tradeId: 102, side: 'Sell', qty: 100, price: 12, tradeDate: '2026-12-14T16:00:00Z' })
        ]
      }
    });
    const syncLogId = 'log-1';
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01', syncLogId });

    expect(result).toMatchObject({ imported: 1, duplicates: 0, failed: 0, skipped: 0 });
    const [trade] = createdTrades();
    expect(trade).toMatchObject({
      symbol: 'AAPL',
      side: 'long',
      quantity: 100,
      entryPrice: 10,
      exitPrice: 12,
      broker: 'tradezero',
      instrumentType: 'stock',
      accountIdentifier: ACCOUNT,
      broker_trade_id: `tradezero:${ACCOUNT}:101`
    });
    expect(trade.executionData.map(execution => execution.execution_id)).toEqual([`${ACCOUNT}:101`, `${ACCOUNT}:102`]);
    expect(Trade.create.mock.calls[0][2]).toMatchObject({ skipApiCalls: true });
    expect(BrokerConnection.updateSyncLog.mock.calls.map(call => call[1])).toEqual(['fetching', 'parsing', 'importing']);
    expect(BrokerConnection.updateSyncLog).toHaveBeenCalledWith(syncLogId, 'parsing', { tradesFetched: 2 });
  });

  test('a short sale and its cover import as one short trade', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, side: 'SellShort', qty: 50, price: 20, tradeDate: '2026-12-14T15:00:00Z' }),
          row({ tradeId: 2, side: 'BuyToCover', qty: 50, price: 18, tradeDate: '2026-12-14T16:00:00Z' })
        ]
      }
    });
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(result.imported).toBe(1);
    expect(createdTrades()[0]).toMatchObject({ side: 'short', quantity: 50, entryPrice: 20, exitPrice: 18 });
    expect(createdTrades()[0].executionData.map(execution => [execution.action, execution.type]))
      .toEqual([['sell', 'entry'], ['buy', 'exit']]);
  });

  test('a plain Sell with no earlier buy opens a short', async () => {
    mockApi({ rows: { [ACCOUNT]: [row({ tradeId: 1, side: 'Sell', qty: 10, price: 20 }), row({ tradeId: 2, side: 'Buy', qty: 10, price: 19, tradeDate: '2026-12-14T16:00:00Z' })] } });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(createdTrades()[0]).toMatchObject({ side: 'short', entryPrice: 20, exitPrice: 19 });
  });

  test('a cover or sell-to-close with nothing to close is dropped, not turned into a position', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, side: 'BuyToCover', symbol: 'TSLA', qty: 10, price: 5, tradeDate: '2026-12-10T15:00:00Z' }),
          row({ tradeId: 2, side: 'SellToClose', symbol: 'MSFT', qty: 10, price: 5, tradeDate: '2026-12-10T15:00:00Z' })
        ]
      }
    });
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(Trade.create).not.toHaveBeenCalled();
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.warnings.join('\n')).toMatch(/2 TradeZero cover or sell-to-close fill\(s\) had no matching position/);
  });

  test('re-syncing the same fills creates nothing and counts duplicates', async () => {
    const rows = {
      [ACCOUNT]: [
        row({ tradeId: 101, qty: 100, price: 10, tradeDate: '2026-12-14T15:00:00Z' }),
        row({ tradeId: 102, side: 'Sell', qty: 100, price: 12, tradeDate: '2026-12-14T16:00:00Z' })
      ]
    };
    mockApi({ rows });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(Trade.create).toHaveBeenCalledTimes(1);
    const created = createdTrades();

    Trade.create.mockClear();
    storedTradesFrom(created);
    mockApi({ rows });
    const again = await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(Trade.create).not.toHaveBeenCalled();
    expect(Trade.update).not.toHaveBeenCalled();
    expect(again).toMatchObject({ imported: 0, duplicates: 1 });
  });

  test('a later sync with a different start still sees one position per fill id', async () => {
    const fills = [
      row({ tradeId: 1, qty: 100, price: 10, tradeDate: '2026-12-14T15:00:00Z' }),
      row({ tradeId: 2, side: 'Sell', qty: 100, price: 12, tradeDate: '2026-12-14T16:00:00Z' })
    ];
    mockApi({ rows: { [ACCOUNT]: fills } });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    const created = createdTrades();
    Trade.create.mockClear();
    storedTradesFrom(created);
    // Only the closing fill is in range this time: the open cycle is not recreated.
    mockApi({ rows: { [ACCOUNT]: fills.slice(1) } });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-14' });
    expect(Trade.create).not.toHaveBeenCalled();
  });

  test('pins the validated account even if another becomes visible later', async () => {
    const api = mockApi({ accounts: ['TZP11111', ACCOUNT], rows: { [ACCOUNT]: [row()] } });
    await tradezero.syncTrades(connection({ externalAccountId: ACCOUNT }), { startDate: '2026-12-01' });
    expect(api.orderCalls().map(call => call.path.split('/')[4])).toEqual([ACCOUNT]);
  });

  test('the Account ID credential limits the sync to one account', async () => {
    const api = mockApi({
      accounts: ['TZP11111', 'TZP22222'],
      rows: { TZP22222: [row({ tradeId: 3 })] }
    });
    await tradezero.syncTrades(connection({ apiCredentials: credentials({ accountId: 'TZP22222' }) }), { startDate: '2026-12-01' });
    expect(api.orderCalls().map(call => call.path.split('/')[4])).toEqual(['TZP22222']);
  });

  test('a selected account that disappeared is an error', async () => {
    mockApi({ accounts: ['TZP11111'] });
    await expect(tradezero.syncTrades(connection({ apiCredentials: credentials({ accountId: 'GONE' }) }), { startDate: '2026-12-01' }))
      .rejects.toThrow(/unavailable/);
  });

  test('importLimit stops after that many new trades and reports it', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, symbol: 'AAA' }), row({ tradeId: 2, symbol: 'AAA', side: 'Sell', price: 11, tradeDate: '2026-12-14T16:00:00Z' }),
          row({ tradeId: 3, symbol: 'BBB' }), row({ tradeId: 4, symbol: 'BBB', side: 'Sell', price: 11, tradeDate: '2026-12-14T16:00:00Z' })
        ]
      }
    });
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01', importLimit: 1 });
    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ imported: 1, importLimitReached: true, importLimitSkipped: 1 });
  });

  test('endDate leaves out trades that end after it', async () => {
    mockApi({
      rows: {
        [ACCOUNT]: [
          row({ tradeId: 1, symbol: 'AAA', tradeDate: '2026-12-08T15:00:00Z' }),
          row({ tradeId: 2, symbol: 'AAA', side: 'Sell', price: 11, tradeDate: '2026-12-08T16:00:00Z' }),
          row({ tradeId: 3, symbol: 'BBB', tradeDate: '2026-12-15T15:00:00Z' }),
          row({ tradeId: 4, symbol: 'BBB', side: 'Sell', price: 11, tradeDate: '2026-12-15T16:00:00Z' })
        ]
      }
    });
    const result = await tradezero.syncTrades(connection(), { startDate: '2026-12-01', endDate: '2026-12-10' });
    expect(createdTrades().map(trade => trade.symbol)).toEqual(['AAA']);
    expect(result.skipped).toBe(1);
  });

  test('fetches from the requested start date, not earlier', async () => {
    const api = mockApi();
    await tradezero.syncTrades(connection(), { startDate: new Date('2026-12-05T00:00:00Z') });
    expect(api.orderCalls()[0].path).toMatch(/start-date\/2026-12-05$/);
  });

  test('missing stored credentials ask the user to reconnect', async () => {
    await expect(tradezero.syncTrades(connection({ apiCredentials: { keyId: KEY_ID } }), {}))
      .rejects.toThrow(/credentials are missing/);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('a rejected key marks the connection expired', async () => {
    mockApi({ accountResponses: [httpError(401)] });
    await expect(tradezero.syncTrades(connection(), { startDate: '2026-12-01' })).rejects.toThrow(/rejected the API key/);
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', expect.stringMatching(/rejected the API key/));
  });

  test('a transient failure does not mark the connection expired', async () => {
    mockApi({ accountResponses: [httpError(503)] });
    await expect(tradezero.syncTrades(connection(), { startDate: '2026-12-01' })).rejects.toMatchObject({ transient: true });
    expect(BrokerConnection.updateStatus).not.toHaveBeenCalled();
  });
});

describe('tradezero secret handling', () => {
  test('errors and logs never contain the key or the secret', async () => {
    const spies = ['log', 'warn', 'error', 'info'].map(method => jest.spyOn(console, method).mockImplementation(() => {}));
    const failures = [];
    for (const status of [401, 404, 429, 500, undefined]) {
      axios.get.mockReset();
      axios.get.mockImplementation(async () => { throw httpError(status, status ? {} : { message: `socket hang up ${SECRET} ${KEY_ID}` }); });
      failures.push((await tradezero.validateCredentials(credentials(), 'live')).message);
      failures.push(await tradezero.syncTrades(connection(), { startDate: '2026-12-01' }).catch(error => error.message));
    }
    mockApi({ ordersError: httpError(500) });
    failures.push(await tradezero.syncTrades(connection(), { startDate: '2026-12-01' }).catch(error => error.message));

    for (const message of failures) {
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(KEY_ID);
    }
    const logged = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(KEY_ID);
  });

  test('scrub removes credential values from arbitrary text', () => {
    expect(tradezero.scrub(`bad ${SECRET} and ${KEY_ID}`, credentials())).toBe('bad [redacted] and [redacted]');
    expect(tradezero.scrub('nothing here', credentials())).toBe('nothing here');
  });

  test('every request carries both key headers and nothing else secret', async () => {
    const api = mockApi({ rows: { [ACCOUNT]: [row()] } });
    await tradezero.syncTrades(connection(), { startDate: '2026-12-01' });
    expect(api.calls.length).toBeGreaterThan(1);
    expect(axios.post).not.toHaveBeenCalled();
    for (const [url, config] of axios.get.mock.calls) {
      expect(new URL(url).origin).toBe(API_BASE);
      expect(config.maxRedirects).toBe(0);
    }
    for (const call of api.calls) {
      expect(call.headers['TZ-API-KEY-ID']).toBe(KEY_ID);
      expect(call.headers['TZ-API-SECRET-KEY']).toBe(SECRET);
      expect(call.path).not.toContain(SECRET);
      expect(JSON.stringify(call.params || {})).not.toContain(SECRET);
    }
  });
});
