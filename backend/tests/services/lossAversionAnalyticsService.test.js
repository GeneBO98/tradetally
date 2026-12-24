jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({ isConfigured: () => false, getCandles: jest.fn() }));
const mockHistory = jest.fn().mockResolvedValue([]);
jest.mock('../../src/services/splitHistory', () => ({ history: (...args) => mockHistory(...args) }));
const service = require('../../src/services/lossAversionAnalyticsService');

test('financial impact uses the whole analysis period and the ratio of average win to average loss', async () => {
  const winners = [{ pnl: '100' }, { pnl: '200' }];
  const losers = [{ pnl: '-50' }, { pnl: '-100' }];
  const patterns = [
    { pnl: 100, isWinner: true, prematureExit: true },
    { pnl: -100, isWinner: false, extendedHold: true }
  ];
  const impact = await service.calculateFinancialImpact(winners, losers, { patterns },
    new Date('2026-01-01'), new Date('2026-01-16'));
  expect(impact).toMatchObject({ avgActualRiskReward: 2, estimatedMonthlyCost: 70,
    missedProfitPotential: 20, unnecessaryLossExtension: 15 });
});

test('estimates agree in dollars and percent regardless of trade identifier', () => {
  const metrics = { missed_profit_potential: '100', premature_profit_exits: '4' };
  for (const trade_id of ['abc12345-1234-1234-1234-123456789abc', '12345', undefined]) {
    const trade = { trade_id, pnl: '50', exit_quality_score: 0 };
    expect(service.estimatePotentialProfit(trade, metrics)).toBe(35);
    expect(service.estimateMissedOpportunityPercent(trade, metrics)).toBe(70);
    expect(service.estimateMissedOpportunityPercent(trade, {})).toBe(20);
  }
});

test('breakeven trades are not extended losses and zero durations yield no infinite ratios', async () => {
  const trades = [0, 1, -1].map(pnl => ({ symbol: 'ABC', pnl, hold_time_minutes: pnl === 0 ? 90 : 0 }));
  const { extendedHolds, patterns } = await service.analyzeTradePatterns(trades, 0, 0);
  expect(extendedHolds).toBe(0);
  expect(patterns.every(p => Number.isFinite(p.exitQualityScore))).toBe(true);
  expect((await service.analyzeBySymbol(trades)).symbolRatios).toEqual({});
});

test('an adverse price path does not imply negative missed profit', () => {
  expect(service.findPricesUntilPullback([98, 90], [1, 2], '100', 'long').maxBeforePullback).toBe(100);
  expect(service.findPricesUntilPullback([102, 110], [1, 2], '100', 'short').minBeforePullback).toBe(100);
});

describe('contract-aware timing analysis', () => {
  const db = require('../../src/config/database');
  const finnhub = require('../../src/utils/finnhub');
  const trade = { id: 't', symbol: 'ESZ26', instrument_type: 'future', side: 'long', quantity: '2',
    entry_price: '100', exit_price: '101', pnl: '100', entry_time: '2026-01-01T12:00Z', exit_time: '2026-01-01T12:10Z' };
  afterEach(() => jest.restoreAllMocks());

  test.each([
    [trade, 200], [{ ...trade, side: 'short', instrument_type: 'option', contract_size: 10 }, 20],
    [{ ...trade, instrument_type: 'stock', quantity: 0.25 }, 0.5]
  ])('missed profit scales with the actual position %#', async (row, expected) => {
    db.query.mockResolvedValueOnce({ rows: [row] });
    jest.spyOn(service, 'analyzePriceMovementAfterExit').mockResolvedValue({
      maxPriceWithin24Hours: 103, minPriceWithin24Hours: 100, priceAfter1Hour: 102
    });
    const result = await service.analyzePriceHistoryForPrematureExits([{ tradeId: 't' }]);
    expect(result.totalMissedProfit).toBe(expected);
    expect(result.avgMissedProfitPercent).toBe(expected);
    expect(result.detailedAnalysis[0].quantity).toBe(Number(row.quantity));
  });

  test('entry timing uses the actual position, zero exit, and only earlier prices', async () => {
    finnhub.getCandles.mockResolvedValue({ t: [90, 101], c: [99, 80], l: [98, 75] });
    const result = await service.analyzeBetterEntryPrice({ symbol: 'ABC', entry_price: 100, entry_time: new Date(100000),
      side: 'long', exit_price: 0, quantity: 3 }, 10);
    expect(result).toMatchObject({ bestEntryPrice: 98, improvementPercent: 2,
      improvedPnL: { actual: -300, withBetterEntry: -294, improvement: 6 } });
  });
});

test('a measured zero gain is never replaced with an estimated missed opportunity', async () => {
  const db = require('../../src/config/database');
  const cache = require('../../src/services/analyticsCache');
  const tier = require('../../src/services/tierService');
  jest.spyOn(cache, 'set').mockResolvedValue();
  jest.spyOn(tier, 'hasFeatureAccess').mockResolvedValue(true);
  jest.spyOn(service, 'getLatestMetrics').mockResolvedValue(null);
  jest.spyOn(service, 'analyzePriceMovementAfterExit').mockResolvedValue({ maxPriceWithin24Hours: 101 });
  db.query.mockResolvedValueOnce({ rows: [{ id: 't', symbol: 'ABC', side: 'long', quantity: 2, exit_price: 101, pnl: 2 }] });
  try {
    const report = await service.getTopMissedTrades('u', 20, null, null, true);
    expect(report).toMatchObject({ totalAnalyzed: 1, totalMissedProfit: 0, tradesWithRealPriceData: 1, topMissedTrades: [] });
  } finally {
    jest.restoreAllMocks();
  }
});

test('pullbacks compare numeric prices across digit boundaries and stop at the first reversal', () => {
  expect(service.findPricesUntilPullback(['99', '110', '98', '150'], [1, 2, 3, 4], 90, 'buy')).toMatchObject({
    maxBeforePullback: 110, pullbackTime: 3, effectivePrices: [99, 110, 98]
  });
  expect(service.calculateSMA(['99', '101'])).toBe(100);
  expect(service.calculateSMA([])).toBeNull();
});

test.each([[10, '1', 120], [90, '5', 180], [240, '15', 1440], [1500, '60', 1500], [50000, 'D', 43200]])(
  'after-exit window for %i minutes held uses resolution %s', async (minutes, resolution, forward) => {
    const provider = require('../../src/utils/finnhub');
    const exit = new Date('2026-01-01T00:00:00Z');
    const start = exit.getTime() / 1000;
    provider.getCandles.mockResolvedValueOnce({ t: [start + 3600], c: [1], h: [2], l: [0] });
    const result = await service.analyzePriceMovementAfterExit({ symbol: 'ABC', exit_price: 10, exit_time: exit, side: 'short' }, minutes);
    // The request starts early enough to include the exit itself.
    expect(provider.getCandles).toHaveBeenLastCalledWith('ABC', resolution, start - 21600, Math.max(start + forward * 60, start + 21600));
    expect(result).toMatchObject({ priceAfter1Hour: 0, minPriceWithin24Hours: 0, maxPriceWithin24Hours: 10 });
  });

describe('loss aversion report calculations', () => {
  const db = require('../../src/config/database');
  const feed = require('../../src/utils/finnhub');
  const tier = require('../../src/services/tierService');
  const cache = require('../../src/services/analyticsCache');
  afterEach(() => jest.restoreAllMocks());

  test('hold ratios count positive and negative trades separately', async () => {
    jest.spyOn(tier, 'hasFeatureAccess').mockResolvedValue(true);
    jest.spyOn(service, 'storeTradePatterns').mockResolvedValue();
    jest.spyOn(service, 'analyzePriceHistoryForPrematureExits').mockResolvedValue({ avgMissedProfitPercent: 0 });
    const rows = Array.from({ length: 10 }, (_, i) => ({ symbol: 'ABC', id: i,
      pnl: i % 2 ? -10 : 20, hold_time_minutes: i % 2 ? '45' : '15' }));
    db.query.mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: [{}] });
    const { analysis } = await service.analyzeLossAversion('u', '2026-01-01', '2026-02-01');
    expect(analysis).toMatchObject({ winners: 5, losers: 5, avgWinnerHoldTime: 15, avgLoserHoldTime: 45,
      holdTimeRatio: 3, symbolAnalysis: { symbolRatios: { ABC: 3 } } });
  });

  test('zero additional profit is a valid observation, zero actual profit is undefined', () => {
    const trades = [[100, 50], [100, 0], ['0', 100], [10, null], [10, 'bad']].map(([actualProfit, optimal]) =>
      ({ actualProfit, potentialAdditionalProfit: { optimal } }));
    expect(service.calculateAvgMissedProfitPercent(trades)).toBe(25);
    expect(service.calculateAvgMissedProfitPercent([])).toBe(0);
  });

  test.each([[103, 200, 100, true], [null, 50, 25, false]])('missed dollars reconcile with quoted price at %s',
    async (high, dollars, percent, real) => {
      jest.spyOn(cache, 'set').mockResolvedValue();
      jest.spyOn(tier, 'hasFeatureAccess').mockResolvedValue(true);
      jest.spyOn(service, 'getLatestMetrics').mockResolvedValue(null);
      jest.spyOn(service, 'analyzePriceMovementAfterExit').mockResolvedValue(high ? { maxPriceWithin24Hours: high } : null);
      jest.spyOn(service, 'analyzeBetterEntryPrice').mockResolvedValue({ improvementPercent: 0 });
      db.query.mockResolvedValueOnce({ rows: [{ id: 'a', symbol: 'ESZ26', side: 'long', instrument_type: 'future',
        quantity: 2, entry_price: 99, exit_price: 101, pnl: 200, hold_time_minutes: 20, exit_quality_score: 0, premature_exit: false }] });
      const result = await service.getTopMissedTrades('u', 20, null, null, true);
      expect(result).toMatchObject({ avgMissedOpportunityPercent: percent, totalMissedProfit: dollars,
        topMissedTrades: [{ priceMovement: { maxPriceWithin24Hours: high ?? 101.5 },
          exitQualityScore: 0, prematureExit: false, hasRealPriceData: real }] });
    });

  test.each([[90, '5', 180], [1440, '60', 1440], [50000, 'D', 20160]])(
    'lookback for %i minutes held', async (minutes, resolution, window) => {
      feed.getCandles.mockResolvedValueOnce(null);
      await service.analyzeBetterEntryPrice({ symbol: 'ABC', entry_price: 10, entry_time: new Date(2000000000), side: 'short', exit_price: 9 }, minutes);
      expect(feed.getCandles).toHaveBeenLastCalledWith('ABC', resolution, 2000000 - Math.max(window * 60, 21600), 2021600);
    });

  test('infer hold time and detect swing history at the 50% boundary', async () => {
    const held = (...minutes) => db.query.mockResolvedValueOnce({
      rows: minutes.map(value => ({ hold_time_minutes: value, hold_time_days: value / 1440 }))
    });
    const type = async () => (await service.getAnalysisParameters('u')).traderType;
    held(1440, 720);
    expect(await type()).toBe('swing');
    // One long hold does not turn a scalper into anything else.
    held(5, 241, 10);
    expect(await type()).toBe('scalper');
    held(5, 241, 300);
    expect(await type()).toBe('momentum');
    feed.getCandles.mockResolvedValueOnce(null);
    await service.analyzePriceMovementAfterExit({ symbol: 'ABC', exit_price: 100, exit_time: new Date(5400000), side: 'long', entry_time: new Date(0) });
    expect(feed.getCandles).toHaveBeenLastCalledWith('ABC', '5', 5400 - 21600, 27000);
  });

  test.each([['long', 'room_to_grow'], ['short', 'room_to_fall']])('nearest levels for %s', async (side, signal) => {
    feed.getCandles.mockResolvedValueOnce({ c: Array(10).fill('100') });
    jest.spyOn(service, 'getSupportResistanceSafe').mockResolvedValue({ levels: ['95', '103', '110'] });
    jest.spyOn(service, 'getPatternRecognitionSafe').mockResolvedValue(null);
    jest.spyOn(service, 'getTechnicalIndicatorSafe').mockResolvedValue(null);
    const result = await service.analyzeMarketIndicatorsAtExit('ABC', new Date(), side);
    expect(result.signals.map(row => row.signal)).toEqual([signal]);
    expect(result.confidence).toBe(0.6);
  });
});

describe('missed profit uses the traded instrument in the units it was traded in', () => {
  const feed = require('../../src/utils/finnhub');
  const exit = Date.parse('2026-01-05T15:00:00Z') / 1000;
  const trade = { symbol: 'ABC', side: 'long', quantity: 100, entry_price: 1.9, exit_price: 2, instrument_type: 'stock',
    entry_time: '2026-01-05T14:50:00Z', exit_time: '2026-01-05T15:00:00Z' };
  // Providers restate the past, so a later 1:20 reverse split makes $2 read as $40.
  const flat = close => ({ t: [exit, exit + 60, exit + 3600], o: [close, close, close], h: [close, close, close], l: [close, close, close], c: [close, close, close] });

  test('a later split is not a missed gain or a better entry', async () => {
    mockHistory.mockResolvedValue([{ date: '2026-03-02', ratio: 1 / 20 }]);
    feed.getCandles.mockResolvedValue(flat(40));
    const after = await service.analyzePriceMovementAfterExit(trade, 10);
    expect(after.error).toBeUndefined();
    expect(after.maxPriceWithin24Hours).toBeCloseTo(2, 8);
    mockHistory.mockResolvedValue([]);
  });

  test.each(['option', 'future', 'crypto'])('%s trades never read stock candles', async instrument_type => {
    feed.getCandles.mockClear();
    const other = { ...trade, instrument_type };
    expect(await service.analyzePriceMovementAfterExit(other, 10)).toMatchObject({ error: true });
    expect(await service.analyzeBetterEntryPrice(other, 10)).toMatchObject({ error: true });
    expect(feed.getCandles).not.toHaveBeenCalled();
  });
});
