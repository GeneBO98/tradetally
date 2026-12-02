jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({
  isConfigured: jest.fn(),
  isFinnhub: true,
  getEarningsCalendar: jest.fn()
}));

const db = require('../../src/config/database');
const finnhub = require('../../src/utils/finnhub');
const scheduler = require('../../src/services/calendarFeedEarningsScheduler');

const { refreshEarningsWindow, normalizeEarningsRow } = scheduler;

let client;

beforeEach(() => {
  jest.clearAllMocks();
  finnhub.isFinnhub = true;
  finnhub.isConfigured.mockReturnValue(true);
  client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
  db.connect.mockResolvedValue(client);
  db.query.mockImplementation(async (sql) => {
    if (/FROM calendar_feeds/.test(sql)) return { rows: [{ '?column?': 1 }] };
    return { rows: [] };
  });
});

describe('normalizeEarningsRow', () => {
  test('normalizes symbol, session and numbers', () => {
    expect(normalizeEarningsRow({ symbol: 'aapl', date: '2026-12-03', hour: 'AMC', quarter: 1, year: 2027, epsEstimate: 2.1, revenueEstimate: null }))
      .toEqual({ symbol: 'AAPL', date: '2026-12-03', session: 'amc', quarter: 1, fiscalYear: 2027, epsEstimate: 2.1, revenueEstimate: null });
    expect(normalizeEarningsRow({ symbol: 'X', date: '2026-12-03', hour: '--' }).session).toBeNull();
    expect(normalizeEarningsRow({ symbol: '', date: '2026-12-03' })).toBeNull();
    expect(normalizeEarningsRow({ symbol: 'X', date: 'bad' })).toBeNull();
  });

  test('keeps a missing or impossible quarter and year unknown instead of 0', () => {
    for (const blank of [null, undefined, '']) {
      const row = normalizeEarningsRow({ symbol: 'X', date: '2026-12-03', quarter: blank, year: blank });
      expect(row.quarter).toBeNull();
      expect(row.fiscalYear).toBeNull();
    }
    const odd = normalizeEarningsRow({ symbol: 'X', date: '2026-12-03', quarter: 0, year: 0 });
    expect(odd.quarter).toBeNull();
    expect(odd.fiscalYear).toBeNull();
    expect(normalizeEarningsRow({ symbol: 'X', date: '2026-12-03', quarter: '5', year: '2027' }).quarter).toBeNull();
    expect(normalizeEarningsRow({ symbol: 'X', date: '2026-12-03', quarter: '4', year: '2026' }))
      .toMatchObject({ quarter: 4, fiscalYear: 2026 });
  });
});

describe('refreshEarningsWindow', () => {
  const now = new Date('2026-12-01T10:00:00Z');

  test('no-ops without a market data key', async () => {
    finnhub.isConfigured.mockReturnValue(false);
    await expect(refreshEarningsWindow({ now })).resolves.toEqual({ skipped: 'market data provider not configured' });
    expect(finnhub.getEarningsCalendar).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('no-ops while no feed is active', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await expect(refreshEarningsWindow({ now })).resolves.toEqual({ skipped: 'no active calendar feeds' });
    expect(finnhub.getEarningsCalendar).not.toHaveBeenCalled();
  });

  test('fetches Finnhub one day at a time over 61 days and keeps rows for failed days', async () => {
    finnhub.getEarningsCalendar.mockImplementation(async (from) => {
      if (from === '2026-12-02') throw new Error('rate limited');
      if (from === '2026-12-01') return [{ symbol: 'AAPL', date: '2026-12-01', hour: 'bmo' }, { symbol: 'AAPL', date: '2026-12-01' }];
      return [];
    });

    const result = await refreshEarningsWindow({ now });

    expect(finnhub.getEarningsCalendar).toHaveBeenCalledTimes(61);
    const background = expect.objectContaining({ priority: 7, background: true });
    expect(finnhub.getEarningsCalendar).toHaveBeenCalledWith('2026-12-01', '2026-12-01', null, background);
    expect(finnhub.getEarningsCalendar).toHaveBeenLastCalledWith('2027-01-30', '2027-01-30', null, background);
    // Every refresh request queues as background work behind interactive lookups.
    for (const call of finnhub.getEarningsCalendar.mock.calls) {
      expect(call[3]).toMatchObject({ priority: 7, background: true });
    }
    expect(result).toEqual({ requests: 61, failedRequests: 1, rows: 1 });

    const deletes = client.query.mock.calls.filter(([sql]) => /DELETE FROM calendar_feed_earnings/.test(sql));
    expect(deletes.map(([, params]) => params[0])).not.toContain('2026-12-02');
    expect(deletes).toHaveLength(60);

    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO calendar_feed_earnings/.test(sql));
    expect(insert[1][0]).toEqual(['AAPL']); // de-duplicated
    expect(insert[1][2]).toEqual(['bmo']);
    expect(client.release).toHaveBeenCalledTimes(60);
  });

  test('uses weekly chunks for non-Finnhub providers', async () => {
    finnhub.isFinnhub = false;
    finnhub.getEarningsCalendar.mockResolvedValue([]);
    const result = await refreshEarningsWindow({ now });
    expect(result.requests).toBe(9);
    expect(finnhub.getEarningsCalendar).toHaveBeenCalledWith('2026-12-01', '2026-12-07', null, expect.any(Object));
    expect(finnhub.getEarningsCalendar).toHaveBeenLastCalledWith('2027-01-26', '2027-01-30', null, expect.any(Object));
  });

  test('rolls back a failed write', async () => {
    finnhub.getEarningsCalendar.mockResolvedValue([{ symbol: 'AAPL', date: '2026-12-01' }]);
    client.query.mockImplementation(async (sql) => {
      if (/INSERT/.test(sql)) throw new Error('write failed');
      return { rows: [] };
    });
    await expect(refreshEarningsWindow({ now })).rejects.toThrow('write failed');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
  });
});

describe('ensureFresh', () => {
  const ORIGINAL = process.env.DISABLE_BACKGROUND_JOBS;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.DISABLE_BACKGROUND_JOBS;
    else process.env.DISABLE_BACKGROUND_JOBS = ORIGINAL;
    jest.restoreAllMocks();
  });

  test('starts a run when nothing has been stored yet', async () => {
    db.query.mockResolvedValue({ rows: [{ last_fetched: null }] });
    const runNow = jest.spyOn(scheduler, 'runNow').mockResolvedValue(undefined);
    await expect(scheduler.ensureFresh()).resolves.toBe(true);
    expect(runNow).toHaveBeenCalledTimes(1);
  });

  test('does nothing when the window is fresh', async () => {
    db.query.mockResolvedValue({ rows: [{ last_fetched: new Date(Date.now() - 60 * 1000) }] });
    const runNow = jest.spyOn(scheduler, 'runNow').mockResolvedValue(undefined);
    await expect(scheduler.ensureFresh()).resolves.toBe(false);
    expect(runNow).not.toHaveBeenCalled();
  });

  test('respects DISABLE_BACKGROUND_JOBS and a missing market data key', async () => {
    const runNow = jest.spyOn(scheduler, 'runNow').mockResolvedValue(undefined);
    process.env.DISABLE_BACKGROUND_JOBS = 'true';
    await expect(scheduler.ensureFresh()).resolves.toBe(false);
    delete process.env.DISABLE_BACKGROUND_JOBS;
    finnhub.isConfigured.mockReturnValue(false);
    await expect(scheduler.ensureFresh()).resolves.toBe(false);
    expect(runNow).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
});
