jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
const Profile = require('../../src/services/tradingPersonalityService');
const Detector = require('../../src/services/revengeTradeDetector');
const Positions = require('../../src/services/behavioralAnalysisPositionService');
const { open_futures_multipliers } = require('../../../tests/fixtures/trading-calculation-contracts.json');

test('behavior ratios include boundary holds and breakeven trades', () => {
  const trades = [10, 60, 240, 1440].map((hold_time_minutes, i) => ({
    entry_time: '2025-05-01', hold_time_minutes, pnl: [1, 0, 10, -5][i], position_size: i < 2 ? 100 : 300
  }));
  expect(Profile.calculateBehaviorMetrics(trades)).toMatchObject({ avgHoldTime: 150, avgTradesPerDay: 4,
    shortTradeRatio: 0.25, mediumTradeRatio: 0.5, longTradeRatio: 0.25, scalpingRatio: 0.25,
    winRate: 0.5, positionConsistency: 0.5, momentumScore: 0.25, meanReversionScore: 0.4 });
  expect(Profile.calculateBehaviorMetrics([{ entry_time: '2025-01-01', quantity: 0, entry_price: 10 }]).positionConsistency).toBe(0);
});
test('drift handles zero baselines without NaN and keeps the original weights', () => {
  const baseline = { avg_hold_time_minutes: 0, avg_trade_frequency_per_day: 0 };
  expect(Profile.calculateDriftScore(baseline, baseline)).toBe(0);
  expect(Profile.calculateDriftScore({ ...baseline, avg_hold_time_minutes: 5 }, baseline)).toBe(0.3);
  expect(Profile.calculateDriftScore({ avg_hold_time_minutes: 15, avg_trade_frequency_per_day: 6 },
    { avg_hold_time_minutes: 10, avg_trade_frequency_per_day: 3 })).toBeCloseTo(0.35);
});
test.each(open_futures_multipliers)('contract sizing for $symbol with value $point_value', row => {
  const trade = { ...row, instrument_type: 'future', quantity: 2, entry_price: 100, stop_loss: 99, side: 'long' };
  expect(Detector.calculateMonetaryPositionSize(trade)).toBe(row.expected == null ? null : 200 * row.expected);
  expect(Positions.tradeStopRisk(trade)).toBe(2 * (row.expected ?? 0));
});
test('baseline includes positions opened between two losses and honors option sizes', () => {
  const current = { quantity: 2, entry_price: 1.5, instrument_type: 'option' };
  const recent = [1, 3, 5].map(entry_time => ({ entry_time, quantity: 1, entry_price: entry_time * 100 }));
  const losses = [{ exit_time: 4 }, { exit_time: 2 }];
  const thresholds = Detector.getSensitivityThresholds('medium');
  expect(Detector.analyzePositionSizeIncrease(current, recent, losses, thresholds)).toMatchObject({
    avgPreviousSize: 200, currentSize: 300, sizeChangePercent: 50, confidence: 1, detected: true
  });
  expect(Detector.analyzePositionSizeIncrease(current, recent.map(t => ({ ...t, quantity: 0 })), losses, thresholds))
    .toMatchObject({ detected: false, sizeChangePercent: 0 });
});

test.each([['long', 97], ['short', 103]])('stop slippage for %s futures uses point value', async (side, exit_price) => {
  const service = require('../../src/services/overconfidenceAnalyticsService');
  expect(await service.analyzeStopLossAdherence({
    instrument_type: 'future', symbol: 'ESZ26', side, quantity: 2, entry_price: 100, exit_price
  }, 2)).toMatchObject({ additionalLoss: 100, heldPastStopLoss: true });
});

const Behavioral = require('../../src/services/behavioralAnalyticsService');

test.each([
  [{ instrument_type: 'option', exit_price: 0 }, -202],
  [{ instrument_type: 'future', symbol: 'ESZ26', exit_price: 2 }, 98],
  [{ instrument_type: 'future', symbol: 'UNKNOWN', exit_price: 2 }, null],
  [{ exit_price: 0, pnl: 0 }, 0],
  [{ exit_price: null }, null]
])('historical results use stored net P&L or contract-aware fallback %#', (fields, expected) => {
  expect(Behavioral.calculateTradePnL({ quantity: 2, entry_price: 1, commission: 1.5,
    fees: 0.5, side: 'long', ...fields })).toBe(expected);
});

test('historical analysis ignores future losses and distinguishes closed flat trades', async () => {
  const trade = { symbol: 'ABC', quantity: 1, entry_price: 3, instrument_type: 'option', side: 'long' };
  const current = { ...trade, pnl: 0, exit_price: 3, entry_time: '2026-02-01T14:00Z' };
  const losses = [13, 15].map(hour => ({ ...trade, pnl: -300, exit_time: `2026-02-01T${hour}:00Z` }));
  jest.spyOn(Behavioral, 'getUserSettings').mockResolvedValue({});
  try {
    const patterns = await Behavioral.detectHistoricalRevengePatterns('u', current, [trade], losses);
    expect(patterns).toHaveLength(1);
    expect(patterns[0].metrics).toMatchObject({ accountSize: 10000, currentPositionPercent: 3,
      triggerLossPercent: 3, isComplete: true, outcome: 'breakeven', positionIncrease: 0 });
  } finally {
    jest.restoreAllMocks();
  }
});

const V2 = require('../../src/services/behavioralAnalyticsServiceV2');
const feed = require('../../src/utils/finnhub');
afterEach(() => jest.restoreAllMocks());

test.each([
  ['scalper', [10, 15, -10], 0.8], ['momentum', [120, 100], 0.7],
  ['mean_reversion', [1, 2, 0], 0.8], ['swing', [130, -20], 0.7],
  ['option_strategy', [10, -20], 0.8]
])('profile alignment for %s', (type, values, expected) => {
  const trades = values.map(pnl => ({ pnl, position_grouped: true }));
  expect(Profile.calculatePerformanceAlignment(trades, { type })).toBeCloseTo(expected);
  expect(Profile.determinePrimaryPersonality({ [type]: 60, other: 40 })).toMatchObject({ type, confidence: 0.7 });
});

test('historical indicator and news windows stop at entry and use epoch seconds', async () => {
  const entry = new Date('2026-01-08T15:00:00Z');
  const time = entry.getTime() / 1000;
  jest.spyOn(Profile, 'getSupportResistanceSafe').mockResolvedValue(null);
  const indicator = jest.spyOn(Profile, 'getTechnicalIndicatorSafe').mockResolvedValue({ rsi: [75] });
  const signals = await Profile.analyzeTechnicalPatterns([{ symbol: 'ABC', side: 'long', entry_time: entry }]);
  expect(indicator).toHaveBeenCalledWith('ABC', '5', time - 3600, time, 'rsi', { timeperiod: 14 });
  expect(signals.indicatorSignals).toEqual(['momentum_buy_overbought']);
  feed.getCompanyNews = jest.fn().mockResolvedValue([-7201, -7200, -1800, 1].map(offset =>
    ({ datetime: time + offset, headline: 'ABC update' })));
  expect(await V2.analyzeNewsAroundTrade('ABC', entry)).toMatchObject({ newsCount: 2, hasBreakingNews: true });
  const c = [100, 100, 101, 101, 102, 102, 102, 102, 102, 102, 102];
  feed.getCandles = jest.fn().mockResolvedValue({ t: c.map((_, i) => time + (i - 5) * 60), c });
  expect(await V2.analyzeCandlesAroundTrade('ABC', entry, 'long')).toMatchObject({
    trendBefore: 0.02, recentMove: 0.02, wasChasingMomentum: true
  });
  expect(V2.calculatePriceTrend([0, 10])).toBe(0);
});

test('one trade contributes at most once to poor quality, missing rows have no weight', async () => {
  const trades = Array.from({ length: 6 }, (_, id) => ({ id, quantity: 1, entry_price: id === 5 ? 200 : 100 }));
  expect(V2.estimateAccountSizeFromTrades(trades)).toBe(2000);
  expect(await V2.isSignificantLoss('u', { pnl: -60 }, trades, 'medium')).toBe(true);
  expect(await V2.isSignificantLoss('u', { pnl: 60 }, trades, 'medium')).toBe(false);
  expect(V2.calculateMonetaryPositionSize({ instrument_type: 'option', quantity: 2, entry_price: 4 })).toBe(800);
  jest.spyOn(V2, 'analyzeTradeWithFundamentalData')
    .mockResolvedValueOnce({ qualityScore: 0.2, wasChasingMomentum: true, wasFightingTrend: true, hasRelevantNews: true })
    .mockRejectedValueOnce(new Error('no feed'));
  const result = await V2.analyzeTradeQuality('u', [trades[4], trades[5], { id: 99 }], trades);
  expect(result).toMatchObject({ averageQualityScore: 0.25, poorQualityRatio: 1, newsInfluencedRatio: 0.5, totalTrades: 2 });
  expect(result.metrics[1].positionIncrease).toBe(100);
  expect((await V2.analyzeTradeQuality('u', [], trades)).isRevengeTrading).toBe(false);
});

test('timing, frequency, loss thresholds and confidence respect exact boundaries', async () => {
  jest.spyOn(Detector, 'getUserSettings').mockResolvedValue({});
  jest.spyOn(Detector, 'estimateAccountSize').mockResolvedValue(10000);
  const losses = [{ pnl: -299 }, { pnl: -300, minutes_ago: 5, exit_time: '2026-01-01T14:00Z' }];
  const triggers = await Detector.filterSignificantLosses('u', losses);
  expect(triggers).toEqual([losses[1]]);
  expect(Detector.analyzeTimingPatterns({}, triggers, { maxMinutesAfterLoss: 10 })).toMatchObject({ confidence: 0.5 });
  const trades = [3, 4, 6].map(minutes_ago => ({ minutes_ago, entry_time: new Date(Date.parse('2026-01-01T14:05Z') - minutes_ago * 60000) }));
  expect(Detector.analyzeTradeFrequency(trades, triggers, { minTradesIn10Min: 2 })).toMatchObject({
    tradesInWindow: 2, detected: true, confidence: 0.4
  });
  expect(Behavioral.calculateRevengeConfidence(1, 0.5, 8)).toBeCloseTo(0.8);
  jest.spyOn(Behavioral, 'getUserSettings').mockResolvedValue({});
  const current = { symbol: 'ABC', quantity: 1, entry_price: 3, instrument_type: 'option',
    side: 'long', pnl: -100, exit_price: 2, entry_time: '2026-01-01T14:05Z' };
  const patterns = await Behavioral.detectHistoricalRevengePatterns('u', current, [current], [{ ...current, ...losses[1] }]);
  expect(patterns[0].metrics).toMatchObject({ revengeLossPercent: 1, totalLossPercent: 4 });
});

test('streaks respect zero baselines, entry size and profit per dollar', async () => {
  const service = require('../../src/services/overconfidenceAnalyticsService');
  const streak = [100, 100, 100, 200].map((position_size, id) => ({ id, position_size, pnl: 10 }));
  expect(await service.analyzeWinStreak('u', streak, null, 25)).toMatchObject({
    positionSizeIncreasePercent: 100, baselinePositionSize: 100, totalStreakProfit: 40
  });
  expect(await service.analyzeWinStreak('u', [{}, {}, {}], 0, 25)).toBeNull();
  jest.spyOn(require('../../src/services/tierService'), 'hasFeatureAccess').mockResolvedValue(true);
  jest.spyOn(service, 'getUserSettings').mockResolvedValue({ detection_enabled: true });
  jest.spyOn(service, 'getCurrentStreak').mockResolvedValue(null);
  const summary = { streak_type: 'win', current_length: 4, baseline_position_size: '100', max_position_size: '200', total_pnl: '40' };
  jest.spyOn(service, 'updateCurrentStreak').mockResolvedValueOnce(summary).mockResolvedValueOnce({ ...summary, baseline_position_size: '0' });
  expect(await service.detectOverconfidenceInRealTime('u', {})).toMatchObject({ positionIncrease: 100, profitMargin: 0.05 });
  expect(await service.detectOverconfidenceInRealTime('u', {})).toBeNull();
});

test('outcome timing carries a fractional hour and preserves the recorded position', async () => {
  const db = require('../../src/config/database');
  const service = require('../../src/services/overconfidenceAnalyticsService');
  const loss = require('../../src/services/lossAversionAnalyticsService');
  const trade = { symbol: 'ABC', side: 'long', entry_price: 100, exit_price: 99, quantity: 1,
    entry_time: '2026-02-01T13:00Z', exit_time: '2026-02-01T14:15Z', pnl: -1 };
  db.query.mockResolvedValueOnce({ rows: [trade] });
  jest.spyOn(require('../../src/models/User'), 'getSettings').mockResolvedValue({});
  const entry = jest.spyOn(loss, 'analyzeBetterEntryPrice').mockResolvedValue(null);
  jest.spyOn(loss, 'analyzePriceMovementAfterExit').mockResolvedValue(null);
  expect((await service.analyzeOutcomeTrade('u', 't')).tradeDetails.holdTimeMinutes).toBe(75);
  expect(entry.mock.calls[0].slice(-2)).toEqual([75, trade]);
});
