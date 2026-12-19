import { formatTradeDate, parseTradeDate } from '@/utils/date'

function yearOf(date) {
  return parseTradeDate(date)?.getFullYear() ?? null
}

/** Rows in chronological order by trade_date (YYYY-MM-DD sorts as text). */
export function sortByTradeDate(rows) {
  return [...(rows || [])].sort((a, b) => String(a?.trade_date ?? '').localeCompare(String(b?.trade_date ?? '')))
}

/**
 * X-axis labels for a daily series. When the dates fall in more than one
 * calendar year, labels carry the year ("Oct '25") so ticks never read as
 * out of order; otherwise they stay short ("Oct 02").
 */
export function dailyAxisLabels(dates) {
  const years = new Set((dates || []).map(yearOf).filter(year => year !== null))
  const pattern = years.size > 1 ? "MMM ''yy" : 'MMM dd'
  return (dates || []).map(date => formatTradeDate(date, pattern))
}

/** Short date for a list row: the year is added unless it is the current year. */
export function formatShortTradeDate(date, now = new Date()) {
  if (!date) return ''
  const year = yearOf(date)
  return formatTradeDate(date, year !== null && year !== now.getFullYear() ? 'MMM d, yyyy' : 'MMM d')
}
