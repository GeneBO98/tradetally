// Grades how far a pattern in a trader's history can be trusted before it is
// shown as a finding. 'none' means say nothing, 'weak' means hedge it and show
// the counts, 'strong' means it can be stated plainly. Every grade needs three
// things: enough trades in the smaller group, a gap larger than sampling noise
// (a z-score), and a gap large enough to matter (an effect size).

const MIN_GROUP = { weak: 10, strong: 30 };
const Z = {
  // Two groups compared head to head: 5% and 1% two-sided. The section shows
  // about ten such comparisons at once, so a looser weak bar would hand most
  // accounts a chance finding.
  pair: { weak: 1.96, strong: 2.58 },
  // The best or worst of several buckets was chosen after looking at all of
  // them, so one will always stand out. These are the pair levels corrected
  // for five picks.
  picked: { weak: 2.58, strong: 3.09 }
};
const MIN_RATE_GAP = 0.10; // ten percentage points
const MIN_MEAN_GAP = 0.2; // in standard deviations (Cohen's d)

function grade(z, smallest, matters, level) {
  if (!Number.isFinite(z) || !matters) return 'none';
  const size = Math.abs(z), bar = Z[level] || Z.pair;
  if (smallest >= MIN_GROUP.strong && size >= bar.strong) return 'strong';
  if (smallest >= MIN_GROUP.weak && size >= bar.weak) return 'weak';
  return 'none';
}

// `direction` describes the first group relative to the second.
function finding(strength, gap) {
  return { strength, direction: strength === 'none' ? 'same' : gap > 0 ? 'higher' : 'lower' };
}

// Is the share of hits different between two groups? (win rate, note rate)
function compareRates(aHits, aTotal, bHits, bTotal, level = 'pair') {
  const gap = aHits / aTotal - bHits / bTotal;
  const pooled = (aHits + bHits) / (aTotal + bTotal);
  const smallest = Math.min(aTotal, bTotal);
  // The normal approximation needs about five expected hits and misses per group.
  const countable = smallest * Math.min(pooled, 1 - pooled) >= 5;
  const z = gap / Math.sqrt(pooled * (1 - pooled) * (1 / aTotal + 1 / bTotal));
  return finding(grade(z, smallest, countable && Math.abs(gap) >= MIN_RATE_GAP, level), gap);
}

// Is one share clearly above or below half? (most winners kept running)
function majority(hits, total, level = 'pair') {
  const gap = hits / total - 0.5;
  const z = (hits - total / 2) / Math.sqrt(total / 4);
  return finding(grade(z, total, Math.abs(gap) >= MIN_RATE_GAP, level), gap);
}

const variance = s => s.n > 1 ? Math.max(0, (s.sq - s.sum * s.sum / s.n) / (s.n - 1)) : NaN;

// Is the average different between two groups? Samples are { n, sum, sq }.
function compareMeans(a, b, level = 'pair') {
  const gap = a.sum / a.n - b.sum / b.n;
  const va = variance(a), vb = variance(b);
  const z = gap / Math.sqrt(va / a.n + vb / b.n);
  const spread = Math.sqrt(((a.n - 1) * va + (b.n - 1) * vb) / (a.n + b.n - 2));
  return finding(grade(z, Math.min(a.n, b.n), Math.abs(gap) / spread >= MIN_MEAN_GAP, level), gap);
}

// Is the average clearly above or below zero?
function meanVsZero(a, level = 'pair') {
  const mean = a.sum / a.n, spread = Math.sqrt(variance(a));
  const z = mean / (spread / Math.sqrt(a.n));
  return finding(grade(z, a.n, Math.abs(mean) / spread >= MIN_MEAN_GAP, level), mean);
}

// Do values in one list tend to be larger than in the other? A rank test
// (Mann-Whitney), so a few extreme values cannot decide it.
function compareRanks(xs, ys, level = 'pair') {
  const n = xs.length, m = ys.length;
  if (!n || !m) return finding('none', 0);
  const all = [...xs.map(value => ({ value, x: true })), ...ys.map(value => ({ value, x: false }))]
    .sort((p, q) => p.value - q.value);
  let rankSum = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j < all.length && all[j].value === all[i].value) j++;
    const rank = (i + j + 1) / 2; // average rank of the tied run
    for (let k = i; k < j; k++) if (all[k].x) rankSum += rank;
    i = j;
  }
  const u = rankSum - n * (n + 1) / 2;
  const gap = u / (n * m) - 0.5; // chance an x beats a y, minus one half
  const z = (u - n * m / 2) / Math.sqrt(n * m * (n + m + 1) / 12);
  return finding(grade(z, Math.min(n, m), Math.abs(gap) >= MIN_RATE_GAP, level), gap);
}

// Shown after a finding with weak evidence, wherever it appears.
const CAUTION = 'The evidence for this is limited, so it could be chance.';
const isGraded = strength => strength === 'weak' || strength === 'strong';
// The sentence for a graded finding: plain when strong, cautioned when weak, empty otherwise.
function worded(strength, plain) {
  if (strength === 'strong') return plain;
  return strength === 'weak' ? `${plain} ${CAUTION}` : '';
}

module.exports = { MIN_GROUP, CAUTION, isGraded, worded, compareRates, compareMeans, meanVsZero, majority, compareRanks };
