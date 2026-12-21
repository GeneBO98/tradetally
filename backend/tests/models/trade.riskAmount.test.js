const Trade = require('../../src/models/Trade');
const contracts = require('../../../tests/fixtures/trading-calculation-contracts.json').r_value;

describe('Trade.calculateDefaultStopLossFromSettings', () => {
  it('does not store a nonpositive stop when dollar risk exceeds a long position value', () => {
    const example = contracts.unaffordable_dollar_stop_example;
    expect(Trade.calculateDefaultStopLossFromSettings(example.trade, {
      default_stop_loss_type: 'dollar',
      default_stop_loss_dollars: example.default_stop_loss_dollars
    })).toBe(example.expected_stop_loss);
  });

  it('rejects impossible default stop prices for new and updated trades', () => {
    expect(Trade.isValidStopForEntry(-92.93, 7.07, 'long')).toBe(false);
    expect(Trade.isValidStopForEntry(0, 7.07, 'long')).toBe(false);
    expect(Trade.isValidStopForEntry(8, 7.07, 'long')).toBe(false);
    expect(Trade.isValidStopForEntry(8, 7.07, 'short')).toBe(true);
  });
});

describe('Trade.calculateRiskAmount', () => {
  it('calculates stock risk for long trades', () => {
    expect(Trade.calculateRiskAmount(100, 95, 10, 'long')).toBe(50);
  });

  it('calculates option risk using contract size', () => {
    expect(Trade.calculateRiskAmount(2.5, 2.0, 3, 'long', 'option', 100)).toBe(150);
  });

  it('calculates futures risk using stored point value', () => {
    expect(Trade.calculateRiskAmount(6000, 5998, 2, 'long', 'future', null, 5, 'MESH6')).toBe(20);
  });

  it('falls back to futures symbol lookup when point value is missing', () => {
    expect(Trade.calculateRiskAmount(22000, 21995, 1, 'long', 'future', null, null, 'MNQH6')).toBe(10);
  });

  it('treats futures-shaped symbols as futures even when legacy rows say stock', () => {
    expect(Trade.calculateRiskAmount(22000, 21995, 1, 'long', 'stock', null, null, 'MNQH6')).toBe(10);
  });

  it('returns null when stop loss is on the wrong side of entry', () => {
    expect(Trade.calculateRiskAmount(100, 101, 10, 'long')).toBeNull();
    expect(Trade.calculateRiskAmount(100, 99, 10, 'short')).toBeNull();
  });
});

describe('Trade.calculateRValue', () => {
  it('keeps legacy gross price R behavior when quantity is not provided', () => {
    expect(Trade.calculateRValue(100, 95, 110, 'long')).toBe(2);
  });

  it('calculates net stock R when quantity, commission, and fees are provided', () => {
    expect(Trade.calculateRValue(100, 95, 110, 'long', {
      quantity: 10,
      commission: 2,
      fees: 1
    })).toBe(1.94);
  });

  it('calculates net option R using contract size', () => {
    expect(Trade.calculateRValue(2.5, 2.0, 3.0, 'long', {
      quantity: 2,
      commission: 4,
      fees: 1,
      instrumentType: 'option',
      contractSize: 100
    })).toBe(0.95);
  });

  it('uses futures symbol multipliers for net R on legacy stock-typed futures rows', () => {
    expect(Trade.calculateRValue(22000, 21995, 22010, 'long', {
      quantity: 1,
      commission: 0,
      fees: 0,
      instrumentType: 'stock',
      symbol: 'MNQH6'
    })).toBe(2);
  });
});

describe('entry defaults for creates and edits', () => {
  const trade = { symbol: 'XYZ', entry_price: '100', quantity: '2' };
  const settings = { default_stop_loss_type: 'lod', default_stop_loss_percent: '2.5' };
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['long', 95, 95], ['short', 105, 105], ['short', 99, 100.01], ['long', 101, 99.99],
    ['long', null, 97.5], ['short', null, 102.5], ['short', 'error', 102.5]
  ])('%s day extreme %s gives %s', async (side, price, expected) => {
    const fetch = jest.spyOn(Trade, side === 'long' ? 'getLowOfDayAtEntry' : 'getHighOfDayAtEntry');
    if (price === 'error') fetch.mockRejectedValue(new Error('no quote'));
    else fetch.mockResolvedValue(price);
    expect(await Trade.resolveDefaultStop({ ...trade, side }, settings, 1)).toBe(expected);
  });

  test.each([
    [{ side: 'short' }, 150], [{ side: 'short', instrument_type: 'option', contract_size: 10 }, 105],
    [{ side: 'long', instrument_type: 'future', symbol: 'MES' }, 90],
    [{ side: 'long', instrument_type: 'future', symbol: 'ESZ26' }, 99],
    [{ side: 'long', instrument_type: 'future', symbol: 'UNKNOWN' }, null]
  ])('fixed $100 risk for %j', async (fields, expected) => {
    expect(await Trade.resolveDefaultStop({ ...trade, ...fields }, {
      default_stop_loss_type: 'dollar', default_stop_loss_dollars: '100'
    }, 1)).toBe(expected);
  });
});

describe('historical candle boundaries', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([['2026-01-09T00:30:00Z', '2026-01-08T09:00:00Z'], ['2026-07-08T14:30:00Z', '2026-07-08T08:00:00Z']])(
    'only completed same-session bars set stops at %s', async (entry, start) => {
      const end = Date.parse(entry) / 1000;
      const first = Date.parse(start) / 1000;
      const fetch = jest.spyOn(require('../../src/utils/priceFallbackManager'), 'getCandlesWithFallback')
        .mockResolvedValue({ data: [
          { time: first - 300, low: 1, high: 1000 }, { time: first, low: '95', high: '105' },
          { time: end - 300, low: 96, high: 106 }, { time: end - 60, low: 5, high: 500 }
        ] });
      expect(await Trade.getLowOfDayAtEntry('ABC', entry)).toBe(95);
      expect(await Trade.getHighOfDayAtEntry('ABC', entry)).toBe(106);
      expect(fetch.mock.calls[0].slice(0, 4)).toEqual(['ABC', '5', first, end]);
    });

  test('analysis uses second timestamps and a signed move with a valid entry', async () => {
    const feed = require('../../src/utils/finnhub');
    const cache = require('../../src/utils/cache');
    jest.spyOn(cache, 'get').mockResolvedValue(null);
    jest.spyOn(cache, 'set').mockResolvedValue();
    jest.spyOn(feed, 'isConfigured').mockReturnValue(true);
    const quote = jest.spyOn(feed, 'getCandles').mockResolvedValue(null);
    const trade = { symbol: 'ABC', entry_time: '2026-01-08T15:00Z', exit_time: '2026-01-08T15:30Z',
      entry_price: 100, exit_price: 93, quantity: 100, instrument_type: 'stock', side: 'short', hold_time_minutes: 30 };
    const start = Date.parse(trade.entry_time) / 1000;
    const end = start + 1800;
    await Trade.classifyTradeStrategyWithAnalysis(trade);
    expect(quote.mock.calls[0].slice(0, 4)).toEqual(['ABC', '60', start - 43200, end + 21600]);
    // An option's premium cannot be compared with its underlying's candles.
    await Trade.classifyTradeStrategyWithAnalysis({ ...trade, instrument_type: 'option' });
    expect(quote).toHaveBeenCalledTimes(1);
    expect(Trade.analyzeTradeCharacteristics({ trade }).priceMove).toBe(7);
    expect(Trade.analyzeTradeCharacteristics({ trade: { ...trade, entry_price: 0 } }).priceMove).toBeNull();
    const indicator = jest.spyOn(feed, 'getTechnicalIndicator').mockImplementation(async (_, interval, from, to, name) => {
      if (name === 'bbands' && interval === '60') throw new Error('422');
      return { from, to };
    });
    const result = await Trade.getTechnicalIndicators('ABC', start, end);
    expect(indicator).toHaveBeenCalled();
    expect(result.bbands).toEqual({ from: Date.parse('2025-12-09') / 1000, to: Date.parse('2026-01-11') / 1000 });
  });
});
