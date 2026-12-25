jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));
jest.mock('../../src/utils/logger', () => ({
  logError: jest.fn(),
  logWarn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/priceFallbackManager', () => ({}));
jest.mock('../../src/utils/historicalPriceCache', () => ({ upsertToday: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ filterProUserIds: jest.fn(async ids => ids) }));
jest.mock('../../src/services/marketDataActivityService', () => ({
  getActiveUserIdArray: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/services/notificationPreferenceService', () => ({ isNotificationEnabled: jest.fn() }));
jest.mock('../../src/events/domainEvents', () => ({ publish: jest.fn() }));

const db = require('../../src/config/database');
const finnhub = require('../../src/utils/finnhub');
const priceFallbackManager = require('../../src/utils/priceFallbackManager');
const service = require('../../src/services/priceMonitoringService');

// Tuesday 2026-12-01 10:00 ET (15:00Z); the regular session opened 09:30 ET (14:30Z).
const NOW = new Date('2026-12-01T15:00:00Z');
const IN_SESSION = new Date('2026-12-01T14:50:00Z').getTime();
const BEFORE_SESSION = new Date('2026-12-01T14:00:00Z').getTime(); // 09:00 ET pre-market

function fakeStream(overrides = {}) {
  return {
    isEnabled: jest.fn(() => true),
    setSymbols: jest.fn(),
    isCovered: jest.fn(() => true),
    drainTrades: jest.fn(() => new Map()),
    getStatus: jest.fn(() => ({})),
    ...overrides
  };
}

describe('priceMonitoringService real-time stream', () => {
  const realStream = service.stream;

  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [], rowCount: 0 });
    finnhub.isCryptoSymbol = jest.fn(symbol => symbol === 'BTC');
    service.quoteBaselines.clear();
    service.streamWrittenAt.clear();
    service.lastStreamAlertCheckAt = 0;
    clearTimeout(service.streamAlertTimer);
    service.streamAlertTimer = null;
    service.stream = fakeStream();
  });

  afterAll(() => {
    service.stream = realStream;
  });

  test('orders monitored symbols alerts first, then open trades, then the rest', async () => {
    db.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM trades')) return { rows: [{ symbol: 'SPY' }] };
      return {
        rows: [
          { symbol: 'NVDA', user_id: 'u1', is_alert: false },
          { symbol: 'AMD', user_id: 'u1', is_alert: true }
        ]
      };
    });

    expect(await service.getMonitoredSymbols()).toEqual(['AMD', 'SPY', 'NVDA']);
  });

  test('a symbol is covered only with a fresh session baseline, a recent saved price and a live subscription', () => {
    const recent = NOW.getTime() - 60 * 1000;
    service.quoteBaselines.set('AAPL', { previousClose: 100, at: recent });
    service.quoteBaselines.set('MSFT', { previousClose: 100, at: BEFORE_SESSION });
    service.quoteBaselines.set('NVDA', { previousClose: 100, at: NOW.getTime() - 20 * 60 * 1000 });
    service.quoteBaselines.set('AMD', { previousClose: 100, at: recent });
    for (const symbol of ['AAPL', 'MSFT', 'NVDA']) service.streamWrittenAt.set(symbol, recent);

    expect(service.isCoveredByStream('AAPL', NOW)).toBe(true);
    expect(service.isCoveredByStream('MSFT', NOW)).toBe(false); // baseline from pre-market
    expect(service.isCoveredByStream('NVDA', NOW)).toBe(false); // due a REST refresh
    expect(service.isCoveredByStream('AMD', NOW)).toBe(false); // trades seen but never saved
    expect(service.isCoveredByStream('TSLA', NOW)).toBe(false);
    expect(service.isCoveredByStream('AAPL', new Date('2026-12-01T21:30:00Z'))).toBe(false); // after-hours

    service.stream.isCovered.mockReturnValue(false); // went quiet or disconnected
    expect(service.isCoveredByStream('AAPL', NOW)).toBe(false);
  });

  test('flush writes day change against the session baseline and skips symbols without one', async () => {
    service.quoteBaselines.set('AAPL', { previousClose: 200, at: IN_SESSION });
    service.quoteBaselines.set('MSFT', { previousClose: 400, at: BEFORE_SESSION });
    service.stream.drainTrades.mockReturnValue(new Map([
      ['AAPL', { price: 210, time: 1 }],
      ['MSFT', { price: 410, time: 1 }]
    ]));
    db.query.mockResolvedValueOnce({ rows: [{ symbol: 'AAPL' }], rowCount: 1 });
    const checkAlerts = jest.spyOn(service, 'checkAlerts').mockResolvedValue();

    await expect(service.flushStreamTrades(NOW)).resolves.toBe(1);

    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('UPDATE price_monitoring');
    expect(params).toEqual([['AAPL'], [210], [10], [5]]);
    expect(service.streamWrittenAt.get('AAPL')).toBe(NOW.getTime());
    expect(service.streamWrittenAt.has('MSFT')).toBe(false);
    expect(checkAlerts).toHaveBeenCalledTimes(1);
    checkAlerts.mockRestore();
  });

  test('a symbol with no price_monitoring row is not marked as saved', async () => {
    service.quoteBaselines.set('AAPL', { previousClose: 200, at: IN_SESSION });
    service.stream.drainTrades.mockReturnValue(new Map([['AAPL', { price: 210, time: 1 }]]));
    db.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(service.flushStreamTrades(NOW)).resolves.toBe(0);
    expect(service.streamWrittenAt.has('AAPL')).toBe(false);
  });

  test('alert checks after streamed writes are deferred inside the window, not dropped', async () => {
    jest.useFakeTimers();
    const checkAlerts = jest.spyOn(service, 'checkAlerts').mockResolvedValue();
    try {
      await service.scheduleStreamAlertCheck(NOW);
      expect(checkAlerts).toHaveBeenCalledTimes(1);

      const soon = new Date(NOW.getTime() + 3000);
      await service.scheduleStreamAlertCheck(soon);
      await service.scheduleStreamAlertCheck(soon);
      expect(checkAlerts).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(7000);
      expect(checkAlerts).toHaveBeenCalledTimes(2);
    } finally {
      checkAlerts.mockRestore();
      jest.useRealTimers();
    }
  });

  test('flush writes nothing outside regular hours', async () => {
    service.quoteBaselines.set('AAPL', { previousClose: 200, at: IN_SESSION });
    service.stream.drainTrades.mockReturnValue(new Map([['AAPL', { price: 210, time: 1 }]]));

    await expect(service.flushStreamTrades(new Date('2026-12-01T22:00:00Z'))).resolves.toBe(0);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('overlapping REST ticks share a poll and release it after success or failure', async () => {
    let finish;
    const getSymbols = jest.spyOn(service, 'getMonitoredSymbols')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('temporary database failure'))
      .mockResolvedValue([]);
    try {
      const first = service.monitorPrices();
      const second = service.monitorPrices();
      expect(getSymbols).toHaveBeenCalledTimes(1);
      finish([]);
      await Promise.all([first, second]);
      await service.monitorPrices();
      await service.monitorPrices();
      expect(getSymbols).toHaveBeenCalledTimes(3);
    } finally {
      getSymbols.mockRestore();
    }
  });

  test('the REST cycle subscribes streamable symbols and polls everything not covered', async () => {
    jest.spyOn(service, 'getMonitoredSymbols').mockResolvedValue(['AAPL', 'MSFT', 'BTC', 'NVDA']);
    jest.spyOn(service, 'filterOffHoursSymbols').mockImplementation(async symbols => symbols);
    jest.spyOn(service, 'isCoveredByStream').mockImplementation(symbol => symbol === 'AAPL');
    const update = jest.spyOn(service, 'updateSymbolPrice').mockResolvedValue(true);
    const checkAlerts = jest.spyOn(service, 'checkAlerts').mockResolvedValue();
    service.symbolOffset = 0;
    try {
      await service.monitorPrices();

      expect(service.stream.setSymbols).toHaveBeenCalledWith(['AAPL', 'MSFT', 'NVDA']);
      expect(update.mock.calls.map(call => call[0])).toEqual(['MSFT', 'BTC', 'NVDA']);
      expect(checkAlerts).toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  test.each([
    [{ c: '90', pc: '120', d: null, dp: null }, [90, 120, -30, -25]],
    [{ c: 101, pc: 100, d: 0, dp: 0 }, [101, 100, 0, 0]],
    [{ c: 90 }, [90, 0, 0, 0]]
  ])('normalizes day change without a fabricated zero-price baseline for %j', async (data, expected) => {
    priceFallbackManager.getQuoteWithFallback = jest.fn(async () => ({ data, source: 'finnhub' }));
    await expect(service.updateSymbolPrice('AAPL')).resolves.toBe(true);
    const insert = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO price_monitoring'));
    expect(insert[1].slice(1, 5)).toEqual(expected);
  });

  test('a REST quote records the baseline used by the stream', async () => {
    priceFallbackManager.getQuoteWithFallback = jest.fn(async () => ({
      data: { c: 105, pc: 100, d: 5, dp: 5, h: 106, l: 99, o: 100 },
      source: 'finnhub'
    }));

    await expect(service.updateSymbolPrice('AAPL')).resolves.toBe(true);
    expect(service.quoteBaselines.get('AAPL')).toMatchObject({ previousClose: 100 });
  });

  test('concurrent alert checks run one at a time', async () => {
    let running = 0;
    let maxRunning = 0;
    const run = jest.spyOn(service, 'runAlertCheck').mockImplementation(async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
    });

    await Promise.all([service.checkAlerts(), service.checkAlerts(), service.checkAlerts()]);

    expect(maxRunning).toBe(1);
    expect(run).toHaveBeenCalledTimes(2); // the first, plus one rerun for the queued requests
    run.mockRestore();
  });
});

test('repeat alerts wait a full hour and compare absolute percentage moves', () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
  try {
    const alert = { repeat_enabled: true, alert_type: 'change_percent', change_percent: '5', percent_change: '-5' };
    expect(service.shouldTriggerAlert({ ...alert, triggered_at: new Date(Date.now() - 3599999) })).toBe(false);
    expect(service.shouldTriggerAlert({ ...alert, triggered_at: new Date(Date.now() - 3600000) })).toBe(true);
  } finally {
    now.mockRestore();
  }
});
