const {
  trimmedMean, mulberry32, hashSeed, bootstrapHour, benjaminiHochberg,
  splitHalfStability, wilsonLowerBound, wilsonUpperBound, assessHours
} = require('../../src/services/hourOfDayStatsService');

// Synthetic per-trade P&L (chronological): HOUR_14 shaped like a consistently losing hour (mostly small
// losses, a few large winners and losers); HOUR_17 like a small, steadily losing hour.
const HOUR_14 = [-41.25, -62.1, -28.4, -95.75, -18.3, -33.6, 215.4, -310.8, 9.25, 45.1, 12.6, -142.3, 262.75, -37.9, 18.45, -155.2, 7.8, -88.6, -22.15, -104.35, 3.1, -15.7, -26.4, -12.85, -48.9];
const HOUR_17 = [8.4, -39.25, -26.1, -4.35, -11.7, -5.2, -7.9, -9.6, -3.15, -19.8, -13.25, 6.3];

const rowsOf = (values) => values.map((pnl, i) => ({
  time: new Date(Date.UTC(2025, 0, 1 + i)), pnl, r: null, hasStop: false, isBreakeven: false
}));

describe('trimmedMean', () => {
  it('drops floor(0.2n) from each end', () => {
    // n=10 -> drop 2 each end -> mean of 3..8
    expect(trimmedMean([100, -100, 1, 2, 3, 4, 5, 6, 7, 8])).toBeCloseTo(4.5, 5);
  });
  it('is robust to a single outlier', () => {
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10000];
    expect(trimmedMean(v)).toBeCloseTo(5.5, 5); // drops 1,2 and 9,10000 -> mean(3..8)
  });
  it('equals the mean for n < 5 (nothing trimmed)', () => {
    expect(trimmedMean([1, 2, 6])).toBeCloseTo(3, 10);
  });
});

describe('benjaminiHochberg', () => {
  // Benjamini & Hochberg (1995) worked example: 15 p-values, q = 0.05 rejects the 4 smallest.
  const p = [0.0001, 0.0004, 0.0019, 0.0095, 0.0201, 0.0278, 0.0298, 0.0344, 0.0459, 0.3240, 0.4262, 0.5719, 0.6528, 0.7590, 1.0];
  it('rejects the textbook set', () => {
    const rej = benjaminiHochberg(p, 0.05);
    expect(rej.filter(Boolean).length).toBe(4);
    expect(rej.slice(0, 4)).toEqual([true, true, true, true]);
  });
  it('is order independent', () => {
    const shuffled = [...p].reverse();
    expect(benjaminiHochberg(shuffled, 0.05).filter(Boolean).length).toBe(4);
  });
  it('step-up: a larger p can rescue a smaller failing one', () => {
    // sorted: .02 (thr .0333*... m=3,q=.1: .0333,.0667,.1) -> .02 ok, .06 ok, .09 ok
    expect(benjaminiHochberg([0.09, 0.02, 0.06], 0.1)).toEqual([true, true, true]);
    expect(benjaminiHochberg([0.5, 0.6], 0.1)).toEqual([false, false]);
  });
});

describe('seeded determinism', () => {
  it('mulberry32 repeats for the same seed', () => {
    const a = mulberry32(42); const b = mulberry32(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
  it('bootstrap is identical across runs and differs across seeds', () => {
    const x = bootstrapHour(HOUR_17, { B: 500, seed: hashSeed('a') });
    const y = bootstrapHour(HOUR_17, { B: 500, seed: hashSeed('a') });
    const z = bootstrapHour(HOUR_17, { B: 500, seed: hashSeed('b') });
    expect(x).toEqual(y);
    expect(x.ci90).not.toEqual(z.ci90);
  });
});

describe('bootstrap symmetry (negative vs positive side)', () => {
  it('mirroring the data swaps the loss/win probabilities and p-values', () => {
    const neg = bootstrapHour(HOUR_17, { B: 1000, seed: 7 });
    const pos = bootstrapHour(HOUR_17.map(v => -v), { B: 1000, seed: 7 });
    expect(pos.pWinTrimmed).toBeCloseTo(neg.pLossTrimmed, 10);
    expect(pos.pWinMean).toBeCloseTo(neg.pLossMean, 10);
    expect(pos.pPos).toBeCloseTo(neg.pNeg, 10);
  });
});

describe('wilson bounds', () => {
  it('matches known values', () => {
    expect(wilsonLowerBound(1, 1)).toBeCloseTo(0.2065, 3);
    expect(wilsonLowerBound(8, 10)).toBeCloseTo(0.490, 3);
    expect(wilsonUpperBound(8, 10)).toBeCloseTo(0.943, 3);
    expect(wilsonLowerBound(0, 0)).toBe(0);
  });
});

describe('splitHalfStability', () => {
  it('first half gets floor(n/2); sorts by time', () => {
    const rows = [
      { time: '2025-01-03', value: -5 }, { time: '2025-01-01', value: -1 },
      { time: '2025-01-02', value: -2 }, { time: '2025-01-04', value: -3 }, { time: '2025-01-05', value: -4 }
    ];
    const r = splitHalfStability(rows);
    expect(r.firstHalfTotal).toBe(-3); // -1, -2
    expect(r.secondHalfTotal).toBe(-12); // -5, -3, -4
    expect(r.stable).toBe(true);
    expect(r.stablePos).toBe(false);
  });
  it('not stable when one half is positive', () => {
    const r = splitHalfStability([{ time: 1, value: -10 }, { time: 2, value: -10 }, { time: 3, value: 5 }, { time: 4, value: 5 }]);
    expect(r.stable).toBe(false);
  });
  it('detects positive stability', () => {
    expect(splitHalfStability([{ time: 1, value: 3 }, { time: 2, value: 4 }]).stablePos).toBe(true);
  });
});

describe('assessHours', () => {
  const run = (extra = {}) => assessHours({ 14: rowsOf(HOUR_14), 17: rowsOf(HOUR_17), ...extra }, { B: 2000 });

  it('flags the consistently losing hours as avoid (stable, significant)', () => {
    const { hours, meta } = run();
    const h14 = hours.find(h => h.hour === 14);
    const h17 = hours.find(h => h.hour === 17);
    expect(meta.testedHours).toBe(2);
    expect(h14.n).toBe(25);
    expect(h14.losers).toBe(17);
    expect(h14.amounts.total).toBeCloseTo(-670.10, 1);
    expect(h14.pLossTrimmed).toBeGreaterThan(0.95);
    expect(h14.verdict).toBe('avoid');
    expect(h17.verdict).toBe('avoid');
    expect(h14.focusVerdict).toBe('losing');
  });

  it('is deterministic between calls', () => {
    expect(run()).toEqual(run());
  });

  it('notEnoughData below 10 trades', () => {
    const { hours } = run({ 3: rowsOf([-5, -6, -7]) });
    const h3 = hours.find(h => h.hour === 3);
    expect(h3.verdict).toBe('notEnoughData');
    expect(h3.focusVerdict).toBe('notEnoughData');
    expect(h3.p).toBeNull();
  });

  it('positive side mirrors the negative side: a steady winner is "focus"', () => {
    const mirrored = assessHours({ 14: rowsOf(HOUR_17.map(v => -v)), 17: rowsOf(HOUR_17) }, { B: 2000 });
    const win = mirrored.hours.find(h => h.hour === 14);
    const lose = mirrored.hours.find(h => h.hour === 17);
    expect(win.focusVerdict).toBe('focus');
    expect(win.significantPos).toBe(true);
    expect(win.stablePos).toBe(true);
    expect(Math.abs(win.pWinTrimmed - lose.pLossTrimmed)).toBeLessThan(0.02); // seeds differ with the data, so only approximately equal
    expect(lose.verdict).toBe('avoid');
  });

  it('profit from a few big winners is not "focus" (typical trade loses)', () => {
    const values = [-10, -12, -9, -11, -10, -8, -13, -9, -10, -12, -11, -10, 90, 120];
    const { hours } = assessHours({ 13: rowsOf(values) }, { B: 2000 });
    const h = hours[0];
    expect(h.amounts.total).toBeGreaterThan(0);
    expect(h.amounts.trimmedMean).toBeLessThan(0);
    expect(h.focusVerdict).not.toBe('focus');
    expect(h.verdict).toBe('ok');
  });

  it('R mode only uses trades with a stop loss and an r value', () => {
    const rows = rowsOf(HOUR_17).map((r, i) => ({ ...r, r: i % 2 ? -1 : 0.5, hasStop: i < 11 }));
    const { hours } = assessHours({ 17: rows }, { rValueMode: true, B: 500 });
    expect(hours[0].n).toBe(11);
  });

  it('keeps unclear for a loss that could be luck', () => {
    const values = [-5, 6, -4, 5, -3, 4, -6, 5, -2, 3, -4, -4];
    const { hours } = assessHours({ 9: rowsOf(values) }, { B: 2000 });
    expect(['unclear', 'caution']).toContain(hours[0].verdict);
    expect(hours[0].verdict).not.toBe('avoid');
  });
});
