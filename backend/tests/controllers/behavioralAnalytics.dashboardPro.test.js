jest.mock('../../src/config/database', () => ({ query: jest.fn(async () => ({ rows: [] })) }));
jest.mock('../../src/services/tradeQueries', () => ({
  _buildWhereClause: jest.fn(async () => ({ whereClause: 'WHERE t.user_id = $1 AND t.tags && $2', values: ['user-1', ['breakout']] }))
}));
['behavioralAnalyticsService', 'behavioralAnalyticsServiceV2', 'overconfidenceAnalyticsService',
  'lossAversionAnalyticsService', 'tradingPersonalityService', 'revengeTradeDetector', 'tierService',
  'tickDataService'].forEach(name => jest.mock(`../../src/services/${name}`, () => ({})));

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');
const controller = require('../../src/controllers/behavioralAnalytics.controller');

// Postgres rejects a statement that binds a parameter it never references
function expectEveryParamUsed(sql, params) {
  params.forEach((_, index) => expect(sql).toMatch(new RegExp(`\\$${index + 1}(?!\\d)`)));
  expect(sql).not.toMatch(new RegExp(`\\$${params.length + 1}(?!\\d)`));
}

describe('Risk Signals Pro counts follow the dashboard filters', () => {
  beforeEach(() => jest.clearAllMocks());

  test('pattern counts use the filtered trades, leave out revenge patterns, and drop unlinked rows under tag filters', async () => {
    const filters = { startDate: '2026-11-01', endDate: '2026-11-30', tags: ['breakout'] };
    await controller.getFilteredPatternSummary('user-1', filters);

    expect(TradeQueries._buildWhereClause).toHaveBeenCalledWith('user-1', filters);
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('bp.trigger_trade_id::text IN (SELECT t.id::text FROM trades t WHERE t.user_id = $1 AND t.tags && $2');
    expect(sql).toContain('ELSE FALSE');
    expect(params).toEqual(['user-1', ['breakout'],
      ['same_symbol_revenge', 'emotional_reactive_trading', 'revenge_trading']]);
    expectEveryParamUsed(sql, params);
  });

  test('tag filters with a date range bind only the parameters the alert SQL uses', async () => {
    await controller.getFilteredActiveAlerts('user-1', { startDate: '2026-11-01', endDate: '2026-11-30', tags: ['breakout'] });
    const [sql, params] = db.query.mock.calls[0];
    expect(params).toEqual(['user-1', ['breakout']]);
    expectEveryParamUsed(sql, params);
  });

  test('without trade-level filters, unlinked rows are bounded by the date range or the 180-day default', async () => {
    TradeQueries._buildWhereClause.mockResolvedValueOnce({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'] });
    await controller.getFilteredActiveAlerts('user-1', { startDate: '2026-11-01' });
    let [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain("COALESCE(bp.trigger_trade_id::text, ba.alert_data->>'triggerTradeId')");
    expect(sql).toContain('ELSE (ba.created_at >= $2::date )');
    expect(params).toEqual(['user-1', '2026-11-01']);
    expectEveryParamUsed(sql, params);

    TradeQueries._buildWhereClause.mockResolvedValueOnce({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'] });
    await controller.getFilteredActiveAlerts('user-1', {});
    [sql, params] = db.query.mock.calls[1];
    expectEveryParamUsed(sql, params);
    expect(sql).toContain("AND t.trade_date >= CURRENT_DATE - INTERVAL '180 days'");
    expect(sql).toContain("ELSE (ba.created_at >= CURRENT_DATE - INTERVAL '180 days' )");
  });
});
