jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const { shapeConditions } = require('../../src/services/tradeConditionsService');

const row = (key, bucket, total_trades, winning_trades, days = total_trades, winning_days = winning_trades) =>
  ({ key, bucket, days, winning_days, total_trades, winning_trades, losing_trades: total_trades - winning_trades, breakeven_trades: 0, total_pnl: 0, avg_pnl: 0 });

describe('trade conditions', () => {
  test('keeps bucket order, counts trades without data and leaves out empty conditions', () => {
    const [condition, ...others] = shapeConditions([
      row('days_to_expiration', 4, 2, 1), row('days_to_expiration', 0, 3, 1), row('days_to_expiration', null, 5, 2),
      row('relative_volume', null, 9, 4)
    ]);
    expect(others).toEqual([]);
    expect(condition.key).toBe('days_to_expiration');
    expect(condition.buckets.map(bucket => bucket.label)).toEqual(['Same day', 'Over 90 days']);
    expect(condition.trades_without_data).toBe(5);
  });

  test('says nothing for a few trades or a small gap', () => {
    expect(shapeConditions([row('days_to_expiration', 0, 6, 0), row('days_to_expiration', 1, 6, 6)])[0].finding).toBeNull();
    expect(shapeConditions([row('days_to_expiration', 0, 200, 96), row('days_to_expiration', 1, 200, 104)])[0].finding).toBeNull();
  });

  test('states a well supported gap with its counts', () => {
    const [{ finding }] = shapeConditions([row('days_to_expiration', 0, 100, 30), row('days_to_expiration', 2, 100, 60)]);
    expect(finding).toMatchObject({ strength: 'strong' });
    expect(finding.text).toMatch(/of 100 trades, against \d+% of 100 other option trades\.$/);
  });

  test('hedges a gap with limited evidence', () => {
    const [{ finding }] = shapeConditions([row('days_to_expiration', 0, 25, 6), row('days_to_expiration', 2, 60, 34)]);
    expect(finding.strength).toBe('weak');
    expect(finding.text).toContain('could be chance');
  });

  test('says nothing when many trades come from a few days', () => {
    const [condition] = shapeConditions([row('price_move', 0, 100, 30, 4, 1), row('price_move', 2, 100, 60, 5, 3)]);
    expect(condition.finding).toBeNull();
    expect(condition.buckets[0]).not.toHaveProperty('days');
    expect(condition.buckets[0]).not.toHaveProperty('winning_days');
  });
});
