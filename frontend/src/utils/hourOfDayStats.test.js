import { describe, it, expect } from 'vitest'
import { wilsonBounds, rankByWinRate, rankByActivity, MIN_SAMPLE } from './hourOfDayStats'

const row = (hour, o = {}) => ({
  hour, total_trades: 20, winning_trades: 8, losing_trades: 10, breakeven_trades: 2,
  total_pnl: 0, avg_pnl: 0, total_r_value: 0, avg_r_value: 0, trades_with_r: 20,
  pnl_stddev: 50, r_stddev: 1, ...o
})

describe('wilsonBounds', () => {
  it('matches known values', () => {
    expect(wilsonBounds(1, 1).lower).toBeCloseTo(0.2065, 3)
    expect(wilsonBounds(8, 10).lower).toBeCloseTo(0.490, 3)
    expect(wilsonBounds(8, 10).upper).toBeCloseTo(0.943, 3)
    expect(wilsonBounds(0, 0)).toEqual({ lower: 0, upper: 0 })
  })
})

describe('rankByWinRate', () => {
  const stats = [
    row(9, { total_trades: 10, winning_trades: 6, losing_trades: 4, breakeven_trades: 0 }),
    row(10, { total_trades: 2, winning_trades: 2, losing_trades: 0, breakeven_trades: 0 }),
    row(11, { total_trades: '20', winning_trades: '4', losing_trades: '16', breakeven_trades: '0' }),
    row(12, { total_trades: 10, winning_trades: 5, losing_trades: 5, breakeven_trades: 0 }),
    row(13, { total_trades: 0 })
  ]
  it('sorts desc, flags small samples, computes overall', () => {
    const r = rankByWinRate(stats)
    expect(r.rows.map(x => x.hour)).toEqual([10, 9, 12, 11])
    expect(r.rows[0].small).toBe(true)
    expect(r.hasSmall).toBe(true)
    expect(r.overall).toBeCloseTo((17 / 42) * 100, 6)
    expect(MIN_SAMPLE).toBe(5)
  })
  it('excludes small samples from best/worst and keeps them disjoint', () => {
    const r = rankByWinRate(stats)
    expect(r.best.map(x => x.hour)).toEqual([9, 12].slice(0, r.best.length))
    expect(r.worst.map(x => x.hour)).toContain(11)
    expect(r.best.map(x => x.hour).some(h => r.worst.map(w => w.hour).includes(h))).toBe(false)
    expect([...r.best, ...r.worst].some(x => x.hour === 10)).toBe(false)
  })
  it('ranks best by Wilson lower bound so small samples do not dominate', () => {
    // 5/5 (100%) vs 40/50 (80%): the bigger sample has the higher lower bound
    const r = rankByWinRate([
      row(9, { total_trades: 5, winning_trades: 5, losing_trades: 0, breakeven_trades: 0 }),
      row(10, { total_trades: 50, winning_trades: 40, losing_trades: 10, breakeven_trades: 0 }),
      row(11, { total_trades: 50, winning_trades: 10, losing_trades: 40, breakeven_trades: 0 }),
      row(12, { total_trades: 5, winning_trades: 0, losing_trades: 5, breakeven_trades: 0 })
    ])
    expect(r.best[0].hour).toBe(10)
    expect(r.best[0].lower).toBeGreaterThan(65)
    expect(r.worst[0].hour).toBe(11) // upper 31% beats the 5-trade 0% (upper ~43%)
    expect(r.worst[0].upper).toBeLessThan(35)
    expect(r.rows[0].hour).toBe(9) // chart order stays raw win rate
  })
  it('handles empty', () => {
    const r = rankByWinRate([])
    expect(r.rows).toEqual([])
    expect(r.overall).toBe(0)
  })
})

describe('rankByActivity', () => {
  const stats = [
    row(9, { total_trades: 50, total_pnl: -100, total_r_value: -2 }),
    row(10, { total_trades: 30, total_pnl: 40 }),
    row(11, { total_trades: 10 }),
    row(14, { total_trades: 10 })
  ]
  it('sorts by trades with share', () => {
    const r = rankByActivity(stats)
    expect(r.totalTrades).toBe(100)
    expect(r.rows.map(x => x.hour)).toEqual([9, 10, 11, 14])
    expect(r.rows[0].share).toBe(50)
    expect(r.top).toHaveLength(3)
    expect(r.topShare).toBeCloseTo(90, 6)
    expect(r.topTotal).toBe(-60)
    expect(r.topSpan).toEqual({ from: 9, to: 11, contiguous: true })
  })
  it('R mode and non-contiguous', () => {
    const r = rankByActivity([row(9, { total_trades: 5, total_r_value: 1 }), row(15, { total_trades: 4, total_r_value: '2' })], { rValueMode: true })
    expect(r.topTotal).toBe(3)
    expect(r.topSpan.contiguous).toBe(false)
  })
})
