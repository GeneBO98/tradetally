jest.mock('../../src/utils/databento', () => ({
  isConfigured: jest.fn(() => false),
  getFuturesCandles: jest.fn()
}));

jest.mock('../../src/utils/finnhub', () => ({
  getStockCandles: jest.fn()
}));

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

    expect(result).toEqual({ mae: 10, mfe: 120 });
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
