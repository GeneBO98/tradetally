const { parseDate, parseDateTime } = require('../../src/utils/csvParser');

describe('day-first slash dates with a two-digit year', () => {
  test('parseDate reads DD/MM/YY when the first part cannot be a month', () => {
    expect(parseDate('15/01/26')).toBe('2026-01-15');
    expect(parseDate('31/12/25')).toBe('2025-12-31');
    expect(parseDate('25/12/25;093000')).toBe('2025-12-25');
  });

  test('parseDateTime keeps the time on DD/MM/YY timestamps', () => {
    expect(parseDateTime('15/01/26 10:30:00')).toBe('2026-01-15T10:30:00');
    expect(parseDateTime('15/01/26 2:05 PM')).toBe('2026-01-15T14:05:00');
    expect(parseDateTime('25/12/25;141500')).toBe('2025-12-25T14:15:00');
  });

  test('ambiguous short dates follow the requested day order', () => {
    expect(parseDate('05/01/26')).toBe('2026-05-01');
    expect(parseDate('05/01/26', { date_order: 'day_first' })).toBe('2026-01-05');
    expect(parseDateTime('05/01/26;141500', { date_order: 'day_first' })).toBe('2026-01-05T14:15:00');
  });

  test('impossible short dates are still rejected', () => {
    expect(parseDate('31/02/26')).toBeNull();
    expect(parseDate('13/13/26')).toBeNull();
    expect(parseDateTime('31/02/26;101500')).toBeNull();
  });
});
