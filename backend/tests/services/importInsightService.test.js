jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));
jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn().mockResolvedValue('America/New_York')
}));

const db = require('../../src/config/database');
const ImportInsightService = require('../../src/services/importInsightService');

describe('ImportInsightService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getImportInsight', () => {
    it('returns ready: false when fewer than 3 closed real trades exist', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [{ trade_count: 2 }] })
        .mockResolvedValueOnce({ rows: [{ losing_hits: 0, total_hits: 0, net_pnl: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const result = await ImportInsightService.getImportInsight('user-1');
      expect(result).toEqual({ ready: false, scope: 'account', trade_count: 2, insight: null });
    });

    it('surfaces the highest net dollar leak scoped to import and converts hour query to user timezone', async () => {
      db.query
        .mockResolvedValueOnce({ rows: [{ count: 12 }] }) // import scope count
        .mockResolvedValueOnce({
          rows: [{
            trade_count: 12,
            wins: 6,
            losses: 6,
            avg_win: '150',
            avg_loss: '180',
            total_losses: '1080',
            avg_winner_hold: '30',
            avg_loser_hold: '40'
          }]
        })
        .mockResolvedValueOnce({ rows: [{ losing_hits: 3, total_hits: 4, net_pnl: '-920' }] })
        .mockResolvedValueOnce({ rows: [{ name: 'TSLA', trades: 4, wins: 1, total_pnl: '-410' }] })
        .mockResolvedValueOnce({ rows: [] });

      const result = await ImportInsightService.getImportInsight('user-1', { importId: 'imp-1' });
      expect(result.ready).toBe(true);
      expect(result.scope).toBe('import');
      expect(result.insight.kind).toBe('revenge_proxy');
      expect(result.insight.headline).toContain('$920');
      expect(result.insight.cta_route).toBe('/metrics/behavioral');

      const hourSql = db.query.mock.calls[4][0];
      expect(hourSql).toContain('AT TIME ZONE');
      expect(db.query.mock.calls[4][1]).toContain('America/New_York');
    });

    it('falls back to strongest positive edge with accurate account scope label when there are no net leaks', async () => {
      db.query
        .mockResolvedValueOnce({
          rows: [{
            trade_count: 8,
            wins: 7,
            losses: 1,
            avg_win: '200',
            avg_loss: '80',
            total_losses: '80',
            avg_winner_hold: '45',
            avg_loser_hold: '20'
          }]
        })
        .mockResolvedValueOnce({ rows: [{ total_hits: 0, net_pnl: '0' }] })
        .mockResolvedValueOnce({ rows: [{ name: 'AAPL', trades: 5, wins: 5, total_pnl: '1120' }] })
        .mockResolvedValueOnce({ rows: [] });

      const result = await ImportInsightService.getImportInsight('user-1');
      expect(result.ready).toBe(true);
      expect(result.scope).toBe('account');
      expect(result.insight.kind).toBe('top_edge');
      expect(result.insight.tone).toBe('success');
      expect(result.insight.headline).toContain('AAPL');
      expect(result.insight.headline).toContain('+$1,120');
      expect(result.insight.detail).toContain('your account history');
    });
  });
});

describe('import leak competition', () => {
  async function detect(stats, symbols = [], hours = [], revenge = {}) {
    db.query.mockReset()
      .mockResolvedValueOnce({ rows: [{ trade_count: 12, ...stats }] })
      .mockResolvedValueOnce({ rows: [revenge] })
      .mockResolvedValueOnce({ rows: symbols })
      .mockResolvedValueOnce({ rows: hours });
    const { insight } = await ImportInsightService.getImportInsight('user-1');
    for (const [sql] of db.query.mock.calls) {
      expect(sql).toContain("t.broker = 'Sample'");
      expect(sql).toContain('COALESCE(t.is_simulated, false) = false');
    }
    return insight;
  }

  test('values post-lockout trades net of wins and uses priority only on ties', async () => {
    const stats = { followup_trades: 3, followup_sessions: 2, followup_pnl: '-450' };
    const result = await detect(stats, [], [], { losing_hits: 2, net_pnl: -450 });
    expect(result).toMatchObject({ kind: 'daily_loss_lockout', impact_amount: -450,
      headline: 'Stopping after 2 losses/day would have saved $450', cta_route: '/metrics/behavioral?tab=simulator' });
    expect(result.detail).toContain('3 trades followed a second loss in 2 sessions');
    expect((await detect(stats, [], [], { losing_hits: 2, net_pnl: -451 })).kind).toBe('revenge_proxy');
    expect(await detect({ ...stats, followup_trades: 1 })).toBeNull();
    expect(await detect({ ...stats, followup_pnl: 5 })).toBeNull();
  });

  test('requires multiple outliers among five losses, deducts MAE-stopped winners, and reports a flip', async () => {
    const stats = { losses: 5, outlier_count: 2, cap_savings: '1200', mae_winner_cost: '200', mae_stopped_winners: 1, net_pnl: '-550' };
    const result = await detect(stats);
    expect(result).toMatchObject({ kind: 'tail_blowup_cap', impact_amount: -1000, cta_label: 'Simulate Loss Caps' });
    expect(result.detail).toContain('and flipped you green');
    expect(result.detail).toContain('1 winner that dipped past that cap intraday');
    // When MAE-stopped winners erase the savings, tail_blowup_cap should not fire
    expect(await detect({ ...stats, mae_winner_cost: '1250' })).toBeNull();
    expect(await detect({ ...stats, losses: 4 })).toBeNull();
    expect(await detect({ ...stats, outlier_count: 1 })).toBeNull();
  });

  test('includes singleton symbols only in the one-off cohort and requires repeat volume', async () => {
    const singles = [-200, -200, 100, -100, 50].map((total_pnl, i) => ({ name: String(i), trades: 1, total_pnl }));
    const result = await detect({}, [...singles, { name: 'A', trades: 5, total_pnl: 100 }]);
    expect(result).toMatchObject({ kind: 'one_off_ticker_leak', impact_amount: -350, headline: 'One-off tickers cost you $350' });
    expect(await detect({}, [...singles, { name: 'A', trades: 4, total_pnl: 0 }])).toBeNull();
  });

  test('retains oversized loss, symbol and hour diagnostics', async () => {
    expect((await detect({ losses: 3, avg_loss: 250, avg_win: 100 })).kind).toBe('oversized_losses');
    expect((await detect({}, [{ name: 'AB', trades: 2, total_pnl: -100 }])).kind).toBe('symbol_leak');
    expect((await detect({}, [], [{ hour_num: 10, trades: 3, total_pnl: -200 }])).kind).toBe('hour_leak');
  });
});
