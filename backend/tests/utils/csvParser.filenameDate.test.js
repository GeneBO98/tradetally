const { extractDateFromFilename } = require('../../src/utils/csv/shared');
const { parseCSV } = require('../../src/utils/csvParser');

describe('extractDateFromFilename', () => {
  test.each([
    ['trades_2026-05-02.csv', '2026-05-02'],
    ['2026-05-02_trades.csv', '2026-05-02'],
    ['AXIL_2026_05_02.csv', '2026-05-02'],
    ['acct_20269999-20260502.csv', '2026-05-02'],
    ['U20260502-20261215.csv', '2026-12-15'],
    ['orders_20240229_final.csv', '2024-02-29'],
    ['orders_20260502.csv', '2026-05-02'],
    ['tradeLog_05_02_2026.csv', '2026-05-02'],
    ['AXIL-2026-05-02.csv', '2026-05-02'],
    ['trades 05-02-2026.csv', '2026-05-02']
  ])('reads the date in %s', (fileName, expected) => {
    expect(extractDateFromFilename(fileName)).toBe(expected);
  });

  test.each(['U20260502.csv', '20260502A.csv', 'orders_20260230.csv', 'orders_02_29_2026.csv'])
    ('rejects identifiers and impossible dates in %s', fileName => {
      expect(extractDateFromFilename(fileName)).toBeNull();
    });

  test('does not read a date out of a longer digit run', () => {
    expect(extractDateFromFilename('account_9120260502.csv')).toBeNull();
  });
});

describe('time-only generic rows with an underscore-delimited filename date', () => {
  test('uses the filename date for the trades', async () => {
    const csv = [
      'Symbol,Price,Qty,Time,Side',
      'AXIL,8.26,20,08:08:48,B',
      'AXIL,9.70,20,08:14:39,S'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      fileName: 'AXIL_2026-05-02.csv',
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades.length).toBeGreaterThan(0);
    expect(result.trades.every(trade => trade.tradeDate === '2026-05-02')).toBe(true);
    expect(result.trades.some(trade => trade.entryTime === '2026-05-02T08:08:48')).toBe(true);
  });
});
