import { describe, it, expect } from 'vitest'
import { rankHours, summarizeHours, formatHourLabel } from '@/utils/hourOfDayChart'

const row = (hour, trades, wins, total, avg, tr = 0, ar = 0) => ({
  hour, total_trades: trades, winning_trades: wins, total_pnl: total, avg_pnl: avg, total_r_value: tr, avg_r_value: ar
})

const rows = [
  row(9, 10, 6, 300, 30, 3, 0.3),
  row(10, 25, 8, -512.5, -20.5, -5, -0.2),
  row(11, 4, 1, -50, -12.5, -1, -0.25),
  row(14, 8, 2, -200, -25, -2, -0.25),
  row(15, 6, 1, -120, -20, -1.5, -0.25),
  row(16, 5, 4, 80, 16, 1, 0.2)
]

describe('rankHours', () => {
  it('returns empty for no data', () => {
    expect(rankHours([])).toEqual([])
    expect(rankHours(undefined)).toEqual([])
  })

  it('sorts biggest loss first and computes win rate', () => {
    const r = rankHours(rows)
    expect(r.map(x => x.hour)).toEqual([10, 14, 15, 11, 16, 9])
    expect(r[0]).toMatchObject({ trades: 25, total: -512.5, avg: -20.5, winRate: 32 })
  })

  it('skips hours without trades and invalid hours', () => {
    const r = rankHours([row(3, 0, 0, 0, 0), row(25, 2, 1, 5, 2), row(8, 2, 1, 5, 2.5)])
    expect(r.map(x => x.hour)).toEqual([8])
  })

  it('coerces numeric strings', () => {
    const r = rankHours([{ hour: '9', total_trades: '4', winning_trades: '3', total_pnl: '-12.5', avg_pnl: '-3.125' }])
    expect(r[0]).toMatchObject({ hour: 9, trades: 4, winRate: 75, total: -12.5, avg: -3.125 })
  })

  it('uses R values in R mode', () => {
    const r = rankHours(rows, { rValueMode: true })
    expect(r[0]).toMatchObject({ hour: 10, total: -5, avg: -0.2 })
  })
})

describe('summarizeHours', () => {
  it('picks 3 worst and best, and net math', () => {
    const s = summarizeHours(rows)
    expect(s.worst.map(x => x.hour)).toEqual([10, 14, 15])
    expect(s.best.map(x => x.hour)).toEqual([9, 16])
    expect(s.netTotal).toBeCloseTo(-502.5)
    expect(s.worstTotal).toBeCloseTo(-832.5)
    expect(s.netWithoutWorst).toBeCloseTo(330)
  })

  it('caps best at 3 ranked highest first', () => {
    const s = summarizeHours([row(1, 1, 1, 10, 10), row(2, 1, 1, 40, 40), row(3, 1, 1, 30, 30), row(4, 1, 1, 20, 20)])
    expect(s.best.map(x => x.hour)).toEqual([2, 3, 4])
  })

  it('returns no worst hours when nothing is negative', () => {
    const s = summarizeHours([row(9, 2, 2, 50, 25), row(10, 1, 1, 10, 10)])
    expect(s.worst).toEqual([])
    expect(s.worstTotal).toBe(0)
    expect(s.netWithoutWorst).toBe(s.netTotal)
    expect(s.best.map(x => x.hour)).toEqual([9, 10])
  })

  it('handles a single losing hour and no best', () => {
    const s = summarizeHours([row(10, 3, 0, -30, -10)])
    expect(s.worst).toHaveLength(1)
    expect(s.best).toEqual([])
    expect(s.netWithoutWorst).toBe(0)
  })

  it('respects counts and R mode', () => {
    const s = summarizeHours(rows, { worstCount: 1, bestCount: 1, rValueMode: true })
    expect(s.worst.map(x => x.hour)).toEqual([10])
    expect(s.worstTotal).toBe(-5)
    expect(s.best.map(x => x.hour)).toEqual([9])
    expect(s.netTotal).toBeCloseTo(-5.5)
  })

  it('handles empty input', () => {
    expect(summarizeHours([])).toMatchObject({ worst: [], best: [], netTotal: 0, worstTotal: 0, netWithoutWorst: 0 })
  })
})

describe('formatHourLabel', () => {
  it('formats 12h and 24h', () => {
    expect(formatHourLabel(0, true)).toBe('12:00 AM')
    expect(formatHourLabel(15, true)).toBe('3:00 PM')
    expect(formatHourLabel(9, false)).toBe('09:00')
  })
})
