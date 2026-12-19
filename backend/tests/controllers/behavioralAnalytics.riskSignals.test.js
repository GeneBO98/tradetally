jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tradeQueries', () => ({
  _buildWhereClause: jest.fn(async () => ({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'] }))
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
const controller = require('../../src/controllers/behavioralAnalytics.controller');

// Recent 30 days vs the 31-180 day baseline. Daily rows alternate so no streak fires.
function mockWindow({ r30Count, r30Wins, baseWins, baseTotal, daily }) {
  db.query.mockImplementation(async (sql) => {
    if (sql.includes('AS hits')) return { rows: [{ hits: 0 }] };
    if (sql.includes("INTERVAL '30 days'") && sql.includes('AS wins')) {
      return { rows: [{ wins: baseWins, total: baseTotal }] };
    }
    return { rows: [{
      recent_count: r30Count + baseTotal, r30_count: r30Count, r30_wins: r30Wins,
      r30_losses: r30Count - r30Wins, r30_pnl: 0, avg_loss: 0, avg_notional: 0,
      recent_avg_notional: 0, last_pnl: 10, recent_trade_pnls: [10, -5, 10, -5],
      daily_rows: daily || [{ day: '2026-12-01', pnl: 10, count: 1 }, { day: '2026-12-02', pnl: -5, count: 1 }]
    }] };
  });
}

const keys = result => result.signals.map(s => s.key);

describe('computeDerivedRiskSignals win-rate shift', () => {
  beforeEach(() => db.query.mockReset());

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
    const losing = [1, 2, 3, 4].map(d => ({ day: `2026-12-0${d}`, pnl: -5, count: 1 }));
    mockWindow({ r30Count: 10, r30Wins: 5, baseWins: 10, baseTotal: 20, daily: losing });
    const result = await controller.computeDerivedRiskSignals('user-1');
    const cold = result.signals.find(s => s.key === 'cold_streak');
    expect(cold.label).toBe('Losing-day streak');
    expect(cold.message).not.toMatch(/cut size|step away/i);
  });
});
