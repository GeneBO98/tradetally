jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tradeQueries', () => ({
  _buildWhereClause: jest.fn(async () => ({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'] })),
  getStreaks: jest.fn()
}));
jest.mock('../../src/utils/displayCurrency', () => ({
  resolveDisplayCurrency: jest.fn(async () => 'USD'),
  getRatesToDisplay: jest.fn(async () => ({})),
  convertForDisplay: jest.fn((amount) => ({ amount, currency: 'USD' }))
}));
['behavioralAnalyticsService', 'behavioralAnalyticsServiceV2', 'overconfidenceAnalyticsService',
  'lossAversionAnalyticsService', 'tradingPersonalityService', 'revengeTradeDetector', 'tierService',
  'tickDataService'].forEach(name => jest.mock(`../../src/services/${name}`, () => ({})));

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');
const controller = require('../../src/controllers/behavioralAnalytics.controller');

const run = (type, length) => ({ type, length, pnl: 0, startDate: null, endDate: null });
function mockStreaks({ day = run(null, 0), trade = run(null, 0) } = {}) {
  TradeQueries.getStreaks.mockResolvedValue({
    byDay: { current: day, longestWin: run('win', 0), longestLoss: run('loss', 0), recent: [] },
    byTrade: { current: trade, longestWin: run('win', 0), longestLoss: run('loss', 0), recent: [] }
  });
}

// Recent 30 days vs the 31-180 day baseline. No streak fires unless mocked.
function mockWindow({ r30Count, r30Wins, baseWins, baseTotal, daily }) {
  db.query.mockImplementation(async (sql) => {
    if (sql.includes('AS hits')) return { rows: [{ hits: 0 }] };
    if (sql.includes("INTERVAL '30 days'") && sql.includes('AS wins')) {
      return { rows: [{ wins: baseWins, total: baseTotal }] };
    }
    return { rows: [{
      recent_count: r30Count + baseTotal, r30_count: r30Count, r30_wins: r30Wins,
      r30_losses: r30Count - r30Wins, r30_pnl: 0, avg_loss: 0, avg_notional: 0,
      recent_avg_notional: 0, last_pnl: 10,
      daily_rows: daily || [{ day: '2026-12-01', pnl: 10, count: 1 }, { day: '2026-12-02', pnl: -5, count: 1 }]
    }] };
  });
}

const keys = result => result.signals.map(s => s.key);

describe('computeDerivedRiskSignals win-rate shift', () => {
  beforeEach(() => {
    db.query.mockReset();
    mockStreaks();
  });

  it('does not report a 10-trade dip that could be noise', async () => {
    mockWindow({ r30Count: 10, r30Wins: 4, baseWins: 11, baseTotal: 20 });
    const result = await controller.computeDerivedRiskSignals('user-1');
    expect(keys(result)).not.toContain('win_rate_drop');
  });

  it('reports a large, well-supported drop as a check, not an order', async () => {
    mockWindow({ r30Count: 60, r30Wins: 18, baseWins: 120, baseTotal: 200 });
    const result = await controller.computeDerivedRiskSignals('user-1');
    const drop = result.signals.find(s => s.key === 'win_rate_drop');
    expect(drop.message).toContain('30% win rate vs 60%');
    expect(drop.message).not.toMatch(/what's broken|scaling up|limited/);
  });

  it('adds the caution to a drop with only weak support', async () => {
    mockWindow({ r30Count: 30, r30Wins: 12, baseWins: 120, baseTotal: 200 });
    const result = await controller.computeDerivedRiskSignals('user-1');
    const drop = result.signals.find(s => s.key === 'win_rate_drop');
    expect(drop.message).toContain('could be chance');
  });

  it('words streak alerts without telling the trader to cut size or step away', async () => {
    mockWindow({ r30Count: 10, r30Wins: 5, baseWins: 10, baseTotal: 20 });
    mockStreaks({ day: run('loss', 4) });
    const result = await controller.computeDerivedRiskSignals('user-1');
    const cold = result.signals.find(s => s.key === 'cold_streak');
    expect(cold.label).toBe('Losing-day streak');
    expect(cold.message).not.toMatch(/cut size|step away/i);
  });
});

describe('computeDerivedRiskSignals streaks', () => {
  beforeEach(() => {
    db.query.mockReset();
    TradeQueries.getStreaks.mockReset();
    mockWindow({ r30Count: 10, r30Wins: 5, baseWins: 10, baseTotal: 20 });
  });

  it('reads the canonical streaks under the dashboard filters', async () => {
    mockStreaks();
    const filters = { startDate: '2026-11-01', accounts: ['ACC1'] };
    await controller.computeDerivedRiskSignals('user-1', filters);
    expect(TradeQueries.getStreaks).toHaveBeenCalledWith('user-1', filters);
  });

  it('uses the analytics filter parsing for streaks when the handler supplies it', async () => {
    mockStreaks();
    const streakFilters = { pnlType: 'loss', includeArchived: false };
    await controller.computeDerivedRiskSignals('user-1', { startDate: '2026-11-01' }, { streakFilters });
    expect(TradeQueries.getStreaks).toHaveBeenCalledWith('user-1', streakFilters);
  });

  it('keeps the thresholds: 2+ losing days and 3+ losing trades', async () => {
    mockStreaks({ day: run('loss', 1), trade: run('loss', 2) });
    let result = await controller.computeDerivedRiskSignals('user-1');
    expect(keys(result)).not.toContain('cold_streak');
    expect(keys(result)).not.toContain('cold_trade_streak');

    mockStreaks({ day: run('loss', 2), trade: run('loss', 3) });
    result = await controller.computeDerivedRiskSignals('user-1');
    expect(result.signals.find(s => s.key === 'cold_streak').value).toBe(2);
    expect(result.signals.find(s => s.key === 'cold_trade_streak').value).toBe(3);
  });

  it('reports the canonical counts for winning runs', async () => {
    mockStreaks({ day: run('win', 4), trade: run('win', 5) });
    const result = await controller.computeDerivedRiskSignals('user-1');
    expect(result.signals.find(s => s.key === 'hot_streak').value).toBe(4);
    expect(result.signals.find(s => s.key === 'hot_trade_streak').value).toBe(5);
    expect(result.signals.find(s => s.key === 'recent_snapshot').unit).toContain('4W day streak');
  });

  it('still returns the other signals when the streak lookup fails', async () => {
    TradeQueries.getStreaks.mockRejectedValue(new Error('boom'));
    const result = await controller.computeDerivedRiskSignals('user-1');
    expect(keys(result)).toContain('recent_snapshot');
    expect(keys(result).some(k => /streak/.test(k))).toBe(false);
  });
});

describe('getDashboardSummary streak filters', () => {
  it('parses the streak filters exactly like GET /trades/analytics', async () => {
    const spy = jest.spyOn(controller, 'computeDerivedRiskSignals').mockResolvedValue({ signals: [] });
    const query = { startDate: '2026-11-01', endDate: '2026-11-30', accounts: 'ACC1', pnlType: 'loss' };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };

    await controller.getDashboardSummary({ user: { id: 'user-1' }, query }, res, jest.fn());

    const { parseTradeFilters, tradeFilterProfiles } = require('../../src/utils/tradeFilters');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2].streakFilters).toEqual({
      ...parseTradeFilters(query, tradeFilterProfiles.analytics),
      includeArchived: false
    });
    expect(spy.mock.calls[0][2].streakFilters.pnlType).toBe('loss');
    spy.mockRestore();
  });
});
