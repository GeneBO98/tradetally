// Pure ranking / statistics helpers for the hour-of-day sub-analyses
// (win rate, activity). Input rows are /analytics/hours rows. The Avoid / Focus
// verdicts come from the backend assessment (see hourOfDayAssessment.js).

export const MIN_SAMPLE = 5 // win-rate ranking: hours with fewer trades aren't ranked

const num = v => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function normalizeRows(stats) {
  const rows = []
  for (const row of Array.isArray(stats) ? stats : []) {
    const hour = parseInt(row?.hour)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
    const trades = num(row?.total_trades)
    if (trades <= 0) continue
    rows.push({
      hour,
      trades,
      wins: num(row?.winning_trades),
      losses: num(row?.losing_trades),
      breakeven: num(row?.breakeven_trades),
      totalPnl: num(row?.total_pnl),
      avgPnl: num(row?.avg_pnl),
      totalR: num(row?.total_r_value),
      avgR: num(row?.avg_r_value),
      tradesWithR: num(row?.trades_with_r)
    })
  }
  return rows
}

// ---------- Win rate ----------

/**
 * Wilson score interval (Wilson 1927) for a win rate: lower/upper bound as
 * fractions 0-1 at ~95% confidence (z = 1.96). Small samples get wide intervals,
 * so 2 wins in 2 trades does not outrank 40 wins in 50.
 */
export function wilsonBounds(wins, n, z = 1.96) {
  if (!(n > 0)) return { lower: 0, upper: 0 }
  const p = wins / n
  const z2 = z * z
  const denom = 1 + z2 / n
  const centre = (p + z2 / (2 * n)) / denom
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { lower: Math.max(0, centre - margin), upper: Math.min(1, centre + margin) }
}

/**
 * All hours sorted by win rate (desc), with `small` flagged when trades < minSample.
 * best = highest Wilson lower bound ("likely at least"), worst = lowest Wilson upper
 * bound ("likely at most"), among hours with enough trades; they never overlap.
 * Rows carry lower/upper as percents.
 */
export function rankByWinRate(stats, { minSample = MIN_SAMPLE, count = 3 } = {}) {
  const rows = normalizeRows(stats).map(r => ({
    hour: r.hour,
    trades: r.trades,
    wins: r.wins,
    losses: r.losses,
    breakeven: r.breakeven,
    winRate: (r.wins / r.trades) * 100,
    lower: wilsonBounds(r.wins, r.trades).lower * 100,
    upper: wilsonBounds(r.wins, r.trades).upper * 100,
    total: r.totalPnl,
    totalR: r.totalR,
    small: r.trades < minSample
  }))
  rows.sort((a, b) => b.winRate - a.winRate || b.trades - a.trades || a.hour - b.hour)
  const totalTrades = rows.reduce((s, r) => s + r.trades, 0)
  const totalWins = rows.reduce((s, r) => s + r.wins, 0)
  const overall = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0
  const eligible = rows.filter(r => !r.small)
  const byLower = [...eligible].sort((a, b) => b.lower - a.lower || b.trades - a.trades || a.hour - b.hour)
  const best = byLower.slice(0, Math.min(count, Math.ceil(eligible.length / 2)))
  const bestHours = new Set(best.map(r => r.hour))
  const worst = eligible
    .filter(r => !bestHours.has(r.hour))
    .sort((a, b) => a.upper - b.upper || b.trades - a.trades || a.hour - b.hour)
    .slice(0, count)
  return { rows, overall, best, worst, hasSmall: rows.some(r => r.small), minSample, totalTrades }
}

// ---------- Activity ----------

/**
 * Hours sorted by trade count (desc) with share of all trades. `top` = busiest `count`.
 * `topShare` is the combined percent for those hours; `topSpan` is {from,to,contiguous}.
 */
export function rankByActivity(stats, { rValueMode = false, count = 3 } = {}) {
  const rows = normalizeRows(stats).map(r => ({
    hour: r.hour,
    trades: r.trades,
    wins: r.wins,
    losses: r.losses,
    breakeven: r.breakeven,
    total: rValueMode ? r.totalR : r.totalPnl
  }))
  const totalTrades = rows.reduce((s, r) => s + r.trades, 0)
  rows.forEach(r => { r.share = totalTrades > 0 ? (r.trades / totalTrades) * 100 : 0 })
  rows.sort((a, b) => b.trades - a.trades || a.hour - b.hour)
  const top = rows.slice(0, count)
  const topShare = top.reduce((s, r) => s + r.share, 0)
  const topTotal = top.reduce((s, r) => s + r.total, 0)
  const hrs = top.map(r => r.hour).sort((a, b) => a - b)
  const topSpan = hrs.length
    ? { from: hrs[0], to: hrs[hrs.length - 1], contiguous: hrs[hrs.length - 1] - hrs[0] === hrs.length - 1 }
    : null
  return { rows, top, totalTrades, topShare, topTotal, topSpan }
}
