jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));

jest.mock('../../src/services/behavioralAnalyticsService', () => ({}));
jest.mock('../../src/services/behavioralAnalyticsServiceV2', () => ({}));
jest.mock('../../src/services/overconfidenceAnalyticsService', () => ({}));
jest.mock('../../src/services/lossAversionAnalyticsService', () => ({}));
jest.mock('../../src/services/tradingPersonalityService', () => ({}));
jest.mock('../../src/services/revengeTradeDetector', () => ({}));
jest.mock('../../src/services/tierService', () => ({}));
jest.mock('../../src/services/tickDataService', () => ({}));

const behavioralAnalyticsController = require('../../src/controllers/behavioralAnalytics.controller');

describe('behavioralAnalyticsController.calculateOverallRisk', () => {
  test('uses event count, size escalation, cooling-period gap, and revenge pattern severity', () => {
    const risk = behavioralAnalyticsController.calculateOverallRisk(
      {
        patterns: [
          {
            pattern_type: 'same_symbol_revenge',
            high_severity_count: '1',
            medium_severity_count: '2'
          },
          {
            pattern_type: 'emotional_reactive_trading',
            high_severity_count: '0',
            medium_severity_count: '1'
          }
        ]
      },
      {
        statistics: {
          total_events: '15',
          loss_rate: '33.3',
          avg_size_increase: '286.07',
          cooling_period_usage_rate: '0'
        }
      }
    );

    expect(risk.score).toBeGreaterThan(40);
    expect(risk.level).not.toBe('low');
    expect(risk.components).toMatchObject({
      event_frequency: 30,
      position_size_escalation: 25,
      cooling_period_gap: 10
    });
  });
});

test('overconfidence contributes to risk and insights without any revenge events', () => {
  const result = behavioralAnalyticsController.generateInsights({
    patterns: [{ pattern_type: 'overconfidence_bias', total_occurrences: '7',
      high_severity_count: '4', medium_severity_count: '2' }]
  }, { statistics: { total_events: '0' } });
  expect(result.overallRisk.score).toBe(20);
  expect(result.overallRisk.components.event_frequency).toBe(0);
  expect(result.insights).toContainEqual(expect.objectContaining({ title: 'Overconfidence', severity: 'high' }));
});

jest.mock('../../src/services/tradeQueries', () => ({ _buildWhereClause: jest.fn() }));
jest.mock('../../src/utils/displayCurrency', () => ({ convertForDisplay: (_, body) => body }));

jest.mock('../../src/services/revengeDetectionService', () => ({ revengeTradesFor: jest.fn() }));

test('overview counts revenge trades with the shared rule within the selected account', async () => {
  const service = require('../../src/services/behavioralAnalyticsService');
  service.getBehavioralOverview = jest.fn().mockResolvedValue({ patterns: [] });
  const queries = require('../../src/services/tradeQueries');
  queries._buildWhereClause.mockResolvedValue({ whereClause: 'WHERE t.user_id = $1 AND t.account_identifier = $2', values: ['u', 'A'] });
  const db = require('../../src/config/database');
  db.query.mockResolvedValue({ rows: [{ id: 't1' }, { id: 't2' }] });
  const RevengeDetectionService = require('../../src/services/revengeDetectionService');
  RevengeDetectionService.revengeTradesFor.mockResolvedValue({
    count: 3,
    sensitivity: 'medium',
    description: { short: 'short rule', full: 'full rule.' }
  });
  const json = jest.fn();
  await behavioralAnalyticsController.getOverview({ user: { id: 'u' }, query: { accounts: 'A' } }, { json }, jest.fn());
  expect(queries._buildWhereClause).toHaveBeenCalledWith('u', { accounts: ['A'] });
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SELECT t.id FROM trades t WHERE t.user_id = $1 AND t.account_identifier = $2'), ['u', 'A']);
  expect(RevengeDetectionService.revengeTradesFor).toHaveBeenCalledWith('u', ['t1', 't2']);
  expect(json).toHaveBeenCalledWith({
    success: true,
    data: {
      patterns: [],
      revenge_trades: { count: 3, sensitivity: 'medium', rule: 'short rule', rule_full: 'full rule.' }
    }
  });
});
