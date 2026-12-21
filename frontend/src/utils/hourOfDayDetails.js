// Pure helpers for the Hour of Day "Details" tab and the win-rate card line.
// Input rows are /analytics/hours rows. Win rate = winning_trades / total_trades
// (breakeven trades count as non-wins, matching the rest of the hour views).
// The break-even win rate is derived from wins and losses only, so it is
// compared with decidedWinRate = wins / (wins + losses).

const numOrNull = v => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Payoff metrics from an average win (>0) and average loss (<0, sign ignored).
 * Returns nulls when either side is missing (no wins or no losses).
 * breakEvenWinRate is the win rate (percent) at which average win and average
 * loss sizes give zero expectancy: |loss| / (win + |loss|).
 */
export function payoffMetrics(avgWin, avgLoss) {
  const win = numOrNull(avgWin)
  const loss = numOrNull(avgLoss)
  if (win === null || loss === null || win <= 0 || loss === 0) return { payoff: null, breakEvenWinRate: null }
  const lossAbs = Math.abs(loss)
  return { payoff: win / lossAbs, breakEvenWinRate: (lossAbs / (win + lossAbs)) * 100 }
}

/** One row per hour (ascending) with everything the Details table needs. */
export function buildHourDetails(stats, { rValueMode = false } = {}) {
  const rows = []
  for (const row of Array.isArray(stats) ? stats : []) {
    const hour = parseInt(row?.hour)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
    const trades = Number(row?.total_trades) || 0
    if (trades <= 0) continue
    const wins = Number(row?.winning_trades) || 0
    const losses = Number(row?.losing_trades) || 0
    const winRate = (wins / trades) * 100
    const decidedWinRate = wins + losses > 0 ? (wins / (wins + losses)) * 100 : null
    const avgWin = numOrNull(rValueMode ? row?.avg_win_r : row?.avg_win_pnl)
    const avgLoss = numOrNull(rValueMode ? row?.avg_loss_r : row?.avg_loss_pnl)
    const { payoff, breakEvenWinRate } = payoffMetrics(avgWin, avgLoss)
    const total = numOrNull(rValueMode ? row?.total_r_value : row?.total_pnl)
    const avg = numOrNull(rValueMode ? row?.avg_r_value : row?.avg_pnl)
    const top2 = numOrNull(rValueMode ? row?.top2_r : row?.top2_pnl)
    const n = rValueMode ? Number(row?.trades_with_r) || 0 : trades
    rows.push({
      hour,
      trades,
      wins,
      breakeven: Number(row?.breakeven_trades) || 0,
      winRate,
      decidedWinRate,
      avgWin,
      avgLoss,
      payoff,
      breakEvenWinRate,
      beatsBreakEven: breakEvenWinRate === null || decidedWinRate === null ? null : decidedWinRate >= breakEvenWinRate,
      total,
      avg,
      withoutTop2: n >= 3 && total !== null && top2 !== null ? total - top2 : null,
      raw: row
    })
  }
  rows.sort((a, b) => a.hour - b.hour)
  return rows
}

const NULLS_LAST = (a, b) => (a === null) - (b === null)

/** Sort rows by a numeric column key; nulls always last. dir: 'asc' | 'desc'. */
export function sortDetails(rows, key, dir = 'asc') {
  const sign = dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = numOrNull(a[key])
    const bv = numOrNull(b[key])
    return NULLS_LAST(av, bv) || (av === null ? 0 : (av - bv) * sign) || a.hour - b.hour
  })
}
