// The full AI report must describe the same numbers as the Dashboard and the
// Performance page: closed trades only, USD-normalized, partial exits in
// total P&L (TradeQueries.getAnalytics), not a separate SQL aggregate.
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn().mockResolvedValue({})
}));
jest.mock('../../src/services/tierService', () => ({
  isProUser: jest.fn().mockResolvedValue(true),
  getUserTier: jest.fn().mockResolvedValue('pro'),
  isBillingEnabled: jest.fn().mockResolvedValue(false)
}));
jest.mock('../../src/utils/aiService', () => ({
  getUserSettings: jest.fn().mockResolvedValue({ provider: 'test' }),
  isProviderConfigured: jest.fn().mockReturnValue(true),
  generateResponse: jest.fn().mockResolvedValue('Recommendations')
}));
jest.mock('../../src/services/aiTraderContext', () => ({
  render: jest.fn().mockResolvedValue(''),
  focusGuidelines: jest.fn().mockReturnValue('')
}));

const aiService = require('../../src/utils/aiService');
const TradeQueries = require('../../src/services/tradeQueries');
const analyticsController = require('../../src/controllers/analytics.controller');

function summary(overrides = {}) {
  return {
    totalTrades: 4,
    winningTrades: 3,
    losingTrades: 1,
    breakevenTrades: 0,
    totalPnL: 740,
    totalNetPnL: 740,
    avgPnL: 160,
    avgWin: 280,
    avgLoss: -200,
    bestTrade: 500,
    worstTrade: -200,
    winRate: 75,
    winRateExcludingBreakeven: 75,
    profitFactor: 4.2,
    totalRValue: 0,
    maxDrawdown: -200,
    tradingDays: 5,
    ...overrides
  };
}

async function run(query) {
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await analyticsController.getRecommendations({ user: { id: `rec-${Math.random()}` }, query }, res, jest.fn());
  return { res, prompt: aiService.generateResponse.mock.calls.at(-1)[1] };
}

describe('getRecommendations metrics', () => {
  let analytics;
  afterEach(() => analytics.mockRestore());

  test('uses the Dashboard computation for the prompt metrics', async () => {
    analytics = jest.spyOn(TradeQueries, 'getAnalytics').mockResolvedValue({ summary: summary() });

    const { res, prompt } = await run({ startDate: '2026-03-02', endDate: '2026-03-06' });

    expect(res.status).not.toHaveBeenCalled();
    expect(analytics).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      startDate: '2026-03-02',
      endDate: '2026-03-06'
    }));
    expect(prompt).toContain('Total Trades: 4');
    expect(prompt).toContain('Win Rate: 75.00%');
    expect(prompt).toContain('Total P&L: $740.00');
    expect(prompt).toContain('Average Win: $280.00');
    expect(prompt).toContain('Average Loss: $-200.00');
    expect(prompt).toContain('Profit Factor: 4.20');
  });

  test('describes a no-loss profit factor instead of printing 999.99', async () => {
    analytics = jest.spyOn(TradeQueries, 'getAnalytics').mockResolvedValue({
      summary: summary({ losingTrades: 0, profitFactor: 999.99 })
    });

    const { prompt } = await run({});

    expect(prompt).toContain('Profit Factor: not defined (no losing trades)');
    expect(prompt).not.toContain('999.99');
  });
});
