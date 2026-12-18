jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));

jest.mock('../../src/utils/logger', () => ({
  logImport: jest.fn(),
  logError: jest.fn()
}));

jest.mock('../../src/utils/maeEstimator', () => ({
  isValidTradeForEstimation: jest.fn(() => true),
  calculateFromCandleData: jest.fn(),
  calculatePostExitFromCandleData: jest.fn()
}));

jest.mock('../../src/services/analyticsCache', () => ({
  invalidate: jest.fn().mockResolvedValue()
}));

jest.mock('../../src/services/tierService', () => ({
  isProUser: jest.fn().mockResolvedValue(true)
}));

jest.mock('../../src/utils/postExitWindow', () => ({
  resolvePostExitWindow: jest.fn().mockResolvedValue(null)
}));

const db = require('../../src/config/database');
const MAEEstimator = require('../../src/utils/maeEstimator');
const AnalyticsCache = require('../../src/services/analyticsCache');
const TierService = require('../../src/services/tierService');
const jobQueue = require('../../src/utils/jobQueue');

function makeTrade(index, entryTime) {
  return {
    id: `trade-${index}`,
    symbol: `SYM${index}`,
    entry_time: entryTime,
    exit_time: new Date(new Date(entryTime).getTime() + 10 * 60000).toISOString(),
    entry_price: '100',
    exit_price: '105',
    side: 'long',
    pnl: '50',
    quantity: '10',
    instrument_type: 'stock',
    mae: null,
    mfe: null
  };
}

describe('jobQueue processMAERecalc pagination and poison-pill protection', () => {
  let addJobSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    TierService.isProUser.mockResolvedValue(true);
    MAEEstimator.isValidTradeForEstimation.mockReturnValue(true);
    addJobSpy = jest.spyOn(jobQueue, 'addJob').mockResolvedValue('next-job-id');
  });

  afterEach(() => {
    addJobSpy.mockRestore();
  });

  test('advances past a full batch of skipped trades with a keyset cursor instead of halting', async () => {
    const page = [
      makeTrade(1, '2026-10-10T15:00:00Z'),
      makeTrade(2, '2026-10-09T15:00:00Z')
    ];
    db.query
      .mockResolvedValueOnce({ rows: page })
      .mockResolvedValueOnce({ rows: [{ n: 12 }] });
    MAEEstimator.calculateFromCandleData.mockRejectedValue(new Error('No candle data'));

    const res = await jobQueue.processMAERecalc({
      userId: 'user-1',
      maxTrades: 2,
      batchSize: 5
    });

    expect(res.message).toBe('MAE recalc completed: 0 updated, 2 skipped');
    expect(db.query.mock.calls[0][0]).toContain('exit_time > entry_time');
    expect(db.query.mock.calls[0][0]).toContain('ORDER BY entry_time DESC, id DESC');
    expect(addJobSpy).toHaveBeenCalledWith(
      'mae_recalc',
      expect.objectContaining({
        userId: 'user-1',
        cursorEntryTime: '2026-10-09T15:00:00Z',
        cursorId: 'trade-2',
        batchesRun: 1,
        consecutiveEmptyBatches: 1
      }),
      4,
      'user-1'
    );
  });

  test('stops re-enqueueing once consecutiveEmptyBatches hits maxEmptyBatches', async () => {
    const page = [
      makeTrade(1, '2026-10-08T15:00:00Z'),
      makeTrade(2, '2026-10-07T15:00:00Z')
    ];
    db.query.mockResolvedValueOnce({ rows: page });
    MAEEstimator.calculateFromCandleData.mockRejectedValue(new Error('No candle data'));

    await jobQueue.processMAERecalc({
      userId: 'user-1',
      maxTrades: 2,
      batchSize: 5,
      cursorEntryTime: '2026-10-09T15:00:00Z',
      cursorId: 'trade-0',
      batchesRun: 3,
      consecutiveEmptyBatches: 3,
      maxEmptyBatches: 4
    });

    expect(db.query.mock.calls[0][0]).toContain('entry_time < $2 OR (entry_time = $2 AND id < $3)');
    expect(addJobSpy).not.toHaveBeenCalled();
  });

  test('resets consecutiveEmptyBatches to 0 when a later batch makes progress', async () => {
    const page = [
      makeTrade(1, '2026-10-06T15:00:00Z'),
      makeTrade(2, '2026-10-05T15:00:00Z')
    ];
    db.query
      .mockResolvedValueOnce({ rows: page })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ n: 5 }] });
    MAEEstimator.calculateFromCandleData
      .mockResolvedValueOnce({ mae: 12, mfe: 48 })
      .mockRejectedValueOnce(new Error('No candle data'));

    await jobQueue.processMAERecalc({
      userId: 'user-1',
      maxTrades: 2,
      batchSize: 5,
      batchesRun: 2,
      consecutiveEmptyBatches: 2
    });

    expect(AnalyticsCache.invalidate).toHaveBeenCalledWith('user-1');
    expect(addJobSpy).toHaveBeenCalledWith(
      'mae_recalc',
      expect.objectContaining({
        cursorEntryTime: '2026-10-05T15:00:00Z',
        cursorId: 'trade-2',
        batchesRun: 3,
        consecutiveEmptyBatches: 0
      }),
      4,
      'user-1'
    );
  });

  test('stops without querying remaining count when the page is shorter than limit', async () => {
    const page = [makeTrade(1, '2026-10-05T15:00:00Z')];
    db.query
      .mockResolvedValueOnce({ rows: page })
      .mockResolvedValueOnce({ rowCount: 1 });
    MAEEstimator.calculateFromCandleData.mockResolvedValueOnce({ mae: 5, mfe: 20 });

    await jobQueue.processMAERecalc({ userId: 'user-1', maxTrades: 5, batchSize: 5 });
    expect(addJobSpy).not.toHaveBeenCalled();
  });

  test('enqueueMAERecalc dedupes only root user sweeps and ignores cursor follow-ups', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    await jobQueue.enqueueMAERecalc('user-1');
    expect(db.query.mock.calls[0][0]).toContain("(data->>'cursorId') IS NULL");
    expect(db.query.mock.calls[0][0]).toContain("(data->>'importId') IS NULL");
    expect(addJobSpy).toHaveBeenCalledTimes(1);
  });
});
