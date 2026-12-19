// Kestner's 1996 K-ratio uses the fitted equity slope divided by the
// standard error of the slope times sqrt(n). Snapshots need not be evenly
// spaced, so regress account equity on elapsed calendar days.
function equityStatistics(snapshots) {
  const n = snapshots.length;
  if (n < 3) return null;
  const origin = Date.parse(snapshots[0].snapshot_date);
  const points = [];
  let mean_day = 0;
  let mean_equity = 0;
  let average_return = 0;
  let return_squares = 0;
  let return_count = 0;

  for (const snapshot of snapshots) {
    const day = (Date.parse(snapshot.snapshot_date) - origin) / 86400000;
    const equity = Number(snapshot.equity_amount);
    if (!Number.isFinite(day) || !Number.isFinite(equity) || snapshot.equity_amount == null) return null;
    const previous = points.at(-1)?.equity;
    if (previous > 0) {
      const change = (equity - previous) / previous;
      const difference = change - average_return;
      average_return += difference / ++return_count;
      return_squares += difference * (change - average_return);
    }
    mean_day += day / n;
    mean_equity += equity / n;
    points.push({ day, equity });
  }

  let day_squares = 0;
  let covariance = 0;
  for (const { day, equity } of points) {
    day_squares += (day - mean_day) ** 2;
    covariance += (day - mean_day) * (equity - mean_equity);
  }
  if (!day_squares) return null;
  const slope = covariance / day_squares;
  let residual_squares = 0;
  for (const { day, equity } of points) {
    residual_squares += ((equity - mean_equity) - slope * (day - mean_day)) ** 2;
  }
  const standard_error = Math.sqrt(residual_squares / (n - 2) / day_squares);
  // Perfectly straight lines have zero residual variance. Suppress floating
  // point noise for exact fits instead of displaying an enormous ratio.
  const noise = Number.EPSILON * Math.max(1, Math.abs(mean_equity)) * n;
  return {
    k_ratio: Math.sqrt(residual_squares) <= noise ? null : slope / (standard_error * Math.sqrt(n)),
    average_return: return_count ? average_return : null,
    standard_deviation: return_count ? Math.sqrt(return_squares / return_count) : null
  };
}

module.exports = equityStatistics;
