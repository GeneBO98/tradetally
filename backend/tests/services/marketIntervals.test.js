jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/brokerSync/index', () => ({}));

const db = require('../../src/config/database');
const BrokerConnection = require('../../src/models/BrokerConnection');

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test.each([['every_4_hours', 20], ['every_6_hours', 18]])('%s uses the next slot and rolls over at midnight', (frequency, hour) => {
  jest.useFakeTimers().setSystemTime(new Date(2026, 3, 1, 17, 59));
  expect(BrokerConnection.calculateNextSync(frequency)).toEqual(new Date(2026, 3, 1, hour));
  jest.setSystemTime(new Date(2026, 3, 1, 23, 59));
  expect(BrokerConnection.calculateNextSync(frequency)).toEqual(new Date(2026, 3, 2, 0));
});

test('sync status minutes match the actual interval and dividend scheduler cadence', () => {
  const scheduler = require('../../src/services/brokerSync/brokerSyncScheduler');
  const dividends = require('../../src/services/dividendScheduler');
  jest.useFakeTimers();
  jest.spyOn(scheduler, 'cleanupZombieSyncs').mockResolvedValue();
  const sync = jest.spyOn(scheduler, 'processDueSyncs').mockResolvedValue();
  try {
    scheduler.start();
    expect(scheduler.getStatus().checkIntervalMinutes).toBe(15);
    expect(dividends.getStatus().checkIntervalMinutes).toBe(60);
    jest.advanceTimersByTime(900000);
    expect(sync).toHaveBeenCalledTimes(2);
  } finally {
    scheduler.stop();
  }
});

test('IBKR extended poll consumes the remaining seven minutes of a twelve minute budget', async () => {
  const ibkr = require('../../src/services/brokerSync/ibkrService');
  const poll = jest.spyOn(ibkr, 'fetchFlexReport').mockRejectedValueOnce({ errorCode: 'TIMEOUT' }).mockResolvedValue('done');
  expect(await ibkr.fetchGeneratedReport('reference', 'mock', 'mock')).toBe('done');
  expect(poll.mock.calls.map(args => args[2].maxWait)).toEqual([300000, 420000]);
});

test('broker pacing converts minute and second quotas and respects the interval floor', async () => {
  const broker = require('../../src/services/brokerSync/tradelockerService');
  const original = { ...broker.intervalMs };
  jest.spyOn(broker, 'authed').mockResolvedValue({ d: { rateLimits: [
    { measure: 'MINUTES', intervalNum: 1, limit: 30, rateLimitType: 'GET_ORDERS_HISTORY' },
    { measure: 'SECONDS', intervalNum: 1, limit: 20, rateLimitType: 'GET_INSTRUMENT_DETAILS' }
  ] } });
  try {
    await broker.loadConfig({}, '1');
    expect(broker.intervalMs).toMatchObject({ history: 2100, other: 250 });
  } finally {
    Object.assign(broker.intervalMs, original);
  }
});

test('fallback reports the remaining minutes and retries once at the hour', () => {
  const manager = require('../../src/utils/priceFallbackManager');
  const now = jest.spyOn(Date, 'now').mockReturnValue(0);
  manager.markBlocked('quote');
  try {
    now.mockReturnValue(30 * 60000);
    expect(manager.getStatus().quote.nextRetryIn).toBe('30 minutes');
    expect(manager.shouldRetryBlocked('quote')).toBe(false);
    now.mockReturnValue(60 * 60000);
    expect(manager.shouldRetryBlocked('quote')).toBe(true);
    expect(manager.shouldRetryBlocked('quote')).toBe(false);
  } finally {
    manager.clearBlocked();
  }
});

test('candle cache respects the last-hour exclusion and truncates epoch seconds', async () => {
  const store = require('../../src/utils/finnhubCandleStore');
  jest.spyOn(Date, 'now').mockReturnValue(10000000);
  db.query.mockReset().mockResolvedValue({ rows: [] });
  await store.set('abc', '1', 100, 6400, {});
  expect(db.query).not.toHaveBeenCalled();
  await store.set('abc', '1', 100.5, 6399.5, {});
  expect(db.query.mock.calls[0][1].slice(0, 4)).toEqual(['ABC', '1', 100, 6399]);
});

test('a BOM-free UTF-16BE broker export retains fractional quantities', () => {
  const { normalizeCsvBuffer } = require('../../src/utils/csv/encoding');
  const content = 'symbol,quantity\nABC,0.125';
  expect(normalizeCsvBuffer(Buffer.from(content, 'utf16le').swap16()).toString()).toBe(content);
});
