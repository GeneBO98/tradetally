const { compareRates, compareMeans, meanVsZero, majority, compareRanks } = require('../../src/services/insightEvidence');

const sampleOf = values => ({ n: values.length, sum: values.reduce((a, b) => a + b, 0), sq: values.reduce((a, b) => a + b * b, 0) });
const around = (mean, count, swing = 5) => Array.from({ length: count }, (_, i) => mean + (i % 2 ? swing : -swing));

describe('insight evidence grades', () => {
  test('rates need enough trades, a gap beyond noise and at least ten points', () => {
    expect(compareRates(4, 5, 2, 5)).toEqual({ strength: 'none', direction: 'same' });
    expect(compareRates(12, 15, 6, 15)).toEqual({ strength: 'weak', direction: 'higher' });
    expect(compareRates(6, 15, 12, 15)).toEqual({ strength: 'weak', direction: 'lower' });
    // 73% against 40% on fifteen trades each is inside what chance produces.
    expect(compareRates(11, 15, 6, 15).strength).toBe('none');
    expect(compareRates(80, 100, 40, 100).strength).toBe('strong');
    // Significant on paper, but an eight-point gap is too small to act on.
    expect(compareRates(1620, 2000, 1460, 2000).strength).toBe('none');
    // Nearly every trade is a hit: too few misses to compare.
    expect(compareRates(204, 209, 290, 290).strength).toBe('none');
    expect(compareRates(0, 0, 5, 10).strength).toBe('none');
  });

  test('a strong grade needs thirty trades in the smaller group', () => {
    expect(compareRates(29, 29, 0, 100).strength).toBe('weak');
    expect(compareRates(30, 30, 0, 100).strength).toBe('strong');
    expect(compareRates(9, 9, 0, 100).strength).toBe('none');
  });

  test('means are compared against their spread', () => {
    expect(compareMeans(sampleOf(around(-10, 30)), sampleOf(around(10, 30)))).toEqual({ strength: 'strong', direction: 'lower' });
    expect(compareMeans(sampleOf(around(-10, 12)), sampleOf(around(10, 12))).strength).toBe('weak');
    expect(compareMeans(sampleOf(around(-10, 5)), sampleOf(around(10, 5))).strength).toBe('none');
    // One huge loss among small trades does not make a pattern.
    expect(compareMeans(sampleOf([...around(1, 29, 1), -900]), sampleOf(around(1, 30, 1))).strength).toBe('none');
    expect(compareMeans(sampleOf([]), sampleOf(around(1, 30))).strength).toBe('none');
    expect(compareMeans(sampleOf([5, 5, 5]), sampleOf([5, 5, 5])).strength).toBe('none');
  });

  test('a picked bucket has to clear a higher bar than a planned comparison', () => {
    const a = sampleOf(around(-2, 30)), b = sampleOf(around(1.6, 30));
    expect(compareMeans(a, b).strength).toBe('strong');
    expect(compareMeans(a, b, 'picked').strength).toBe('weak');
  });

  test('grades an average against zero and a share against half', () => {
    expect(meanVsZero(sampleOf(around(-8, 30)))).toEqual({ strength: 'strong', direction: 'lower' });
    expect(meanVsZero(sampleOf(around(-0.5, 30))).strength).toBe('none');
    expect(majority(27, 30)).toEqual({ strength: 'strong', direction: 'higher' });
    expect(majority(10, 12).strength).toBe('weak');
    expect(majority(9, 12).strength).toBe('none');
    expect(majority(4, 5).strength).toBe('none');
    expect(majority(520, 1000).strength).toBe('none');
    expect(majority(0, 0).strength).toBe('none');
  });

  test('ranks ignore how extreme a value is', () => {
    const short = Array.from({ length: 30 }, (_, i) => 10 + i % 4), long = Array.from({ length: 30 }, (_, i) => 30 + i % 6);
    expect(compareRanks(long, short)).toEqual({ strength: 'strong', direction: 'higher' });
    expect(compareRanks([...short.slice(0, 29), 100000], short).strength).toBe('none');
    expect(compareRanks([], short).strength).toBe('none');
    expect(compareRanks(short, short).strength).toBe('none');
  });
});
