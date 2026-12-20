// Negative numbers in trade and analytics exports must stay numbers.
// A plain number cannot run as a formula, so it needs no quote prefix.

const { escapeCsv } = require('../../src/utils/csvEscape');

describe('escapeCsv keeps plain negative numbers numeric', () => {
  test('negative numeric strings from PostgreSQL are written as-is', () => {
    expect(escapeCsv('-125.50000000')).toBe('-125.50000000');
    expect(escapeCsv('-.5')).toBe('-.5');
    expect(escapeCsv('-1.25E+3')).toBe('-1.25E+3');
    expect(escapeCsv('-3')).toBe('-3');
    expect(escapeCsv('-0.0025')).toBe('-0.0025');
  });

  test('negative JavaScript numbers are written as-is', () => {
    expect(escapeCsv(-125.5)).toBe('-125.5');
    expect(escapeCsv(-1e-7)).toBe('-1e-7');
  });

  test.each(['+123', '+15551234567', '-1.', '-1e', '-1e+', '-1e-2+3'])('keeps the protective prefix for %s', value => {
    expect(escapeCsv(value)).toBe("'" + value);
  });

  test('values that only start like a number are still prefixed', () => {
    expect(escapeCsv('-2+5*cmd')).toBe(`'-2+5*cmd`);
    expect(escapeCsv('-1-1')).toBe(`'-1-1`);
    expect(escapeCsv('-1,5')).toBe(`"'-1,5"`);
    expect(escapeCsv('-')).toBe(`'-`);
    expect(escapeCsv('-1\n=2')).toBe(`"'-1\n=2"`);
  });
});
