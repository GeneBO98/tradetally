jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/models/StockSplit', () => ({
  create: jest.fn(),
  getSymbolsToCheck: jest.fn(),
  updateCheckLog: jest.fn(),
  markAllProcessed: jest.fn()
}));

jest.mock('../../src/services/splitPositions', () => ({ applyAll: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({
  getStockSplits: jest.fn()
}));
jest.mock('../../src/services/marketDataActivityService', () => ({
  getActiveUserIdArray: jest.fn().mockResolvedValue(['user-1'])
}));
const StockSplit = require('../../src/models/StockSplit');
const finnhub = require('../../src/utils/finnhub');
const stockSplitService = require('../../src/services/stockSplitService');
const splitPositions = require('../../src/services/splitPositions');

describe('stockSplitService Finnhub scheduling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    StockSplit.getSymbolsToCheck.mockResolvedValue(['AAPL']);
  });

  test('checks active users\' positions weekly and waits in the provider queue', async () => {
    finnhub.getStockSplits.mockResolvedValue([]);

    await stockSplitService.checkForStockSplits();

    expect(StockSplit.getSymbolsToCheck).toHaveBeenCalledWith(7 * 24, ['user-1']);
    expect(finnhub.getStockSplits).toHaveBeenCalledWith('AAPL', expect.any(String), expect.any(String), expect.objectContaining({
      priority: 9,
      background: true,
      maxQueueWaitMs: 5 * 60 * 1000
    }));
    expect(StockSplit.updateCheckLog).toHaveBeenCalledWith('AAPL', 0);
  });

  test('stops the run once the provider stays saturated instead of spinning through every symbol', async () => {
    StockSplit.getSymbolsToCheck.mockResolvedValue(['AAPL', 'MSFT', 'TSLA']);
    finnhub.getStockSplits
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce({ code: 'FINNHUB_SCHEDULER_SKIPPED', message: 'saturated' });

    await expect(stockSplitService.checkForStockSplits()).resolves.toMatchObject({
      checked: 1,
      skipped: 2
    });
    expect(finnhub.getStockSplits).toHaveBeenCalledTimes(2);
  });

  test('defers saturated split checks without marking the symbol checked', async () => {
    finnhub.getStockSplits.mockRejectedValue({
      code: 'FINNHUB_SCHEDULER_SKIPPED',
      message: 'provider capacity reserved for active requests'
    });

    await expect(stockSplitService.checkForStockSplits()).resolves.toMatchObject({
      checked: 0,
      splitsFound: 0,
      skipped: 1
    });

    expect(StockSplit.updateCheckLog).not.toHaveBeenCalled();
  });
});

test('recorded splits are applied even when no symbol is due for a check', async () => {
  StockSplit.getSymbolsToCheck.mockResolvedValue([]);
  splitPositions.applyAll.mockClear();
  await stockSplitService.checkForStockSplits();
  expect(splitPositions.applyAll).toHaveBeenCalledTimes(1);
  expect(StockSplit.markAllProcessed).toHaveBeenCalled();
});

test.each([[1, 4, 4], ['10', '1', 0.1]])('split %s to %s stores a per-share ratio', async (fromFactor, toFactor, ratio) => {
  await stockSplitService.processSplit('AAPL', { fromFactor, toFactor });
  expect(StockSplit.create).toHaveBeenCalledWith(expect.objectContaining({ ratio }));
});

test.each([[0, 1], [2, 0], [-1, -1], [1, Infinity]])('invalid factors %s to %s never reach storage', async (fromFactor, toFactor) => {
  StockSplit.create.mockClear();
  await expect(stockSplitService.processSplit('AAPL', { fromFactor, toFactor })).rejects.toThrow('Invalid stock split factors');
  expect(StockSplit.create).not.toHaveBeenCalled();
});
