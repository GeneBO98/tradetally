jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
const Profile = require('../../src/services/tradingPersonalityService');
const Detector = require('../../src/services/revengeTradeDetector');
const RevengeRule = require('../../src/services/revengeRule');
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
  // Unknown futures roots get no size rather than a 1x guess.
  expect(RevengeRule.positionSize(trade)).toBe(row.expected == null ? 0 : 200 * row.expected);
  expect(Detector.toDraftPosition(trade).position_size).toBe(row.expected == null ? 0 : 200 * row.expected);
  expect(Positions.tradeStopRisk(trade)).toBe(2 * (row.expected ?? 0));
});
test('the Add Trade draft and stored option trades are sized by contract', () => {
  expect(Detector.toDraftPosition({ quantity: 2, entryPrice: 1.5, instrumentType: 'option' }).position_size).toBe(300);
  expect(RevengeRule.positionSize({ quantity: 2, entry_price: 1.5, instrument_type: 'option', contract_size: 10 })).toBe(30);
  // A position with no usable size does not drag the account estimate down.
  const positions = [100, 100, 100, 0, 200].map(position_size => ({ position_size }));
  expect(RevengeRule.estimateAccountSize(positions)).toBeNull();
  expect(RevengeRule.estimateAccountSize([...positions, { position_size: 100 }])).toBe(2000);
});

test.each([['long', 97], ['short', 103]])('stop slippage for %s futures uses point value', async (side, exit_price) => {
  const service = require('../../src/services/overconfidenceAnalyticsService');
  expect(await service.analyzeStopLossAdherence({
    instrument_type: 'future', symbol: 'ESZ26', side, quantity: 2, entry_price: 100, exit_price
  }, 2)).toMatchObject({ additionalLoss: 100, heldPastStopLoss: true });
});

const V2 = require('../../src/services/behavioralAnalyticsServiceV2');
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

test('historical indicator windows stop at entry and use epoch seconds', async () => {
  const entry = new Date('2026-01-08T15:00:00Z');
  const time = entry.getTime() / 1000;
  jest.spyOn(Profile, 'getSupportResistanceSafe').mockResolvedValue(null);
  const indicator = jest.spyOn(Profile, 'getTechnicalIndicatorSafe').mockResolvedValue({ rsi: [75] });
  const signals = await Profile.analyzeTechnicalPatterns([{ symbol: 'ABC', side: 'long', entry_time: entry }]);
  expect(indicator).toHaveBeenCalledWith('ABC', '5', time - 3600, time, 'rsi', { timeperiod: 14 });
  expect(signals.indicatorSignals).toEqual(['momentum_buy_overbought']);
});

test('V2 sizing and loss checks delegate to the shared revenge rule', async () => {
  const trades = Array.from({ length: 6 }, (_, id) => ({ id, quantity: 1, entry_price: id === 5 ? 200 : 100 }));
  expect(V2.estimateAccountSizeFromTrades(trades)).toBe(2000);
  expect(await V2.isSignificantLoss('u', { pnl: -60 }, trades, 'medium')).toBe(true);
  expect(await V2.isSignificantLoss('u', { pnl: 60 }, trades, 'medium')).toBe(false);
  expect(V2.calculateMonetaryPositionSize({ instrument_type: 'option', quantity: 2, entry_price: 4 })).toBe(800);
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
