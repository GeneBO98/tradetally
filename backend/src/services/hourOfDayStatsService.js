'use strict';

/**
 * Hour-of-day assessment: which hours to avoid / focus on, decided with
 * established statistics instead of an ad-hoc rule. Pure functions, no DB.
 *
 * Methods (look these up):
 *  - Trimmed mean (Tukey / Wilcox): the mean after dropping the best and worst
 *    20% of trades, so one or two huge trades cannot decide an hour.
 *    Wilcox, "Introduction to Robust Estimation and Hypothesis Testing";
 *    Yuen (1974) for trimmed-mean inference.
 *  - Bootstrap (Efron 1979): resample the hour's trades with replacement B times
 *    and see how often the trimmed mean (or mean) is still below / above zero.
 *    The percentile interval of the resampled means is a 90% confidence
 *    interval for the average trade (Efron & Tibshirani, "An Introduction to
 *    the Bootstrap", ch. 13).
 *  - Benjamini-Hochberg (1995) false-discovery-rate control across all hours
 *    tested at once, because testing 9-24 hours at once guarantees that a few
 *    would look bad (or good) purely by chance.
 *  - Split-half stability: an out-of-sample style check - an hour must be
 *    negative (positive) in BOTH chronological halves of the period.
 *  - Wilson (1927) score interval for win rates, so small samples do not
 *    dominate a win-rate ranking.
 *
 * Performance: bootstrapping is O(B * N log N) per hour (B resamples, each
 * sorted to trim). With B = 5000 and a few hundred trades per hour this is
 * well under a second; it is fetched only when the Avoid/Focus tab is opened
 * and the endpoint result is cached.
 */

const DEFAULTS = {
  B: 5000, // bootstrap resamples
  q: 0.10, // Benjamini-Hochberg false discovery rate
  minSample: 10, // hours with fewer trades are not judged
  trim: 0.2, // trimmed mean proportion (each end)
  likelyLossThreshold: 0.80 // pLossTrimmed / pWinTrimmed for "caution" / "promising"
};

const sum = (arr) => {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s;
};

/** Mean after dropping floor(prop * n) values from each end. */
function trimmedMean(values, prop = DEFAULTS.trim) {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  return trimmedMeanSorted(sorted, prop);
}

function trimmedMeanSorted(sorted, prop = DEFAULTS.trim) {
  const n = sorted.length;
  if (n === 0) return 0;
  const g = Math.floor(prop * n);
  let s = 0;
  for (let i = g; i < n - g; i++) s += sorted[i];
  return s / (n - 2 * g);
}

function median(values) {
  const n = values.length;
  if (n === 0) return 0;
  const s = Float64Array.from(values).sort();
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** Small fast seeded PRNG (mulberry32). Returns a function giving floats in [0, 1). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 32-bit FNV-1a string hash, used to derive a deterministic seed. */
function hashSeed(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  const idx = Math.min(n - 1, Math.max(0, Math.floor(p * n)));
  return sortedAsc[idx];
}

/**
 * Bootstrap one hour's values. Deterministic for a given seed.
 * One-sided p-values (Davison & Hinkley add-one form):
 *   pNeg: for "trimmed mean < 0" = (count(trimmed_b >= 0) + 1) / (B + 1)
 *   pPos: for "trimmed mean > 0" = (count(trimmed_b <= 0) + 1) / (B + 1)
 */
function bootstrapHour(values, { B = DEFAULTS.B, seed = 1, trim = DEFAULTS.trim } = {}) {
  const n = values.length;
  const data = Float64Array.from(values);
  const rand = mulberry32(seed);
  const means = new Float64Array(B);
  const sample = new Float64Array(n);
  let lossTrim = 0;
  let winTrim = 0;
  let lossMean = 0;
  let winMean = 0;
  let notNegTrim = 0;
  let notPosTrim = 0;
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      const v = data[(rand() * n) | 0];
      sample[i] = v;
      s += v;
    }
    const m = s / n;
    means[b] = m;
    if (m < 0) lossMean++;
    else if (m > 0) winMean++;
    sample.sort();
    const tm = trimmedMeanSorted(sample, trim);
    if (tm < 0) lossTrim++;
    else if (tm > 0) winTrim++;
    if (tm >= 0) notNegTrim++;
    if (tm <= 0) notPosTrim++;
  }
  means.sort();
  return {
    B,
    ci90: [percentile(means, 0.05), percentile(means, 0.95)],
    pLossMean: lossMean / B,
    pLossTrimmed: lossTrim / B,
    pWinMean: winMean / B,
    pWinTrimmed: winTrim / B,
    pNeg: (notNegTrim + 1) / (B + 1),
    pPos: (notPosTrim + 1) / (B + 1)
  };
}

/**
 * Benjamini-Hochberg step-up procedure. Returns an array of booleans (same
 * order as pValues): true = rejected at false discovery rate q.
 */
function benjaminiHochberg(pValues, q = DEFAULTS.q) {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  let cutoff = -1;
  for (let k = 0; k < m; k++) {
    if (order[k].p <= ((k + 1) / m) * q) cutoff = k;
  }
  const out = new Array(m).fill(false);
  for (let k = 0; k <= cutoff; k++) out[order[k].i] = true;
  return out;
}

/**
 * Split the (chronologically sorted) values in two halves; the first half gets
 * floor(n / 2). stable = both halves negative, stablePos = both positive.
 * rows: [{ time, value }] in any order.
 */
function splitHalfStability(rows) {
  const sorted = rows
    .map((r, idx) => ({ ...r, idx, t: r.time instanceof Date ? r.time.getTime() : new Date(r.time).getTime() }))
    .sort((a, b) => (a.t - b.t) || (a.idx - b.idx));
  const half = Math.floor(sorted.length / 2);
  const firstHalfTotal = sum(sorted.slice(0, half).map(r => r.value));
  const secondHalfTotal = sum(sorted.slice(half).map(r => r.value));
  return {
    firstHalfTotal,
    secondHalfTotal,
    stable: firstHalfTotal < 0 && secondHalfTotal < 0,
    stablePos: firstHalfTotal > 0 && secondHalfTotal > 0
  };
}

function wilsonBounds(wins, n, z = 1.96) {
  if (!(n > 0)) return { lower: 0, upper: 0 };
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lower: Math.max(0, centre - margin), upper: Math.min(1, centre + margin) };
}
const wilsonLowerBound = (wins, n, z = 1.96) => wilsonBounds(wins, n, z).lower;
const wilsonUpperBound = (wins, n, z = 1.96) => wilsonBounds(wins, n, z).upper;

const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

/**
 * Assess every hour for one mode.
 * rowsByHour: { [hour]: [{ time, pnl, r, hasStop, isBreakeven }] }
 *   (a Map is accepted too). n = rows with a pnl; in R mode rows with an
 *   r value AND a stop loss.
 * Returns { hours: [block...], meta }. Each block:
 *   hour, n, winners, losers, pLossMean, pLossTrimmed, pWinMean, pWinTrimmed,
 *   p, pPos, significant, significantPos, stable, stablePos, verdict,
 *   focusVerdict, and `amounts` (opts.amountsKey) holding the values that
 *   are money in P&L mode: total, mean, trimmedMean, median, best, worst,
 *   ci90, firstHalfTotal, secondHalfTotal.
 * verdict (avoid side): notEnoughData | ok | avoid | caution | unclear
 * focusVerdict:         notEnoughData | losing | focus | promising | unclear
 */
function assessHours(rowsByHour, opts = {}) {
  const {
    rValueMode = false,
    B = DEFAULTS.B,
    q = DEFAULTS.q,
    minSample = DEFAULTS.minSample,
    amountsKey = 'amounts'
  } = opts;

  const entries = rowsByHour instanceof Map ? [...rowsByHour.entries()] : Object.entries(rowsByHour || {});
  const blocks = [];
  for (const [hourKey, rows] of entries) {
    const hour = Number(hourKey);
    const usable = [];
    for (const row of rows || []) {
      const value = rValueMode ? (row.hasStop ? num(row.r) : NaN) : num(row.pnl);
      if (Number.isFinite(value)) usable.push({ value, time: row.time, isBreakeven: Boolean(row.isBreakeven) });
    }
    const values = usable.map(u => u.value);
    const n = values.length;
    const total = sum(values);
    const block = {
      hour,
      n,
      winners: usable.filter(u => !u.isBreakeven && u.value > 0).length,
      losers: usable.filter(u => !u.isBreakeven && u.value < 0).length,
      pLossMean: null,
      pLossTrimmed: null,
      pWinMean: null,
      pWinTrimmed: null,
      p: null,
      pPos: null,
      significant: false,
      significantPos: false,
      stable: false,
      stablePos: false,
      verdict: 'notEnoughData',
      focusVerdict: 'notEnoughData',
      [amountsKey]: {
        total,
        mean: n ? total / n : 0,
        trimmedMean: n ? trimmedMean(values) : 0,
        median: median(values),
        best: n ? Math.max(...values) : 0,
        worst: n ? Math.min(...values) : 0,
        ci90: null,
        firstHalfTotal: null,
        secondHalfTotal: null
      }
    };
    block._values = values;
    block._usable = usable;
    blocks.push(block);
  }

  const testable = blocks.filter(b => b.n >= minSample);
  for (const b of testable) {
    const seed = hashSeed(`${rValueMode ? 'r' : 'pnl'}|${b.hour}|${b.n}|${Math.round(b[amountsKey].total * 100)}`);
    const boot = bootstrapHour(b._values, { B, seed });
    const split = splitHalfStability(b._usable.map(u => ({ time: u.time, value: u.value })));
    Object.assign(b, {
      pLossMean: boot.pLossMean,
      pLossTrimmed: boot.pLossTrimmed,
      pWinMean: boot.pWinMean,
      pWinTrimmed: boot.pWinTrimmed,
      p: boot.pNeg,
      pPos: boot.pPos,
      stable: split.stable,
      stablePos: split.stablePos
    });
    b[amountsKey].ci90 = boot.ci90;
    b[amountsKey].firstHalfTotal = split.firstHalfTotal;
    b[amountsKey].secondHalfTotal = split.secondHalfTotal;
  }

  // Benjamini-Hochberg runs separately for each direction, across all tested hours.
  const sigNeg = benjaminiHochberg(testable.map(b => b.p), q);
  const sigPos = benjaminiHochberg(testable.map(b => b.pPos), q);
  testable.forEach((b, i) => {
    b.significant = sigNeg[i];
    b.significantPos = sigPos[i];
    const t = b[amountsKey].total;
    if (t >= 0) {
      b.verdict = 'ok';
    } else if (b.significant && b.stable) {
      b.verdict = 'avoid';
    } else if (b.significant || b.pLossTrimmed >= DEFAULTS.likelyLossThreshold) {
      b.verdict = 'caution';
    } else {
      b.verdict = 'unclear';
    }
    if (t <= 0) {
      b.focusVerdict = 'losing';
    } else if (b.significantPos && b.stablePos) {
      b.focusVerdict = 'focus';
    } else if (b.significantPos || b.pWinTrimmed >= DEFAULTS.likelyLossThreshold) {
      b.focusVerdict = 'promising';
    } else {
      b.focusVerdict = 'unclear';
    }
  });

  for (const b of blocks) {
    delete b._values;
    delete b._usable;
  }
  blocks.sort((a, b) => a.hour - b.hour);
  return {
    hours: blocks,
    meta: { method: 'bootstrap-trimmed-mean+BH', B, q, minSample, testedHours: testable.length }
  };
}

module.exports = {
  DEFAULTS,
  trimmedMean,
  median,
  mulberry32,
  hashSeed,
  bootstrapHour,
  benjaminiHochberg,
  splitHalfStability,
  wilsonLowerBound,
  wilsonUpperBound,
  assessHours
};
