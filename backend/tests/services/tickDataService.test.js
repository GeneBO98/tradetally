jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
const ticks = require('../../src/services/tickDataService');
const { tick_window: sample } = require('../../../tests/fixtures/trading-calculation-contracts.json');

test('prices at entry and exit cannot use later ticks in the analysis window', async () => {
  const result = await ticks.performTickAnalysis(sample, sample, sample.entry_seconds * 1000, sample.exit_seconds * 1000);
  expect(result).toMatchObject({ ...sample.expected, pre_trade_ticks: 3, post_trade_ticks: 3,
    price_trend_before: 'up', price_trend_after: 'down', was_chasing_momentum: true });
  expect(result.volatility_before).toBeCloseTo(Math.sqrt(2 / 3));
});

test('no preceding tick leaves the event unpriced but preserves post-event statistics', async () => {
  expect(await ticks.performTickAnalysis(sample, sample, 95000, 96000)).toMatchObject({
    price_at_entry: null, price_at_exit: null, price_trend_before: 'unknown',
    pre_trade_ticks: 0, post_trade_ticks: 6, volume_after_avg: 35
  });
  expect(await ticks.performTickAnalysis(null)).toMatchObject({ entry_timing_score: 0 });
});

test('trend and timing handle flat and insufficient price histories', () => {
  expect(ticks.calculatePriceTrend([0, 1])).toBe('unknown');
  expect(ticks.calculatePriceTrend([100, 100.1])).toBe('sideways');
  expect(ticks.calculateEntryTimingScore([2, 2, 2], 2)).toBe(0.5);
  expect(ticks.detectTrendFighting([1, 3, 4, 3, 2], 2)).toBe(true);
});

test.each([
  { t: [100, 100], p: [11, 12] },
  { t: [100], p: [2.12345] },
  { t: [100], p: [2], v: [0.5] },
  { t: [100], p: [2], partial: true }
])('does not persist a lossy or incomplete window %#', async window => {
  expect(await ticks.storeTicks('ABC', '2026-01-01', window)).toBe(false);
});

test('an incomplete exit tape does not persist a final revenge-trade score', async () => {
  jest.spyOn(ticks, 'getTicksAroundTime').mockResolvedValueOnce(sample).mockResolvedValueOnce({ ...sample, partial: true });
  const store = jest.spyOn(ticks, 'storeTickAnalysis').mockResolvedValue();
  try {
    const result = await ticks.analyzeRevengeTradeTickData('me', 'trade', 'prior', 'XYZ', sample.entry_seconds * 1000, sample.exit_seconds * 1000);
    expect(result.partial).toBe(true);
    expect(store).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
  }
});
