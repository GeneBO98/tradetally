jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/alphaVantage', () => ({}));
jest.mock('../../src/utils/historicalPriceCache', () => ({}));
jest.mock('../../src/services/holdingsService', () => ({}));
jest.mock('../../src/services/notificationService', () => ({}));
const PortfolioService = require('../../src/services/portfolioService');
afterEach(() => jest.restoreAllMocks());

test('explicit date bounds override rolling periods for benchmark and position data', async () => {
  jest.spyOn(PortfolioService, 'getPreferences').mockResolvedValue({ defaultBenchmarkSymbol: 'SPY' });
  jest.spyOn(PortfolioService, '_getPositionComponents').mockResolvedValue([]);
  const benchmark = jest.spyOn(PortfolioService, '_getDailySeries').mockResolvedValue([]);
  const positions = jest.spyOn(PortfolioService, '_getPriceSeriesMap').mockResolvedValue(new Map());
  const result = await PortfolioService._getPerformance('owner', { accounts: 'acct-1', period: '1Y', start_date: '2026-08-01', end_date: '2026-08-31' });
  expect(benchmark).toHaveBeenCalledWith('SPY', '2026-08-01', '2026-08-31', 'owner');
  expect(positions).toHaveBeenCalledWith([], '2026-08-01', '2026-08-31', 'owner');
  expect(PortfolioService._getPositionComponents).toHaveBeenCalledWith('owner', ['acct-1']);
  expect(result.startDate).toBe('2026-08-01');
  expect(result.endDate).toBe('2026-08-31');
});

test('different explicit months do not share an in-flight performance cache entry', async () => {
  const performance = jest.spyOn(PortfolioService, '_getPerformance').mockImplementation(async (_user, options) => options.start_date);
  const [august, september] = await Promise.all([
    PortfolioService.getPerformance('owner-cache', { period: 'last_month', start_date: '2026-08-01', end_date: '2026-08-31' }),
    PortfolioService.getPerformance('owner-cache', { period: 'last_month', start_date: '2026-09-01', end_date: '2026-09-30' })
  ]);
  expect(august).toBe('2026-08-01');
  expect(september).toBe('2026-09-01');
  expect(performance).toHaveBeenCalledTimes(2);
});

test('completed month totals exclude candles outside both boundaries', async () => {
  jest.spyOn(PortfolioService, 'getPreferences').mockResolvedValue({ defaultBenchmarkSymbol: 'SPY' });
  jest.spyOn(PortfolioService, '_getPositionComponents').mockResolvedValue([
    { symbol: 'AAPL', shares: 1, valueMultiplier: 1, effectiveDate: '2026-01-01' }
  ]);
  const candles = [
    ['2026-07-31', 50], ['2026-08-01', 100], ['2026-08-31', 110], ['2026-09-01', 200]
  ].map(([date, close]) => ({ time: new Date(`${date}T00:00:00Z`).getTime() / 1000, close }));
  jest.spyOn(PortfolioService, '_getDailySeries').mockResolvedValue(candles);
  jest.spyOn(PortfolioService, '_getPriceSeriesMap').mockResolvedValue(new Map([['AAPL', candles]]));
  const result = await PortfolioService._getPerformance('owner', { start_date: '2026-08-01', end_date: '2026-08-31' });
  expect(result.series.map(point => point.date)).toEqual(['2026-08-01', '2026-08-31']);
  expect(result.metrics.totalReturnPercent).toBe(10);
});

const db = require('../../src/config/database');

test('compound two daily returns at full precision and align beta by day', async () => {
  const candles = prices => prices.map((close, i) => ({ time: Date.UTC(2026, 7, 3 + i) / 1000, close }));
  jest.spyOn(PortfolioService, 'getPreferences').mockResolvedValue({ defaultBenchmarkSymbol: 'SPY' });
  jest.spyOn(PortfolioService, '_getPositionComponents').mockResolvedValue([
    { symbol: 'ABC', shares: 1, valueMultiplier: 1, effectiveDate: '2026-08-03' }
  ]);
  jest.spyOn(PortfolioService, '_getDailySeries').mockResolvedValue(candles([100, 101, 99.99]));
  jest.spyOn(PortfolioService, '_getPriceSeriesMap').mockResolvedValue(new Map([
    ['ABC', candles([100, 102, 99.96])]
  ]));
  const { metrics } = await PortfolioService._getPerformance('owner', { start_date: '2026-08-03', end_date: '2026-08-05' });
  // Portfolio +2% then -2%, benchmark +1% then -1%. Two intervals per three prices.
  expect(metrics).toMatchObject({ totalReturnPercent: -0.04, benchmarkReturnPercent: -0.01,
    beta: 2, maxDrawdownPercent: 2, volatilityPercent: 44.9, benchmarkVolatilityPercent: 22.45 });
  expect(metrics.annualizedReturnPercent).toBeCloseTo((0.9996 ** 126 - 1) * 100, 2);
  expect(metrics.benchmarkAnnualizedReturnPercent).toBeCloseTo((0.9999 ** 126 - 1) * 100, 2);
  expect(metrics.sharpeRatio).toBeCloseTo((0.9996 ** 126 - 1) / Math.sqrt(0.0008 * 252), 3);
});

test('merged lots, dividend yields, contract values and rebalance units reconcile', async () => {
  const lot = { symbol: 'ABC', totalShares: 10, totalCostBasis: 100, totalDividendsReceived: 0,
    source: 'manual', lotCount: 1, targetAllocationPercent: null };
  jest.spyOn(PortfolioService, '_getManualPositions').mockResolvedValue([lot]);
  jest.spyOn(PortfolioService, '_getTradePositions').mockResolvedValue([
    { ...lot, source: 'trades', totalCostBasis: 200 },
    { ...lot, source: 'trades', symbol: 'XYZ', instrumentType: 'option',
      contractSize: 100, totalShares: 2, totalCostBasis: 300 }
  ]);
  jest.spyOn(PortfolioService, '_getTradeDividendsBySymbol').mockResolvedValue({ ABC: { totalAmount: 15 } });
  jest.spyOn(PortfolioService, '_getTargetsBySymbol').mockResolvedValue(new Map([['ABC', 75], ['XYZ', 25]]));
  db.query.mockResolvedValueOnce({ rows: [
    { symbol: 'ABC', current_price: '20', last_updated: new Date() },
    { symbol: 'XYZ', current_price: '2', last_updated: new Date() }
  ] });
  const positions = await PortfolioService._getPositions('owner');
  expect(positions[0]).toMatchObject({ symbol: 'ABC', totalShares: 20, averageCostBasis: 15,
    currentValue: 400, allocationPercent: 50, dividendYieldOnCost: 5, unrealizedPnLPercent: 33.33 });
  jest.spyOn(PortfolioService, 'getPositions').mockResolvedValue(positions);
  jest.spyOn(PortfolioService, 'getPreferences').mockResolvedValue({});
  expect(await PortfolioService.getOverview('owner')).toMatchObject({
    totalValue: 800, totalCostBasis: 600, unrealizedPnL: 200, totalReturn: 215,
    totalReturnPercent: 35.83, targetCoveragePercent: 100
  });
  const plan = await PortfolioService.getRebalancePlan('owner');
  expect(plan.positions.find(p => p.symbol === 'XYZ')).toMatchObject({ shareDelta: -1, valueDelta: -200, action: 'sell' });
  expect(plan.positions.find(p => p.symbol === 'ABC')).toMatchObject({ shareDelta: 10, valueDelta: 200, action: 'buy' });
});

test('missing prices do not create losses or generate orders against an incomplete portfolio', async () => {
  const positions = [{ currentValue: null, totalCostBasis: 300, targetAllocationPercent: 30 },
    { currentPrice: 50, currentValue: 500, totalCostBasis: 400, targetAllocationPercent: 70 }];
  jest.spyOn(PortfolioService, 'getPositions').mockResolvedValue(positions);
  jest.spyOn(PortfolioService, 'getPreferences').mockResolvedValue({});
  expect(await PortfolioService.getOverview('owner')).toMatchObject({ unrealizedPnL: 100, unrealizedPnLPercent: 25 });
  expect((await PortfolioService.getRebalancePlan('owner')).positions.map(p => p.action)).toEqual(['hold', 'hold']);
  positions[1].currentValue = null;
  expect((await PortfolioService.getRebalancePlan('owner')).positions.map(p => p.normalizedTargetPercent)).toEqual([30, 70]);
});

test('historical snapshot values scale from the last observed index', async () => {
  db.query.mockResolvedValueOnce({ rows: [] });
  jest.spyOn(PortfolioService, 'getPerformance').mockResolvedValue({ series: [
    { date: '2026-08-03', portfolioIndex: 100 }, { date: '2026-08-04', portfolioIndex: 125 }
  ] });
  jest.spyOn(PortfolioService, 'getOverview').mockResolvedValue({ totalValue: 500 });
  const save = jest.spyOn(PortfolioService, '_upsertSnapshotRow').mockResolvedValue();
  expect((await PortfolioService.backfillSnapshotsForUser('owner')).snapshotsCreated).toBe(2);
  expect(save.mock.calls.map(call => call[3].totalValue)).toEqual([400, 500]);
});
