jest.mock('../../src/services/tierService', () => ({}));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/alphaVantage', () => ({}));
jest.mock('../../src/utils/databento', () => ({}));
jest.mock('../../src/services/replayDataService', () => ({}));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({ getDailyCrossRate: jest.fn() }));
jest.mock('axios', () => ({}));

const ChartService = require('../../src/services/chartService');
const User = require('../../src/models/User');
const converter = require('../../src/utils/currencyConverter');
const contracts = require('../../../tests/fixtures/trading-calculation-contracts.json');

describe('chart display currency contracts', () => {
  test.each(contracts.chart_currency_cases)('$id', async (fixture) => {
    User.getSettings.mockResolvedValue({ display_currency: fixture.display_currency });
    converter.getDailyCrossRate.mockImplementation(async (from) => {
      if (fixture.rates[from]) return fixture.rates[from];
      throw new Error('FX unavailable');
    });
    const before = JSON.stringify(fixture.chart_data);
    for (let request = 0; request < 2; request++) {
      const out = await ChartService.convertTradeChartForDisplay(
        { user: { id: 'user' } }, fixture.chart_data, fixture.source_currency
      );
      expect(out.candles[0].close).toBeCloseTo(fixture.expected.close);
      expect(out.candles[0].volume).toBe(fixture.expected.volume);
      expect(out.candles_currency).toBe(fixture.expected.candles_currency);
      expect(out.trade.effective_currency).toBe(fixture.expected.effective_currency);
      expect(out.trade.entryPrice).toBeCloseTo(fixture.expected.entry_price);
      if (fixture.expected.price_currency) {
        expect(out.trade.price_currency).toBe(fixture.expected.price_currency);
        expect(out.trade.native_prices.entry_price).toBe(fixture.expected.native_entry_price);
        expect(out.trade.pnl).toBeCloseTo(fixture.expected.pnl);
      }
      if (fixture.expected.native_original_stop != null) {
        expect(out.trade.native_prices.risk_level_history[0].old_value).toBeCloseTo(fixture.expected.native_original_stop);
      }
      expect(out.price_scale).toBe(fixture.expected.price_scale);
    }
    expect(JSON.stringify(fixture.chart_data)).toBe(before);
  });
});

test('daily split mismatch retries hourly data without mutating or converting the original twice', async () => {
  const basis = require('../../src/utils/stockPriceBasis');
  const source = require('../../src/utils/splitHourlyCandles');
  const trade = { symbol:'EXAMPLE', currency:'USD', instrumentType:'stock', entryPrice:20, exitPrice:22,
    entryTime:'2020-01-02T15:00:00Z',exitTime:'2020-01-10T15:00:00Z',quantity:5 };
  const input = { interval:'daily', trade, candles:[{time:1577977200,close:8200}] };
  const original = structuredClone(input);
  User.getSettings.mockResolvedValue({display_currency:'USD'});
  const retry = jest.spyOn(source,'hourlyWindow').mockResolvedValue([{time:1577977200,close:20}]);
  jest.spyOn(basis,'align').mockRejectedValueOnce(new Error('Split history does not match execution prices'))
    .mockImplementationOnce(async (record,bars) => ({trade:record,bars,scale:1,fills:[]}));
  try {
    const result = await ChartService.convertTradeChartForDisplay({user:{id:'test'}},input,'USD');
    expect(result.interval).toBe('1hour');
    expect(result.candles[0].close).toBe(20);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(input).toEqual(original);
  } finally {
    jest.restoreAllMocks();
  }
});
