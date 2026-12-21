jest.mock('../../src/utils/databento', () => ({
  isConfigured: jest.fn(),
  getFuturesCandles: jest.fn()
}));

jest.mock('../../src/utils/finnhub', () => ({
  getCandles: jest.fn()
}));

jest.mock('../../src/utils/yahooFinance', () => ({
  isEnabled: jest.fn(),
  getContinuousSymbol: jest.fn(root => `${root}=F`),
  fetchCandles: jest.fn()
}));

const databento = require('../../src/utils/databento');
const finnhub = require('../../src/utils/finnhub');
const yahooFinance = require('../../src/utils/yahooFinance');
const MAEEstimator = require('../../src/utils/maeEstimator');

describe('MAEEstimator futures data provider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    yahooFinance.isEnabled.mockReturnValue(true);
  });

  test('uses Databento for futures MAE/MFE when configured', async () => {
    databento.isConfigured.mockReturnValue(true);
    databento.getFuturesCandles.mockResolvedValue([
      { time: Date.parse('2026-05-22T16:25:00Z') / 1000, high: 100.5, low: 99, close: 100 },
      { time: Date.parse('2026-05-22T16:26:00Z') / 1000, high: 103, low: 100, close: 102 }
    ]);

    const result = await MAEEstimator.calculateFromCandleData({
      symbol: 'ESM6',
      instrument_type: 'future',
      underlying_asset: 'ES',
      side: 'long',
      entry_price: 100,
      exit_price: 102,
      entry_time: '2026-05-22T16:25:00Z',
      exit_time: '2026-05-22T16:26:00Z',
      quantity: 2,
      point_value: 50,
      pnl: 200,
      commission: 0,
      fees: 0
    });

    expect(databento.getFuturesCandles).toHaveBeenCalledWith('ES', expect.any(Date), expect.any(Date), 'minute');
    expect(finnhub.getCandles).not.toHaveBeenCalled();
    expect(result.mae).toBe(100);
    expect(result.mfe).toBe(300);
  });

  test('uses Yahoo continuous candles when Databento is missing', async () => {
    databento.isConfigured.mockReturnValue(false);
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-05-22T16:24:00Z') / 1000, high: 200, low: 50, close: 100 },
      { time: Date.parse('2026-05-22T16:25:00Z') / 1000, open: 100, high: 101, low: 99, close: 100 },
      { time: Date.parse('2026-05-22T16:26:00Z') / 1000, open: 100, high: 103, low: 100, close: 102 },
      { time: Date.parse('2026-05-22T16:27:00Z') / 1000, high: 200, low: 50, close: 100 }
    ]);

    const result = await MAEEstimator.calculateFromCandleData({
      symbol: 'ESM6',
      instrument_type: 'future',
      underlying_asset: 'ES',
      side: 'long',
      entry_price: 100,
      exit_price: 102,
      entry_time: '2026-05-22T16:25:00Z',
      exit_time: '2026-05-22T16:26:00Z',
      quantity: 1,
      point_value: 50,
      pnl: 100,
      commission: 0,
      fees: 0
    });

    expect(yahooFinance.fetchCandles).toHaveBeenCalledWith(
      'ES=F', '2026-05-22T16:25:00Z', '2026-05-22T16:26:00Z', '1'
    );
    expect(finnhub.getCandles).not.toHaveBeenCalled();
    expect(result).toEqual({ mae: 50, mfe: 150 });
  });

  test('falls back to Yahoo when configured Databento cannot serve the trade', async () => {
    databento.isConfigured.mockReturnValue(true);
    databento.getFuturesCandles.mockRejectedValue(new Error('temporary Databento outage'));
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-05-22T16:25:00Z') / 1000, open: 100, high: 101, low: 99, close: 100 }
    ]);

    const candles = await MAEEstimator.getCandlesForExcursion({
      symbol: 'ESM6', instrument_type: 'future', underlying_asset: 'ES', entry_price: 100,
      entry_time: '2026-05-22T16:25:00Z'
    }, '2026-05-22T16:25:00Z', '2026-05-22T16:26:00Z');

    expect(yahooFinance.fetchCandles).toHaveBeenCalled();
    expect(candles).toEqual({ h: [101], l: [99], c: [100] });
  });

  test('rejects a Yahoo continuous contract that does not match the traded contract price', async () => {
    databento.isConfigured.mockReturnValue(false);
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-05-22T16:25:00Z') / 1000, open: 110, high: 111, low: 109, close: 110 }
    ]);

    await expect(MAEEstimator.getCandlesForExcursion({
      symbol: 'ESM6', instrument_type: 'future', underlying_asset: 'ES', entry_price: 100
    }, '2026-05-22T16:25:00Z', '2026-05-22T16:26:00Z')).rejects.toThrow(/differs.*10.0%/);
  });
});

test('inferred sizes include both costs, while excursions use only price movement', async () => {
  const trade = { symbol: 'MES', instrument_type: 'future', entry_time: '2026-02-01T13:00Z',
    exit_time: '2026-02-01T13:30Z', entry_price: 100, exit_price: 102, side: 'long', pnl: 17, commission: 2, fees: 1 };
  expect(MAEEstimator.resolveQuantity(trade)).toEqual({ quantity: 2, multiplier: 5 });
  const losing = { ...trade, side: 'short', pnl: -23 };
  expect(await MAEEstimator.estimateForTrades([trade, losing])).toEqual({ count: 2, avgMAE: '20.00', avgMFE: '16.00' });
  const candles = jest.spyOn(MAEEstimator, 'getCandlesForExcursion').mockResolvedValue([{ high: 104, low: 99, close: 102 }]);
  try {
    expect(await MAEEstimator.calculateFromCandleData(losing)).toEqual({ mae: 40, mfe: 10 });
  } finally {
    candles.mockRestore();
  }
});

test('daily Yahoo post-exit bars remain available without changing the held price check', async () => {
  yahooFinance.isEnabled.mockReturnValue(true);
  yahooFinance.effectiveResolution = () => 'D';
  yahooFinance.getYahooSymbol = symbol => symbol;
  yahooFinance.fetchCandles.mockResolvedValue([100, 102, 200].map((close, i) => ({
    time: Date.UTC(2025, 0, 6 + i) / 1000, open: close, high: close + 1, low: close - 1, close
  })));
  const trade = { symbol: 'XYZ', entry_price: 100, exit_price: 102, exit_time: '2025-01-07T16:00Z' };
  const bars = await MAEEstimator.getYahooStockCandles(trade, '2025-01-06T15:00Z', '2025-01-08T16:00Z');
  // 10:00 on the first day to 11:00 on the last: only the middle day was held whole.
  expect(bars.h).toEqual([100, 103, 200]);
});

describe('futures candles are matched to the contract that was traded', () => {
  const at = time => Date.parse(`2026-12-17T${time}Z`) / 1000;
  const bar = (time, low, high) => ({ time: at(time), open: low, high, low, close: high });
  const trade = { symbol: 'MNQH7', instrument_type: 'future', underlying_asset: 'MNQ', side: 'long', point_value: 2, quantity: 1,
    entry_price: 26550, exit_price: 26560, entry_time: '2026-12-17T15:00:10Z', exit_time: '2026-12-17T15:03:20Z', pnl: 20 };

  beforeEach(() => {
    jest.clearAllMocks();
    databento.isConfigured.mockReturnValue(true);
    yahooFinance.isEnabled.mockReturnValue(false);
  });

  test('a front month trading 300 points lower is shifted onto the fills', async () => {
    databento.getFuturesCandles.mockResolvedValue([
      bar('15:00:00', 26249, 26251), bar('15:01:00', 26240, 26252), bar('15:02:00', 26250, 26280), bar('15:03:00', 26259, 26261)
    ]);
    // 10 points against and 30 for, not 310 against and nothing for.
    const { mae, mfe } = await MAEEstimator.calculateFromCandleData(trade);
    expect(mae).toBeCloseTo(20);
    expect(mfe).toBeCloseTo(60);
  });

  test('a hold shorter than one bar uses that bar, not the whole day', async () => {
    databento.getFuturesCandles.mockResolvedValue([
      bar('09:00:00', 26100, 26200), bar('15:00:00', 26545, 26562), bar('20:00:00', 26900, 27000)
    ]);
    const short = { ...trade, exit_time: '2026-12-17T15:00:50Z' };
    expect(await MAEEstimator.calculateFromCandleData(short)).toEqual({ mae: 10, mfe: 24 });
  });

  test('candles that cannot contain both fills are refused', async () => {
    databento.getFuturesCandles.mockResolvedValue([
      bar('15:00:00', 26249, 26251), bar('15:02:00', 26250, 26280), bar('15:03:00', 26400, 26402)
    ]);
    await expect(MAEEstimator.calculateFromCandleData(trade)).rejects.toThrow();
    databento.getFuturesCandles.mockResolvedValue([bar('09:00:00', 26100, 26200)]);
    await expect(MAEEstimator.calculateFromCandleData(trade)).rejects.toThrow();
  });
});
