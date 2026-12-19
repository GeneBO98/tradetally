const { parseNumeric } = require('../../src/utils/csv/shared');
const { parseCSV } = require('../../src/utils/csvParser');

// Swedish, Norwegian, Finnish and other CLDR locales write negatives with
// U+2212 MINUS SIGN: new Intl.NumberFormat('sv-SE').format(-125.5) === '−125,5'.
describe('parseNumeric with a Unicode minus sign', () => {
  test.each([
    ['\u2212125,50', -125.5],
    ['\u22121\u00a0234,50', -1234.5],
    ['\u221212.75 USD', -12.75],
    ['SEK \u22120,75', -0.75]
  ])('reads %s as negative', (value, expected) => {
    expect(parseNumeric(value)).toBe(expected);
  });

  test('matches the locale formatter output', () => {
    const formatted = new Intl.NumberFormat('sv-SE').format(-1234.5);
    expect(parseNumeric(formatted)).toBe(-1234.5);
  });
});

describe('generic completed trades with a Unicode minus P&L', () => {
  test('keeps a loss negative', async () => {
    const csv = [
      'Symbol;Side;Entry Time;Exit Time;Entry Price;Exit Price;Quantity;P&L',
      'VOLV-B;Long;2026-03-02 09:15:00;2026-03-02 11:40:00;268,40;255,85;10;\u2212125,50'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].exitPrice).toBe(255.85);
    expect(result.trades[0].pnl).toBe(-125.5);
  });
});
