const { parseDate, parseDateTime } = require('../../src/utils/csvParser');

describe('impossible calendar dates in two-digit-year and compact forms', () => {
  test('parseDate rejects day/month combinations that do not exist', () => {
    expect(parseDate('31-02-26')).toBeNull();
    expect(parseDate('31-04-26')).toBeNull();
    expect(parseDate('02/30/26')).toBeNull();
    expect(parseDate('20260231')).toBeNull();
    expect(parseDate('20260231;101500')).toBeNull();
  });

  test('parseDateTime rejects the same values instead of building an invalid timestamp', () => {
    expect(parseDateTime('31-02-26')).toBeNull();
    expect(parseDateTime('30-02-26 9:15')).toBeNull();
    expect(parseDateTime('13-13-26 10:30')).toBeNull();
    expect(parseDateTime('02/30/26;101500')).toBeNull();
    expect(parseDateTime('20260231;101500')).toBeNull();
  });

  test('still reads valid dates in these forms', () => {
    expect(parseDate('15-06-26')).toBe('2026-06-15');
    expect(parseDate('06-15-26')).toBe('2026-06-15');
    expect(parseDate('29-02-28')).toBe('2028-02-29');
    expect(parseDate('06/15/26')).toBe('2026-06-15');
    expect(parseDate('20260615')).toBe('2026-06-15');
    expect(parseDateTime('15-06-26 9:15')).toBe('2026-06-15T09:15:00');
    expect(parseDateTime('06/15/26;101500')).toBe('2026-06-15T10:15:00');
    expect(parseDateTime('20260615;101500')).toBe('2026-06-15T10:15:00');
  });
});
