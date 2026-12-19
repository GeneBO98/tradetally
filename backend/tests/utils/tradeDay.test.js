const {
  tradeDaySql,
  normalizeTimezone,
  formatDateOnly,
  weekStartOf,
  monthStartOf
} = require('../../src/utils/tradeDay');

describe('tradeDay', () => {
  test('tradeDaySql is the local exit day with a trade_date fallback', () => {
    expect(tradeDaySql('t', '$3')).toBe('COALESCE((t.exit_time AT TIME ZONE $3)::date, t.trade_date)');
    expect(tradeDaySql('', "'UTC'")).toBe("COALESCE((exit_time AT TIME ZONE 'UTC')::date, trade_date)");
  });

  test('normalizeTimezone falls back to UTC for unknown zones', () => {
    expect(normalizeTimezone('America/New_York')).toBe('America/New_York');
    expect(normalizeTimezone('Not/AZone')).toBe('UTC');
    expect(normalizeTimezone(null)).toBe('UTC');
  });

  test('formatDateOnly reads strings and UTC dates', () => {
    expect(formatDateOnly('2026-03-06')).toBe('2026-03-06');
    expect(formatDateOnly('2026-03-06T22:00:00Z')).toBe('2026-03-06');
    expect(formatDateOnly(new Date('2026-03-06T00:00:00Z'))).toBe('2026-03-06');
    expect(formatDateOnly(null)).toBeNull();
  });

  test('weeks start on Monday and months on the first', () => {
    expect(weekStartOf('2026-03-02')).toBe('2026-03-02'); // Monday
    expect(weekStartOf('2026-03-08')).toBe('2026-03-02'); // Sunday
    expect(weekStartOf('2026-03-01')).toBe('2026-02-23'); // Sunday before
    expect(monthStartOf('2026-03-31')).toBe('2026-03-01');
  });
});
