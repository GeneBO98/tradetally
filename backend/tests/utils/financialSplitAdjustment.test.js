const { adjustForSplits, needsSplitHistory } = require('../../src/utils/financialSplitAdjustment');

// 100M old shares, 5% bought back a year, 4-for-1 split in June 2024.
const year = (fiscalYear, sharesOutstanding, eps, netIncome = 400e6) => ({ fiscalYear, sharesOutstanding, eps, netIncome });
const SPLIT = [{ date: '2024-06-10', ratio: 4 }];
const shares = (rows) => rows.map((row) => Math.round(row.sharesOutstanding / 1e6));

describe('adjustForSplits', () => {
  test('brings years before a known split onto the current basis and keeps the real change', () => {
    const rows = [year(2025, 380e6, 1.05), year(2024, 390e6, 1.03), year(2023, 100e6, 4), year(2022, 105e6, 3.81)];
    const adjusted = adjustForSplits(rows, 376e6, SPLIT);

    expect(shares(adjusted)).toEqual([380, 390, 400, 420]);
    expect(adjusted.map((row) => Number(row.eps.toFixed(2)))).toEqual([1.05, 1.03, 1, 0.95]);
  });

  test('uses the exact ratio of a 3-for-2 split', () => {
    const adjusted = adjustForSplits([year(2025, 150e6, 2.67), year(2024, 102e6, 3.92)], 150e6, [{ date: '2025-03-01', ratio: 1.5 }]);
    expect(shares(adjusted)).toEqual([150, 153]);
    expect(adjusted[1].eps).toBeCloseTo(3.92 / 1.5, 6);
  });

  test('does not adjust years the provider already restated', () => {
    const rows = [year(2025, 380e6, 1.05), year(2024, 390e6, 1.03), year(2023, 400e6, 1), year(2022, 105e6, 3.81)];
    expect(shares(adjustForSplits(rows, 376e6, SPLIT))).toEqual([380, 390, 400, 420]);
  });

  test('adjusts EPS on its own when only the share count was restated', () => {
    const adjusted = adjustForSplits([year(2025, 400e6, 1), year(2023, 400e6, 4)], 400e6, SPLIT);
    expect(shares(adjusted)).toEqual([400, 400]);
    expect(adjusted[1].eps).toBe(1);
  });

  test('handles a split after the latest annual report', () => {
    const adjusted = adjustForSplits([year(2023, 100e6, 4), year(2022, 105e6, 3.81)], 396e6, SPLIT);
    expect(shares(adjusted)).toEqual([400, 420]);
  });

  test('combines several splits and a reverse split', () => {
    const splits = [{ date: '2022-07-18', ratio: 20 }, { date: '2025-02-01', ratio: 0.5 }];
    const adjusted = adjustForSplits([year(2025, 1000e6, 0.4), year(2024, 2000e6, 0.2), year(2021, 100e6, 4)], 1000e6, splits);
    expect(shares(adjusted)).toEqual([1000, 1000, 1000]);
    expect(adjusted.map((row) => Number(row.eps.toFixed(3)))).toEqual([0.4, 0.4, 0.4]);
  });

  test('recognises a common split between two reports when there is no history', () => {
    expect(shares(adjustForSplits([year(2025, 392e6, 1.02), year(2024, 100e6, 4)], 390e6, []))).toEqual([392, 400]);
  });

  test('leaves dilution, buybacks and another share class alone', () => {
    // 1.6x issuance and 2.6x issuance are not splits.
    expect(shares(adjustForSplits([year(2025, 260e6, 1.54), year(2024, 100e6, 4), year(2023, 62e6, 6.45)], 260e6, []))).toEqual([260, 100, 62]);
    // Today's count is for one of two classes.
    expect(shares(adjustForSplits([year(2025, 400e6, 1), year(2024, 410e6, 0.98)], 200e6, []))).toEqual([400, 410]);
  });

  test('ignores missing or malformed figures', () => {
    const rows = [year(2025, null, null, null), year(2024, 100e6, null), year(2023, 'x', 4)];
    expect(adjustForSplits(rows, null, SPLIT)[1]).toEqual(rows[1]);
    expect(adjustForSplits([], 1, SPLIT)).toEqual([]);
  });
});

test('needsSplitHistory only asks when a figure is out of line', () => {
  expect(needsSplitHistory([year(2025, 380e6, 1.05), year(2024, 400e6, 1)], 376e6)).toBe(false);
  expect(needsSplitHistory([year(2025, 380e6, 1.05), year(2024, 100e6, 4)], 376e6)).toBe(true);
  expect(needsSplitHistory([year(2025, 400e6, 1), year(2024, 400e6, 4)], 400e6)).toBe(true);
});
