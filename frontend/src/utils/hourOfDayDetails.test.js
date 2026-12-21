import { describe, it, expect } from 'vitest'
import { payoffMetrics, buildHourDetails, sortDetails } from './hourOfDayDetails'

const row = (hour, o = {}) => ({
  hour: String(hour), total_trades: '29', winning_trades: '8', losing_trades: '21', breakeven_trades: '0',
  total_pnl: '420.35', avg_pnl: '14.50', avg_win_pnl: '120', avg_loss_pnl: '-30',
  top2_pnl: '780.40', total_r_value: '3', avg_r_value: '0.4', trades_with_r: '8',
  avg_win_r: '1.18', avg_loss_r: '-1.08', top2_r: '2.36', ...o
})

describe('payoffMetrics', () => {
  it('computes payoff and break-even win rate', () => {
    const m = payoffMetrics(120, -30)
    expect(m.payoff).toBeCloseTo(4, 2)
    expect(m.breakEvenWinRate).toBeCloseTo(20, 1)
  })
  it('is null without wins or losses', () => {
    expect(payoffMetrics(null, -5)).toEqual({ payoff: null, breakEvenWinRate: null })
    expect(payoffMetrics(5, null)).toEqual({ payoff: null, breakEvenWinRate: null })
    expect(payoffMetrics(5, 0)).toEqual({ payoff: null, breakEvenWinRate: null })
  })
})

describe('buildHourDetails', () => {
  it('derives win rate, ✓, and without-top-2 (P&L mode)', () => {
    const [h] = buildHourDetails([row(13)])
    expect(h.winRate).toBeCloseTo(27.59, 1)
    expect(h.beatsBreakEven).toBe(true)
    expect(h.withoutTop2).toBeCloseTo(-360.05, 2)
  })
  it('flags hours below break-even', () => {
    const [h] = buildHourDetails([row(8, { total_trades: '6', winning_trades: '3', avg_win_pnl: '40.25', avg_loss_pnl: '-80.50' })])
    expect(h.payoff).toBeCloseTo(0.5, 1)
    expect(h.breakEvenWinRate).toBeCloseTo(66.6, 0)
    expect(h.beatsBreakEven).toBe(false)
  })
  it('leaves breakeven trades out of the break-even comparison', () => {
    // 4 wins of 100, 4 losses of 80 and 12 flat trades: a profitable hour.
    const [h] = buildHourDetails([row(10, {
      total_trades: '20', winning_trades: '4', losing_trades: '4', breakeven_trades: '12',
      avg_win_pnl: '100', avg_loss_pnl: '-80', total_pnl: '80'
    })])
    expect(h.winRate).toBe(20)
    expect(h.decidedWinRate).toBe(50)
    expect(h.beatsBreakEven).toBe(true)
  })
  it('nulls without-top-2 when fewer than 3 trades and handles missing sides', () => {
    const [h] = buildHourDetails([row(1, { total_trades: '2', winning_trades: '2', avg_loss_pnl: null })])
    expect(h.withoutTop2).toBeNull()
    expect(h.payoff).toBeNull()
    expect(h.beatsBreakEven).toBeNull()
  })
  it('uses R fields and trades_with_r in R mode', () => {
    const [h] = buildHourDetails([row(13)], { rValueMode: true })
    expect(h.avgWin).toBe(1.18)
    expect(h.withoutTop2).toBeCloseTo(3 - 2.36, 6)
    const [few] = buildHourDetails([row(13, { trades_with_r: '2' })], { rValueMode: true })
    expect(few.withoutTop2).toBeNull()
  })
  it('sorts by hour ascending and skips bad rows', () => {
    expect(buildHourDetails([row(14), row(9), row(30), row(10, { total_trades: 0 })]).map(r => r.hour)).toEqual([9, 14])
  })
})

describe('sortDetails', () => {
  const rows = buildHourDetails([row(9, { total_pnl: '5' }), row(10, { total_pnl: '-5' }), row(11, { total_pnl: '9' })])
  it('sorts asc/desc by key', () => {
    expect(sortDetails(rows, 'total', 'desc').map(r => r.hour)).toEqual([11, 9, 10])
    expect(sortDetails(rows, 'total', 'asc').map(r => r.hour)).toEqual([10, 9, 11])
  })
  it('keeps nulls last in both directions', () => {
    const withNull = buildHourDetails([row(9), row(10, { avg_loss_pnl: null })])
    expect(sortDetails(withNull, 'payoff', 'desc').map(r => r.hour)).toEqual([9, 10])
    expect(sortDetails(withNull, 'payoff', 'asc').map(r => r.hour)).toEqual([9, 10])
  })
})
