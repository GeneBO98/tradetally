jest.mock('../../src/utils/databento', () => ({
  isConfigured: jest.fn(() => false),
  getFuturesCandles: jest.fn()
}));

jest.mock('../../src/utils/finnhub', () => ({
  getStockCandles: jest.fn()
}));

jest.mock('../../src/utils/cache', () => ({}));

jest.mock('../../src/utils/yahooFinance', () => ({
  isEnabled: jest.fn(() => true),
  getYahooSymbol: jest.fn(sym => sym.replace('.', '-').toUpperCase()),
  effectiveResolution: jest.fn(),
  fetchCandles: jest.fn()
}));

const finnhub = require('../../src/utils/finnhub');
const yahooFinance = require('../../src/utils/yahooFinance');
const MAEEstimator = require('../../src/utils/maeEstimator');

describe('MAEEstimator stock Yahoo Finance fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    yahooFinance.isEnabled.mockReturnValue(true);
    const provider = jest.requireActual('../../src/utils/yahooFinance');
    yahooFinance.effectiveResolution.mockImplementation(provider.effectiveResolution.bind(provider));
  });

  test('falls back to Yahoo intraday candles for recent stock trades when Finnhub fails', async () => {
    finnhub.getStockCandles.mockRejectedValue(new Error('No candle data available'));
    yahooFinance.effectiveResolution.mockReturnValue('1');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-12-10T14:29:00Z') / 1000, open: 100, high: 200, low: 50, close: 100 },
      { time: Date.parse('2026-12-10T14:30:00Z') / 1000, open: 100, high: 102, low: 98.5, close: 101 },
      { time: Date.parse('2026-12-10T14:31:00Z') / 1000, open: 101, high: 104, low: 100, close: 103 },
      { time: Date.parse('2026-12-10T14:35:00Z') / 1000, open: 103, high: 150, low: 80, close: 105 }
    ]);

    const result = await MAEEstimator.calculateFromCandleData({
      symbol: 'BRK.B',
      instrument_type: 'stock',
      side: 'long',
      entry_price: 100,
      exit_price: 103,
      entry_time: '2026-12-10T14:30:00Z',
      exit_time: '2026-12-10T14:31:00Z',
      quantity: 10,
      pnl: 30,
      commission: 0,
      fees: 0
    });

    expect(yahooFinance.getYahooSymbol).toHaveBeenCalledWith('BRK.B');
    expect(yahooFinance.fetchCandles).toHaveBeenCalledWith(
      'BRK-B', '2026-12-10T14:30:00Z', '2026-12-10T14:31:00Z', '1', { spanHoldingPeriod: true }
    );
    expect(result).toEqual({ mae: 15, mfe: 40 });
  });

  test('falls back to Yahoo daily candles for multi-day stock swings when Finnhub returns empty', async () => {
    finnhub.getStockCandles.mockResolvedValue([]);
    yahooFinance.effectiveResolution.mockReturnValue('D');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2025-09-29T13:30:00Z') / 1000, open: 200, high: 210, low: 190, close: 205 },
      { time: Date.parse('2025-09-30T13:30:00Z') / 1000, open: 240, high: 260, low: 235, close: 250 },
      { time: Date.parse('2025-10-15T13:30:00Z') / 1000, open: 250, high: 300, low: 245, close: 290 },
      { time: Date.parse('2025-10-20T13:30:00Z') / 1000, open: 290, high: 400, low: 100, close: 310 }
    ]);

    const result = await MAEEstimator.calculateFromCandleData({
      symbol: 'GOOGL',
      instrument_type: 'stock',
      side: 'long',
      entry_price: 240,
      exit_price: 290,
      entry_time: '2025-09-30T18:30:00Z',
      exit_time: '2025-10-15T19:00:00Z',
      quantity: 2,
      pnl: 100,
      commission: 0,
      fees: 0
    });

    // Bought 14:30 on the first day and sold 15:00 on the last, so neither day's
    // full range was held. The exit at 290 is the best proven price.
    expect(result).toEqual({ mae: 0, mfe: 100 });
  });

  test('refuses to fabricate intraday (<24h) stock MAE/MFE from daily Yahoo candles', async () => {
    finnhub.getStockCandles.mockRejectedValue(new Error('No candle data available'));
    yahooFinance.effectiveResolution.mockReturnValue('D');

    await expect(MAEEstimator.calculateFromCandleData({
      symbol: 'AAPL',
      instrument_type: 'stock',
      side: 'long',
      entry_price: 200,
      exit_price: 202,
      entry_time: '2024-12-31T15:00:00Z',
      exit_time: '2024-12-31T15:10:00Z',
      quantity: 10,
      pnl: 20,
      commission: 0,
      fees: 0
    })).rejects.toThrow(/intraday candles are unavailable/i);
    expect(yahooFinance.fetchCandles).not.toHaveBeenCalled();
  });

  test.each([
    [100, 10, /60m candles are too coarse for sub-hour trade/],
    [100, 45, /60m candles are too coarse for sub-hour trade/],
    [731, 90, /intraday candles are unavailable/]
  ])('rejects coarse bars at age %i days for a %i-minute hold before fetching', async (age, minutes, error) => {
    const start = Date.now() - age * 86400000;
    await expect(MAEEstimator.getYahooStockCandles({ symbol: 'AAPL' }, start, start + minutes * 60000))
      .rejects.toThrow(error);
    expect(yahooFinance.fetchCandles).not.toHaveBeenCalled();
  });

  test('rejects 15m bars for a 5-minute trade', async () => {
    yahooFinance.effectiveResolution.mockReturnValue('15');
    await expect(MAEEstimator.getYahooStockCandles(
      { symbol: 'AAPL' }, '2026-12-10T14:30:00Z', '2026-12-10T14:35:00Z'
    )).rejects.toThrow(/15m candles are too coarse for short trade/);
    expect(yahooFinance.fetchCandles).not.toHaveBeenCalled();
  });

  test.each([[100, 90, '60'], [100, 60, '60'], [45, 2, '5']])(
    'allows age %i days and %i-minute hold at %sm resolution', async (age, minutes, resolution) => {
      const start = Date.now() - age * 86400000;
      const end = start + minutes * 60000;
      yahooFinance.fetchCandles.mockResolvedValue([
        { time: Math.floor(start / 1000), open: 100, high: 104, low: 98, close: 101 }
      ]);
      await expect(MAEEstimator.getYahooStockCandles({ symbol: 'AAPL', entry_price: 100, exit_price: 101 }, start, end))
        .resolves.toEqual({ h: [104], l: [98], c: [101] });
      expect(yahooFinance.fetchCandles).toHaveBeenCalledWith('AAPL', start, end, resolution, { spanHoldingPeriod: true });
    }
  );

  test.each([25, 0])('rejects a mid-hold split even when entry matches (final close %i)', async close => {
    yahooFinance.effectiveResolution.mockReturnValue('D');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2022-01-12T14:30:00Z') / 1000, open: 100, high: 101, low: 98, close: 99 },
      { time: Date.parse('2022-02-08T14:30:00Z') / 1000, open: 26, high: 27, low: 24, close }
    ]);
    await expect(MAEEstimator.getYahooStockCandles(
      { symbol: 'TQQQ', entry_price: 100, exit_price: 102.5 }, '2022-01-12T15:00:00Z', '2022-02-08T20:00:00Z'
    )).rejects.toThrow(/TQQQ exit price.*possible split/);
  });

  test('accepts exactly 50% divergence and ignores moves after exit when checking the exit price', async () => {
    yahooFinance.effectiveResolution.mockReturnValue('1');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-12-10T14:30:00Z') / 1000, open: 100, high: 101, low: 50, close: 50 },
      { time: Date.parse('2026-12-10T14:32:00Z') / 1000, open: 50, high: 50, low: 40, close: 40 }
    ]);
    await expect(MAEEstimator.getYahooStockCandles(
      { symbol: 'AAPL', entry_price: 100, exit_price: 100, exit_time: '2026-12-10T14:31:00Z' },
      '2026-12-10T14:30:00Z', '2026-12-10T14:33:00Z'
    )).resolves.toMatchObject({ c: [50, 40] });
  });

  test('rejects a post-exit window with no candles during the hold', async () => {
    yahooFinance.effectiveResolution.mockReturnValue('1');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2026-12-10T14:32:00Z') / 1000, open: 100, high: 101, low: 99, close: 100 }
    ]);
    await expect(MAEEstimator.getYahooStockCandles(
      { symbol: 'AAPL', entry_price: 100, exit_price: 100, exit_time: '2026-12-10T14:31:00Z' },
      '2026-12-10T14:30:00Z', '2026-12-10T14:33:00Z'
    )).rejects.toThrow(/No Yahoo Finance candles within the trade window/);
  });

  test('rejects split-mismatched Yahoo stock candles (>50% away from entry price)', async () => {
    finnhub.getStockCandles.mockRejectedValue(new Error('No candle data available'));
    yahooFinance.effectiveResolution.mockReturnValue('D');
    yahooFinance.fetchCandles.mockResolvedValue([
      { time: Date.parse('2025-01-10T14:30:00Z') / 1000, open: 100, high: 110, low: 90, close: 105 }
    ]);

    await expect(MAEEstimator.calculateFromCandleData({
      symbol: 'SLGB',
      instrument_type: 'stock',
      side: 'long',
      entry_price: 3.5,
      exit_price: 4.0,
      entry_time: '2025-01-10T14:30:00Z',
      exit_time: '2025-01-15T14:30:00Z',
      quantity: 100,
      pnl: 50,
      commission: 0,
      fees: 0
    })).rejects.toThrow(/differs from SLGB entry price/i);
  });
});

describe('primary stock excursion price scale', () => {
  const trade = {
    symbol: 'TEST', instrument_type: 'stock', side: 'long', entry_price: 6, exit_price: 6.25,
    entry_time: '2021-12-23T13:37:00Z', exit_time: '2022-01-05T18:12:00Z', quantity: 100
  };
  const bar = (day, price) => ({
    time: Date.parse(day) / 1000, open: price, high: price + 1, low: price - 1, close: price
  });

  beforeEach(() => {
    jest.resetAllMocks();
    yahooFinance.isEnabled.mockReturnValue(false);
  });

  test.each(['long', 'short'])('rejects split-adjusted prices for %s positions', async side => {
    finnhub.getStockCandles.mockResolvedValue([bar('2021-12-23', 750), bar('2022-01-05', 780)]);
    await expect(MAEEstimator.calculateFromCandleData({ ...trade, side })).rejects.toThrow(/possible split/);
  });

  test('requests a trailing week but excludes prices after the daily window', async () => {
    finnhub.getStockCandles.mockResolvedValue([
      bar('2021-12-23', 6), bar('2022-01-05', 6.25), bar('2022-01-06', 170)
    ]);
    await expect(MAEEstimator.calculateFromCandleData(trade)).resolves.toEqual({ mae: 100, mfe: 100 });
    expect(finnhub.getStockCandles).toHaveBeenCalledWith('TEST', 'D',
      Date.parse('2021-12-23') / 1000, Date.parse(trade.exit_time) / 1000 + 7 * 86400);
  });

  test('rejects a contaminated final opening even if the exit close matches', async () => {
    finnhub.getStockCandles.mockResolvedValue([
      bar('2021-12-23', 6), { ...bar('2022-01-05', 6.25), open: 170, high: 170 }
    ]);
    await expect(MAEEstimator.calculateFromCandleData(trade)).rejects.toThrow(/final daily opening/);
  });

  test('rejects two-to-one adjustments just inside the individual endpoint tolerance', async () => {
    finnhub.getStockCandles.mockResolvedValue([bar('2021-12-23', 38.565), bar('2022-01-05', 20.685)]);
    await expect(MAEEstimator.calculateFromCandleData({ ...trade, entry_price: 69.155887, exit_price: 41.15 }))
      .rejects.toThrow(/possible split/);
  });

  test('rejects mismatched exit prices in column-format data', async () => {
    finnhub.getStockCandles.mockResolvedValue({ o: [6, 600], h: [7, 610], l: [5, 590], c: [6, 600] });
    await expect(MAEEstimator.calculateFromCandleData(trade)).rejects.toThrow(/exit price/);
  });

  test('falls back to matching prices instead of persisting a bad extreme', async () => {
    finnhub.getStockCandles.mockResolvedValue([bar('2021-12-23', 750)]);
    yahooFinance.isEnabled.mockReturnValue(true);
    yahooFinance.getYahooSymbol.mockReturnValue('TEST');
    yahooFinance.effectiveResolution.mockReturnValue('D');
    yahooFinance.fetchCandles.mockResolvedValue([bar('2021-12-23', 6), bar('2022-01-05', 6.25)]);
    await expect(MAEEstimator.calculateFromCandleData(trade)).resolves.toEqual({ mae: 100, mfe: 100 });
  });

  test('bounds intraday provider data to the position and compares exit only during the hold', async () => {
    const position = { ...trade, exit_time: '2021-12-23T13:39:00Z' };
    finnhub.getStockCandles.mockResolvedValue([
      bar('2021-12-23T11:00:00Z', 100), bar(trade.entry_time, 6),
      bar(position.exit_time, 6.25), bar('2021-12-23T13:40:00Z', 10)
    ]);
    await expect(MAEEstimator.calculateFromCandleData(position)).resolves.toEqual({ mae: 100, mfe: 125 });
    await expect(MAEEstimator.calculatePostExitFromCandleData(position, '2021-12-23T13:40:00Z'))
      .resolves.toEqual({ post_exit_mae: 100, post_exit_mfe: 500 });
  });
});

describe('excursions only use prices the position could have seen', () => {
  const day = (date, open, high, low, close) => ({ time: Date.parse(date) / 1000, open, high, low, close });
  const held = { symbol: 'TEST', instrument_type: 'stock', side: 'long', entry_price: 100, exit_price: 104, quantity: 10,
    entry_time: '2026-03-02T19:00:00Z', exit_time: '2026-03-13T15:00:00Z' };
  const bars = [day('2026-03-02', 99, 108, 92, 101), day('2026-03-03', 101, 106, 97, 103), day('2026-03-13', 103, 115, 90, 95)];

  beforeEach(() => {
    jest.resetAllMocks();
    yahooFinance.isEnabled.mockReturnValue(false);
    finnhub.getStockCandles.mockResolvedValue(bars);
  });

  test('entry and exit days contribute their close and open, not their full range', async () => {
    expect(await MAEEstimator.calculateFromCandleData(held)).toEqual({ mae: 30, mfe: 60 });
    expect(await MAEEstimator.calculateFromCandleData({ ...held, side: 'short' })).toEqual({ mae: 60, mfe: 30 });
  });

  test('a date without a time keeps the whole day', async () => {
    const dated = { ...held, entry_time: '2026-03-02T00:00:00Z', exit_time: '2026-03-13T00:00:00Z' };
    expect(await MAEEstimator.calculateFromCandleData(dated)).toEqual({ mae: 100, mfe: 150 });
  });

  test('a fill beyond every bar still counts, so MFE is never below the realized gain', async () => {
    expect((await MAEEstimator.calculateFromCandleData({ ...held, exit_price: 110 })).mfe).toBe(100);
    expect((await MAEEstimator.calculateFromCandleData({ ...held, exit_price: 94 })).mae).toBe(60);
  });

  test('an option is refused instead of being measured on its underlying', async () => {
    await expect(MAEEstimator.calculateFromCandleData({ ...held, instrument_type: 'option', contract_size: 100 })).rejects.toThrow();
    expect(finnhub.getStockCandles).not.toHaveBeenCalled();
  });
});
