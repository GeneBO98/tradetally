jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn().mockResolvedValue('America/New_York'),
  getUserLocalDate: jest.fn()
}));
jest.mock('../../src/services/achievementService', () => ({}));
jest.mock('../../src/services/tierService', () => ({
  isProUser: jest.fn().mockResolvedValue(true)
}));
jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn()
}));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const TradeQueries = require('../../src/services/tradeQueries');
const { computeStreaks, walkRuns, buildStreakRowsSql } = require('../../src/services/winLossStreaks');

// Rows as the streak query returns them: classified, in exit-time order.
const row = (outcome, pnl, exitTime, extra = {}) => ({
  outcome,
  pnl: String(pnl),
  gross_pnl: String(extra.gross ?? pnl),
  exit_time: exitTime,
  trade_day: extra.tradeDay ?? (exitTime ? exitTime.slice(0, 10) : null)
});

describe('walkRuns', () => {
  it('skips breakeven items: they neither extend nor end a run', () => {
    const result = walkRuns([
      { outcome: 'win', pnl: 100, date: 'd1' },
      { outcome: 'breakeven', pnl: -2, date: 'd2' },
      { outcome: 'win', pnl: 50, date: 'd3' },
      { outcome: 'breakeven', pnl: 0, date: 'd4' }
    ]);
    expect(result.current).toEqual({ type: 'win', length: 2, pnl: 150, startDate: 'd1', endDate: 'd3' });
    expect(result.longestWin.length).toBe(2);
    expect(result.longestLoss.length).toBe(0);
  });

  it('separates the current run from the longest runs', () => {
    const result = walkRuns([
      { outcome: 'loss', pnl: -10, date: 'd1' },
      { outcome: 'loss', pnl: -20, date: 'd2' },
      { outcome: 'loss', pnl: -30, date: 'd3' },
      { outcome: 'win', pnl: 5, date: 'd4' },
      { outcome: 'win', pnl: 5, date: 'd5' },
      { outcome: 'win', pnl: 5, date: 'd6' },
      { outcome: 'win', pnl: 5, date: 'd7' },
      { outcome: 'loss', pnl: -1, date: 'd8' }
    ]);
    expect(result.current).toMatchObject({ type: 'loss', length: 1, pnl: -1 });
    expect(result.longestWin).toEqual({ length: 4, pnl: 20, startDate: 'd4', endDate: 'd7' });
    expect(result.longestLoss).toEqual({ length: 3, pnl: -60, startDate: 'd1', endDate: 'd3' });
  });

  it('reports no current run when everything is breakeven or empty', () => {
    expect(walkRuns([]).current).toMatchObject({ type: null, length: 0 });
    expect(walkRuns([{ outcome: 'breakeven', pnl: 0 }]).current).toMatchObject({ type: null, length: 0 });
  });
});

describe('computeStreaks', () => {
  it('counts trades in order and skips breakeven trades', () => {
    const streaks = computeStreaks([
      row('loss', -40, '2026-12-01T15:00:00Z'),
      row('win', 100, '2026-12-02T15:00:00Z'),
      row('breakeven', -1.5, '2026-12-02T16:00:00Z', { gross: 0 }),
      row('win', 60, '2026-12-03T15:00:00Z'),
      row('win', 30, '2026-12-03T16:00:00Z')
    ], { timezone: 'UTC' });

    expect(streaks.byTrade.current).toMatchObject({ type: 'win', length: 3, pnl: 190, endDate: '2026-12-03' });
    expect(streaks.byTrade.longestWin.length).toBe(3);
    expect(streaks.byTrade.longestLoss.length).toBe(1);
    expect(streaks.byTrade.recent.map(t => t.outcome)).toEqual(['loss', 'win', 'breakeven', 'win', 'win']);
  });

  it('buckets days on the final exit day in the user timezone (evening exit)', () => {
    // 2026-03-10T01:30Z is 9:30 PM on March 9 in New York: it belongs to the
    // March 9 losing day, which makes March 9 a net loss instead of a win.
    const rows = [
      row('win', 50, '2026-03-09T15:00:00Z'),
      row('loss', -80, '2026-03-10T01:30:00Z', { tradeDay: '2026-03-09' }),
      row('loss', -10, '2026-03-10T15:00:00Z')
    ];

    const ny = computeStreaks(rows, { timezone: 'America/New_York' });
    expect(ny.byDay.recent).toEqual([
      { date: '2026-03-09', pnl: -30, trades: 2, outcome: 'loss' },
      { date: '2026-03-10', pnl: -10, trades: 1, outcome: 'loss' }
    ]);
    expect(ny.byDay.current).toMatchObject({ type: 'loss', length: 2 });

    const utc = computeStreaks(rows, { timezone: 'UTC' });
    expect(utc.byDay.recent.map(d => [d.date, d.outcome])).toEqual([
      ['2026-03-09', 'win'],
      ['2026-03-10', 'loss']
    ]);
    expect(utc.byDay.current).toMatchObject({ type: 'loss', length: 1 });
  });

  it('skips a day with no decisive trades even when fees make it net negative', () => {
    const streaks = computeStreaks([
      row('loss', -20, '2026-12-01T15:00:00Z'),
      row('breakeven', -3, '2026-12-02T15:00:00Z', { gross: 0 }),
      row('breakeven', -3, '2026-12-02T16:00:00Z', { gross: 0 }),
      row('loss', -15, '2026-12-03T15:00:00Z')
    ], { timezone: 'UTC' });

    expect(streaks.byDay.recent.map(d => d.outcome)).toEqual(['loss', 'breakeven', 'loss']);
    expect(streaks.byDay.current).toMatchObject({ type: 'loss', length: 2, startDate: '2026-12-01', endDate: '2026-12-03' });
  });

  it('skips a day whose combined gross P&L is within a dollar tolerance', () => {
    const config = { mode: 'dollars', default: 5, byUnderlying: {} };
    const streaks = computeStreaks([
      row('win', 40, '2026-12-01T15:00:00Z'),
      row('win', 52, '2026-12-02T15:00:00Z', { gross: 52 }),
      row('loss', -50, '2026-12-02T16:00:00Z', { gross: -49 }),
      row('win', 30, '2026-12-03T15:00:00Z')
    ], { timezone: 'UTC', breakevenConfig: config });

    expect(streaks.byDay.recent.map(d => d.outcome)).toEqual(['win', 'breakeven', 'win']);
    expect(streaks.byDay.current).toMatchObject({ type: 'win', length: 2 });
  });

  it('falls back to the stored trade date when a trade has no exit time', () => {
    const streaks = computeStreaks([
      row('win', 10, null, { tradeDay: '2026-11-28' }),
      row('win', 10, '2026-12-01T15:00:00Z')
    ], { timezone: 'UTC' });
    expect(streaks.byDay.recent.map(d => d.date)).toEqual(['2026-11-28', '2026-12-01']);
    expect(streaks.byDay.current.length).toBe(2);
  });

  it('caps the recent strips at 30 trades and 14 days', () => {
    const rows = [];
    for (let d = 1; d <= 20; d++) {
      const day = `2026-11-${String(d).padStart(2, '0')}`;
      rows.push(row('win', 1, `${day}T15:00:00Z`), row('loss', -1, `${day}T16:00:00Z`));
    }
    const streaks = computeStreaks(rows, { timezone: 'UTC' });
    expect(streaks.byTrade.recent).toHaveLength(30);
    expect(streaks.byDay.recent).toHaveLength(14);
    expect(streaks.byDay.recent[13].date).toBe('2026-11-20');
  });
});

describe('buildStreakRowsSql', () => {
  it('classifies with the tick-tolerance predicate and orders by exit time', () => {
    const sql = buildStreakRowsSql({
      whereClause: 'WHERE t.user_id = $1',
      breakevenConfig: { mode: 'ticks', default: 2, byUnderlying: { NQ: 5 } }
    });
    expect(sql).toContain('WHERE t.user_id = $1');
    expect(sql).toContain('t.exit_price IS NOT NULL');
    expect(sql).toContain("CASE UPPER(underlying_asset) WHEN 'NQ' THEN 5 ELSE 2 END");
    expect(sql).toMatch(/ORDER BY COALESCE\(exit_time, entry_time/);
  });

  it('collapses positions and uses the grouped breakeven rule when grouping is on', () => {
    const sql = buildStreakRowsSql({
      whereClause: 'WHERE t.user_id = $1',
      groupByPosition: true,
      breakevenConfig: { mode: 'ticks', default: 2, byUnderlying: {} },
      positionGroupKey: 'GROUP_KEY_EXPR'
    });
    expect(sql).toContain('GROUP BY GROUP_KEY_EXPR');
    expect(sql).toContain('ROUND(trade_pnl::numeric, 2) = 0');
  });
});

describe('TradeQueries.getStreaks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.getSettings.mockResolvedValue({
      breakeven_tolerance_mode: 'dollars',
      breakeven_tolerance_dollars: 5,
      analytics_position_grouping: false
    });
  });

  it('applies the filters with close-day date bounds in the user timezone', async () => {
    db.query.mockResolvedValue({ rows: [
      row('loss', -10, '2026-12-01T15:00:00Z'),
      row('loss', -12, '2026-12-02T15:00:00Z')
    ] });

    const streaks = await TradeQueries.getStreaks('user-1', {
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      accounts: ['ACC1']
    });

    const [sql, values] = db.query.mock.calls[0];
    expect(sql).toContain('COALESCE((t.exit_time AT TIME ZONE $');
    expect(values).toEqual(expect.arrayContaining(['user-1', 'America/New_York', '2026-12-01', '2026-12-31']));
    expect(sql).toContain('ABS((trade_pnl + trade_costs)) <= (5)');
    expect(streaks.byTrade.current).toMatchObject({ type: 'loss', length: 2, pnl: -22 });
  });

  it('reuses settings the caller already loaded', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await TradeQueries.getStreaks('user-1', {}, {
      breakevenConfig: { mode: 'ticks', default: 0, byUnderlying: {} },
      groupByPosition: false,
      timezone: 'UTC'
    });
    expect(User.getSettings).not.toHaveBeenCalled();
  });
});
