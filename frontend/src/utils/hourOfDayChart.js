// Pure helpers for the hour-of-day "where do I lose / make money" view.

export function formatHourLabel(hour, use12Hour) {
  const h = parseInt(hour)
  if (use12Hour) {
    if (h === 0) return '12:00 AM'
    if (h < 12) return `${h}:00 AM`
    if (h === 12) return '12:00 PM'
    return `${h - 12}:00 PM`
  }
  return `${String(h).padStart(2, '0')}:00`
}

/**
 * Maps /analytics/hours rows to {hour, trades, winRate, total, avg}, sorted by
 * total ascending (biggest loss first). Only hours that have trades are kept.
 * In R mode total/avg come from the R-multiple fields.
 */
export function rankHours(stats, { rValueMode = false } = {}) {
  const rows = []
  for (const row of Array.isArray(stats) ? stats : []) {
    const hour = parseInt(row?.hour)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
    const trades = Number(row?.total_trades) || 0
    if (trades <= 0) continue
    const wins = Number(row?.winning_trades) || 0
    rows.push({
      hour,
      trades,
      winRate: (wins / trades) * 100,
      total: Number(rValueMode ? row?.total_r_value : row?.total_pnl) || 0,
      avg: Number(rValueMode ? row?.avg_r_value : row?.avg_pnl) || 0
    })
  }
  return rows.sort((a, b) => a.total - b.total || a.hour - b.hour)
}

/**
 * worst: up to `worstCount` hours with total < 0 (most negative first)
 * best: up to `bestCount` hours with total > 0 (most positive first)
 * netTotal: sum of all hours; worstTotal: sum of worst; netWithoutWorst = net - worst
 */
export function summarizeHours(stats, { rValueMode = false, worstCount = 3, bestCount = 3 } = {}) {
  const ranked = rankHours(stats, { rValueMode })
  const worst = ranked.filter(r => r.total < 0).slice(0, worstCount)
  const best = ranked.filter(r => r.total > 0).reverse().slice(0, bestCount)
  const netTotal = ranked.reduce((s, r) => s + r.total, 0)
  const worstTotal = worst.reduce((s, r) => s + r.total, 0)
  return { worst, best, netTotal, worstTotal, netWithoutWorst: netTotal - worstTotal }
}
