jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({ getDailyCrossRate: jest.fn() }));

const investmentsController = require('../../src/controllers/investments.controller');
const DCFValuationService = require('../../src/services/dcfValuationService');
const User = require('../../src/models/User');
const currencyConverter = require('../../src/utils/currencyConverter');

describe('DCF calculate endpoint', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(DCFValuationService, 'getHistoricalMetrics').mockResolvedValue({
      trading_currency: 'USD', current_fcf: 120, current_revenue: 1000, current_net_income: 100,
      shares_outstanding: 100, current_price: 10
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const calculate = async (displayCurrency) => {
    User.getSettings.mockResolvedValue({ display_currency: displayCurrency });
    currencyConverter.getDailyCrossRate.mockResolvedValue(0.8);
    const scenario = {};
    for (const key of ['low', 'medium', 'high']) {
      Object.assign(scenario, {
        [`revenue_growth_${key}`]: 0.05, [`pe_${key}`]: 15, [`pfcf_${key}`]: 15, [`desired_return_${key}`]: 0.1
      });
    }
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await investmentsController.calculateDCF({
      user: { id: 'u1' }, params: { symbol: 'test' }, body: { ...scenario, projection_years: 5 }
    }, res);
    return res.json.mock.calls[0][0];
  };

  test('the yearly projection is in the same currency as the fair value', async () => {
    const usd = await calculate('USD');
    const eur = await calculate('EUR');

    expect(eur.currency).toBe('EUR');
    for (const key of ['low', 'medium', 'high']) {
      const projection = eur[`projection_${key}`];
      const total = projection.years.reduce((sum, item) => sum + item.present_value, 0)
        + projection.terminal_present_value;
      expect(total).toBeCloseTo(eur[`fair_value_${key}`], 8);
      expect(projection.years[0].cash_flow)
        .toBeCloseTo(usd[`projection_${key}`].years[0].cash_flow * 0.8, 10);
    }
  });
});
