import { describe, expect, it } from 'vitest'
import { dailyAxisLabels, formatShortTradeDate, sortByTradeDate } from './dashboardDates'

describe('dashboard dates', () => {
  it('adds the year to axis labels when the series spans more than one year', () => {
    expect(dailyAxisLabels(['2024-12-10', '2025-10-02', '2026-02-12'])).toEqual(["Dec '24", "Oct '25", "Feb '26"])
    expect(dailyAxisLabels(['2026-01-29', '2026-02-12'])).toEqual(['Jan 29', 'Feb 12'])
  })

  it('orders a daily series chronologically', () => {
    const rows = [{ trade_date: '2026-02-12' }, { trade_date: '2025-10-02' }, { trade_date: '2025-12-10' }]
    expect(sortByTradeDate(rows).map(row => row.trade_date)).toEqual(['2025-10-02', '2025-12-10', '2026-02-12'])
  })

  it('shows the year on list dates outside the current year', () => {
    const now = new Date()
    const thisYear = now.getFullYear()
    expect(formatShortTradeDate(`${thisYear}-03-04`, now)).toBe('Mar 4')
    expect(formatShortTradeDate(`${thisYear - 1}-10-28`, now)).toBe(`Oct 28, ${thisYear - 1}`)
    expect(formatShortTradeDate(null, now)).toBe('')
  })
})
