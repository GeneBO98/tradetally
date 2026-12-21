jest.mock('../../src/services/eightPillarsService', () => ({}));
jest.mock('../../src/services/fundamentalDataService', () => ({
  isCryptoSymbol: jest.fn()
}));
jest.mock('../../src/services/dcfValuationService', () => ({}));
jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));
jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn(async () => ({ display_currency: 'USD' }))
}));
jest.mock('../../src/utils/currencyConverter', () => ({ getDailyCrossRate: jest.fn() }));
jest.mock('../../src/services/holdingsService', () => ({
  refreshPrices: jest.fn(),
  refreshHoldingPrice: jest.fn(),
  getHolding: jest.fn(),
  getLots: jest.fn(),
  getDividendHistory: jest.fn(),
  createHolding: jest.fn(),
  addLot: jest.fn(),
  recordDividend: jest.fn()
}));
jest.mock('../../src/services/portfolioService', () => ({
  getOverview: jest.fn(),
  getPositions: jest.fn(),
  getPerformance: jest.fn(),
  getRebalancePlan: jest.fn(),
  getPreferences: jest.fn(),
  updatePreferences: jest.fn(),
  setTarget: jest.fn(),
  evaluateAlerts: jest.fn()
}));
jest.mock('../../src/services/retirementAffordabilityService', () => ({
  attach: jest.fn(async result => result)
}));
jest.mock('../../src/services/retirementService', () => ({
  get: jest.fn(),
  calculate: jest.fn(),
  savePlan: jest.fn(),
  deletePlan: jest.fn()
}));

const investmentsController = require('../../src/controllers/investments.controller');
const HoldingsService = require('../../src/services/holdingsService');
const PortfolioService = require('../../src/services/portfolioService');
const RetirementService = require('../../src/services/retirementService');
const User = require('../../src/models/User');
const currencyConverter = require('../../src/utils/currencyConverter');

function createMockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };
}

describe('investments portfolio controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('getPortfolioOverview returns overview and evaluates alerts', async () => {
    const req = {
      user: { id: 'user-1' },
      query: { accounts: 'acct-1', benchmark: 'qqq', period: '1Y' }
    };
    const res = createMockRes();

    PortfolioService.getOverview.mockResolvedValue({ totalValue: 1234, positionCount: 2 });
    PortfolioService.evaluateAlerts.mockResolvedValue([]);

    await investmentsController.getPortfolioOverview(req, res);

    expect(PortfolioService.getOverview).toHaveBeenCalledWith('user-1', {
      accounts: 'acct-1',
      benchmark: 'qqq',
      period: '1Y'
    });
    expect(PortfolioService.evaluateAlerts).toHaveBeenCalledWith('user-1', {
      accounts: 'acct-1',
      benchmark: 'qqq',
      period: '1Y'
    });
    expect(res.json).toHaveBeenCalledWith({ totalValue: 1234, positionCount: 2, display_currency: 'USD' });
  });

  test('getPortfolioSummary reshapes overview for legacy consumers', async () => {
    const req = {
      user: { id: 'user-2' },
      query: {}
    };
    const res = createMockRes();

    PortfolioService.getOverview.mockResolvedValue({
      positionCount: 3,
      totalValue: 5000,
      totalCostBasis: 4500,
      unrealizedPnL: 500,
      unrealizedPnLPercent: 11.11,
      totalDividends: 120,
      totalReturn: 620,
      allocation: [{ symbol: 'AAPL', value: 5000, percent: 100 }]
    });

    await investmentsController.getPortfolioSummary(req, res);

    expect(res.json).toHaveBeenCalledWith({
      holdingCount: 3,
      totalValue: 5000,
      totalCostBasis: 4500,
      unrealizedPnL: 500,
      unrealizedPnLPercent: 11.11,
      totalDividends: 120,
      totalReturn: 620,
      allocation: [{ symbol: 'AAPL', value: 5000, percent: 100 }],
      display_currency: 'USD'
    });
  });

  test('setPortfolioTarget upserts a target by symbol for any position', async () => {
    const req = { user: { id: 'user-9' }, body: { symbol: 'IAG', targetAllocationPercent: 25 } };
    const res = createMockRes();

    PortfolioService.setTarget.mockResolvedValue({ symbol: 'IAG', targetAllocationPercent: 25 });

    await investmentsController.setPortfolioTarget(req, res);

    expect(PortfolioService.setTarget).toHaveBeenCalledWith('user-9', 'IAG', 25);
    expect(res.json).toHaveBeenCalledWith({ symbol: 'IAG', targetAllocationPercent: 25 });
  });

  test('setPortfolioTarget rejects a missing symbol with 400', async () => {
    const req = { user: { id: 'user-9' }, body: { targetAllocationPercent: 25 } };
    const res = createMockRes();

    await investmentsController.setPortfolioTarget(req, res);

    expect(PortfolioService.setTarget).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('setPortfolioTarget maps validation errors to 400', async () => {
    const req = { user: { id: 'user-9' }, body: { symbol: 'IAG', targetAllocationPercent: 250 } };
    const res = createMockRes();

    PortfolioService.setTarget.mockRejectedValue(new Error('Target allocation must be between 0 and 100'));

    await investmentsController.setPortfolioTarget(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('refreshPrices returns count and triggers alert evaluation', async () => {
    const req = {
      user: { id: 'user-3' }
    };
    const res = createMockRes();

    HoldingsService.refreshPrices.mockResolvedValue([{ symbol: 'AAPL' }, { symbol: 'MSFT' }]);
    PortfolioService.evaluateAlerts.mockResolvedValue([]);

    await investmentsController.refreshPrices(req, res);

    expect(HoldingsService.refreshPrices).toHaveBeenCalledWith('user-3');
    expect(PortfolioService.evaluateAlerts).toHaveBeenCalledWith('user-3');
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: 'Refreshed 2 holdings',
      updated: 2
    });
  });

  test('getRetirementPlan returns an account-filtered preview', async () => {
    const req = { user: { id: 'user-4' }, query: { accounts: 'ira-1' } };
    const res = createMockRes();
    RetirementService.get.mockResolvedValue({ has_saved_plan: true });

    await investmentsController.getRetirementPlan(req, res);

    expect(RetirementService.get).toHaveBeenCalledWith('user-4', { accounts: 'ira-1' });
    expect(res.json).toHaveBeenCalledWith({ has_saved_plan: true });
  });

  test('saveRetirementPlan persists inputs and returns the all-account projection', async () => {
    const req = {
      user: { id: 'user-5' },
      query: { accounts: 'ignored-on-save' },
      body: { current_age: 40 }
    };
    const res = createMockRes();
    RetirementService.savePlan.mockResolvedValue({ current_age: 40 });
    RetirementService.calculate.mockResolvedValue({ projection: { scenarios: [] } });

    await investmentsController.saveRetirementPlan(req, res);

    expect(RetirementService.savePlan).toHaveBeenCalledWith('user-5', req.body);
    expect(RetirementService.calculate).toHaveBeenCalledWith(
      'user-5',
      { current_age: 40 }
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      has_saved_plan: true
    }));
  });

  test('deleteRetirementPlan resets only the current user plan', async () => {
    const req = { user: { id: 'user-6' } };
    const res = createMockRes();
    RetirementService.deletePlan.mockResolvedValue(true);

    await investmentsController.deleteRetirementPlan(req, res);

    expect(RetirementService.deletePlan).toHaveBeenCalledWith('user-6');
    expect(res.json).toHaveBeenCalledWith({ deleted: true });
  });
});


describe('portfolio explicit reporting dates', () => {
  beforeEach(() => jest.clearAllMocks());
  test('passes explicit calendar boundaries with the account filter', async () => {
    const res = createMockRes();
    const query = { period: 'last_month', start_date: '2026-08-01', end_date: '2026-08-31', accounts: 'acct-1' };
    PortfolioService.getPerformance.mockResolvedValue({ series: [] });
    await investmentsController.getPortfolioPerformance({ user: { id: 'owner' }, query }, res);
    expect(PortfolioService.getPerformance).toHaveBeenCalledWith('owner', expect.objectContaining(query));
  });
  test('rejects partial boundaries without requesting market data', async () => {
    const res = createMockRes();
    await investmentsController.getPortfolioPerformance({ user: { id: 'owner' }, query: { start_date: '2026-08-01' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(PortfolioService.getPerformance).not.toHaveBeenCalled();
  });
});

describe('portfolio amounts in a non-USD display currency', () => {
  const user = { id: 'user-eur' };

  beforeEach(() => {
    jest.clearAllMocks();
    User.getSettings.mockResolvedValue({ display_currency: 'EUR' });
    currencyConverter.getDailyCrossRate.mockResolvedValue(0.8);
    PortfolioService.evaluateAlerts.mockResolvedValue([]);
  });
  afterAll(() => User.getSettings.mockResolvedValue({ display_currency: 'USD' }));

  const send = async (handler, req = {}) => {
    const res = createMockRes();
    await handler({ user, query: {}, params: { id: 'h1' }, body: {}, ...req }, res);
    return res.json.mock.calls[0][0];
  };

  test('overview, positions, performance and rebalance are converted once', async () => {
    const overview = { totalValue: 1000, totalCostBasis: 500, unrealizedPnL: 500, unrealizedPnLPercent: 100,
      totalDividends: 10, totalReturn: 510, totalReturnPercent: 102, positionCount: 1,
      allocation: [{ symbol: 'AAPL', value: 1000, percent: 100 }] };
    PortfolioService.getOverview.mockResolvedValue(overview);
    expect(await send(investmentsController.getPortfolioOverview)).toEqual({
      totalValue: 800, totalCostBasis: 400, unrealizedPnL: 400, unrealizedPnLPercent: 100,
      totalDividends: 8, totalReturn: 408, totalReturnPercent: 102, positionCount: 1,
      allocation: [{ symbol: 'AAPL', value: 800, percent: 100 }], display_currency: 'EUR'
    });
    // The service result is shared with other callers and must stay in USD.
    expect(overview.totalValue).toBe(1000);
    expect((await send(investmentsController.getPortfolioSummary)).totalValue).toBe(800);

    const position = { symbol: 'AAPL', totalShares: 10, currentPrice: 100, currentValue: 1000, averageCostBasis: 50,
      totalCostBasis: 500, unrealizedPnL: 500, totalDividendsReceived: 10, dividendYieldOnCost: 2, point_value: 50, contract_size: 100 };
    PortfolioService.getPositions.mockResolvedValue([position]);
    expect((await send(investmentsController.getPortfolioPositions))[0]).toEqual({ symbol: 'AAPL', totalShares: 10,
      currentPrice: 80, currentValue: 800, averageCostBasis: 40, totalCostBasis: 400, unrealizedPnL: 400,
      totalDividendsReceived: 8, dividendYieldOnCost: 2, point_value: 50, contract_size: 100 });

    PortfolioService.getPerformance.mockResolvedValue({ metrics: { totalReturnPercent: 5, beta: 1 },
      series: [{ date: '2026-01-02', portfolioValue: 1000, benchmarkValue: 600, portfolioIndex: 100, benchmarkIndex: 100 }] });
    expect(await send(investmentsController.getPortfolioPerformance)).toMatchObject({ metrics: { totalReturnPercent: 5, beta: 1 },
      series: [{ portfolioValue: 800, benchmarkValue: 480, portfolioIndex: 100, benchmarkIndex: 100 }] });

    PortfolioService.getRebalancePlan.mockResolvedValue({ totalValue: 1000,
      positions: [{ ...position, targetValue: 1200, valueDelta: 200, shareDelta: 2, driftPercent: -3 }] });
    expect(await send(investmentsController.getPortfolioRebalance)).toMatchObject({ totalValue: 800,
      positions: [{ targetValue: 960, valueDelta: 160, shareDelta: 2, driftPercent: -3 }] });
  });

  test('holdings, lots and dividends are converted', async () => {
    HoldingsService.getHolding.mockResolvedValue({ totalShares: 10, averageCostBasis: 50, totalCostBasis: 500, currentPrice: 100,
      currentValue: 1000, unrealizedPnl: 500, unrealizedPnlPercent: 100, totalDividendsReceived: 10 });
    expect(await send(investmentsController.getHolding)).toMatchObject({ totalShares: 10, averageCostBasis: 40, totalCostBasis: 400,
      currentPrice: 80, currentValue: 800, unrealizedPnl: 400, unrealizedPnlPercent: 100, totalDividendsReceived: 8 });
    HoldingsService.getLots.mockResolvedValue([{ shares: 10, costPerShare: 50, totalCost: 500 }]);
    expect((await send(investmentsController.getLots))[0]).toEqual({ shares: 10, costPerShare: 40, totalCost: 400 });
    HoldingsService.getDividendHistory.mockResolvedValue([{ sharesHeld: 10, dividendPerShare: 1, totalAmount: 10, dripShares: 1, dripPrice: 100 }]);
    expect((await send(investmentsController.getDividends))[0])
      .toEqual({ sharesHeld: 10, dividendPerShare: 0.8, totalAmount: 8, dripShares: 1, dripPrice: 80 });
  });

  test('typed amounts are stored in USD and echoed back as typed', async () => {
    HoldingsService.addLot.mockImplementation(async (userId, id, data) => ({ ...data, totalCost: data.shares * data.costPerShare }));
    const lot = await send(investmentsController.addLot, { body: { shares: 10, costPerShare: 40 } });
    expect(HoldingsService.addLot).toHaveBeenCalledWith('user-eur', 'h1', expect.objectContaining({ shares: 10, costPerShare: 50 }));
    expect(lot).toMatchObject({ costPerShare: 40, totalCost: 400 });

    HoldingsService.createHolding.mockResolvedValue({});
    await send(investmentsController.createHolding, { body: { symbol: 'AAPL', shares: 10, costPerShare: 40 } });
    expect(HoldingsService.createHolding).toHaveBeenCalledWith('user-eur', expect.objectContaining({ costPerShare: 50 }));

    HoldingsService.recordDividend.mockResolvedValue({});
    await send(investmentsController.recordDividend, {
      body: { dividendPerShare: 0.8, sharesHeld: 10, paymentDate: '2026-03-02', isDrip: true, dripShares: 1, dripPrice: 80 }
    });
    expect(HoldingsService.recordDividend).toHaveBeenCalledWith('user-eur', 'h1',
      expect.objectContaining({ dividendPerShare: 1, sharesHeld: 10, dripShares: 1, dripPrice: 100 }));
  });

  test('a lot is not stored when the exchange rate is unavailable', async () => {
    currencyConverter.getDailyCrossRate.mockRejectedValue(new Error('offline'));
    const res = createMockRes();
    await investmentsController.addLot({ user, params: { id: 'h1' }, body: { shares: 10, costPerShare: 40 } }, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(HoldingsService.addLot).not.toHaveBeenCalled();
  });
});
