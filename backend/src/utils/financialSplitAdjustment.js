/**
 * Puts share counts and EPS from annual reports on today's share basis.
 *
 * Reports state both as they were when filed, while quotes and year-end prices
 * are already adjusted for later splits. Mixing the two makes a 4-for-1 split
 * look like 300% dilution and a quarter of the real P/E. Providers differ in
 * how many older years they restate, so where the basis changes is read from
 * the data and only the size of the step comes from the split history.
 */

// Smaller changes between two years are buybacks and issuance, not a basis change.
const SUSPICIOUS_STEP = 1.25;
// Splits big enough to recognise without a dated record of them.
const COMMON_SPLITS = [2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 40, 50];
const INFERENCE_TOLERANCE = 0.06;

const positive = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
const distance = (a, b) => Math.abs(Math.log(a / b));
const isStep = (ratio) => distance(ratio, 1) > Math.log(SUSPICIOUS_STEP);

function inferSplit(ratio) {
  const size = ratio >= 1 ? ratio : 1 / ratio;
  const match = COMMON_SPLITS.find((split) => Math.abs(size / split - 1) <= INFERENCE_TOLERANCE);
  if (!match) return 1;
  return ratio >= 1 ? match : 1 / match;
}

const epsShareRatio = (year, shares) => {
  const eps = Number(year.eps);
  const income = Number(year.netIncome);
  if (!shares || !eps || !income || Math.sign(eps) !== Math.sign(income)) return null;
  return eps / (income / shares);
};

/** Whether any figure looks like it is on another share basis, so the split history is worth fetching. */
function needsSplitHistory(annualData, currentShares) {
  let newer = positive(currentShares);
  for (const year of annualData) {
    const shares = positive(year.sharesOutstanding);
    if (newer && shares && isStep(newer / shares)) return true;
    const ratio = epsShareRatio(year, shares || positive(currentShares));
    if (ratio && isStep(ratio)) return true;
    if (shares) newer = shares;
  }
  return false;
}

/**
 * @param {Array<{fiscalYear, sharesOutstanding, eps, netIncome}>} annualData - newest first
 * @param {number|null} currentShares - shares outstanding today
 * @param {Array<{date: string, ratio: number}>} splits - known splits, ratio = new shares per old share
 * @returns {Array<object>} copies of annualData with adjusted sharesOutstanding and eps
 */
function adjustForSplits(annualData, currentShares, splits = []) {
  const unused = [...splits].sort((a, b) => b.date.localeCompare(a.date));
  let newer = positive(currentShares);
  let newerIsAnnual = false;
  let shareFactor = 1;

  return annualData.map((year) => {
    const shares = positive(year.sharesOutstanding);
    if (newer && shares && isStep(newer / shares)) {
      // Known splits first: keep each one that explains part of the step.
      let explained = 1;
      for (const split of [...unused]) {
        if (split.date < `${year.fiscalYear}-01-01`) continue;
        const step = newer / shares;
        if (distance(step, explained * split.ratio) < distance(step, explained)) {
          explained *= split.ratio;
          unused.splice(unused.indexOf(split), 1);
        }
      }
      // Today's count can be another share class or listing, so without a
      // record of a split only a step between two reports is taken as one.
      if (explained === 1 && newerIsAnnual) explained = inferSplit(newer / shares);
      shareFactor *= explained;
    }
    if (shares) {
      newer = shares;
      newerIsAnnual = true;
    }

    const adjustedShares = shares ? shares * shareFactor : null;
    const adjusted = { ...year };
    if (adjustedShares) adjusted.sharesOutstanding = adjustedShares;

    // EPS is not always restated together with the share count. Take the basis
    // on which it agrees with net income over the adjusted shares.
    const laterSplits = splits
      .filter((split) => split.date > `${year.fiscalYear}-12-31`)
      .reduce((product, split) => product * split.ratio, 1);
    const ratio = epsShareRatio(year, adjustedShares || positive(currentShares));
    if (ratio) {
      const epsFactor = [1, shareFactor, laterSplits]
        .reduce((best, factor) => (distance(ratio, factor) < distance(ratio, best) ? factor : best));
      adjusted.eps = Number(year.eps) / epsFactor;
    }
    return adjusted;
  });
}

module.exports = { adjustForSplits, needsSplitHistory };
