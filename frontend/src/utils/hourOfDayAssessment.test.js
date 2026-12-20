import { describe, it, expect } from 'vitest'
import { normalizeAssessment, assessAvoid, assessFocus } from './hourOfDayAssessment'

const $ = v => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`
const blk = (o = {}) => ({
  n: 25, winners: 8, losers: 17,
  pLossMean: 0.86, pLossTrimmed: 0.987, pWinMean: 0.14, pWinTrimmed: 0.013, p: 0.013, pPos: 0.987,
  significant: true, significantPos: false, stable: true, stablePos: false,
  verdict: 'avoid', focusVerdict: 'losing',
  dollars: { total: -512.40, mean: -20.5, trimmedMean: -20.1, median: -18.2, best: 240, worst: -295, ci90: [-51.10, 12.80], firstHalfTotal: -330, secondHalfTotal: -182.40 },
  ...o
})
const hour = (h, money, extra = {}) => ({ hour: h, money, r: { ...(({ dollars, ...rest }) => rest)(blk()), values: { total: -3, mean: -1, trimmedMean: -1, median: -1, best: 1, worst: -2, ci90: null, firstHalfTotal: null, secondHalfTotal: null }, verdict: 'notEnoughData', focusVerdict: 'notEnoughData', n: 4 }, ...extra })
const meta = { B: 5000, minSample: 10 }

const fixture = {
  meta,
  hours: [
    hour(14, blk()),
    hour(10, blk({ n: 34, losers: 22, verdict: 'caution', pLossTrimmed: 0.92, significant: false, stable: true, dollars: { ...blk().dollars, total: -388.6, median: -10 } })),
    hour(15, blk({ n: 40, verdict: 'unclear', significant: false, stable: false, pLossTrimmed: 0.6, dollars: { ...blk().dollars, total: -84.15, firstHalfTotal: 60, secondHalfTotal: -144.15 } })),
    hour(13, blk({ n: 29, winners: 8, losers: 21, verdict: 'ok', focusVerdict: 'unclear', pWinTrimmed: 0.15, dollars: { total: 420.35, mean: 14.5, trimmedMean: -9.3, median: -8, best: 520, worst: -50, ci90: [-22.10, 64.70], firstHalfTotal: -90, secondHalfTotal: 510.35 } })),
    hour(9, blk({ n: 15, winners: 9, losers: 6, verdict: 'ok', focusVerdict: 'focus', significantPos: true, stablePos: true, pWinTrimmed: 0.95, dollars: { total: 310.5, mean: 25, trimmedMean: 12, median: 10, best: 100, worst: -40, ci90: [5, 45], firstHalfTotal: 90, secondHalfTotal: 220.5 } })),
    hour(3, blk({ n: 3, verdict: 'notEnoughData', focusVerdict: 'notEnoughData', dollars: { ...blk().dollars, total: -10 } }))
  ]
}

describe('normalizeAssessment', () => {
  it('picks the P&L block or the R block', () => {
    expect(normalizeAssessment(fixture).hours.find(h => h.hour === 14).total).toBe(-512.4)
    expect(normalizeAssessment(fixture, { rValueMode: true }).hours.find(h => h.hour === 14).total).toBe(-3)
  })
  it('survives garbage', () => {
    expect(normalizeAssessment(null).hours).toEqual([])
    expect(normalizeAssessment({ hours: [{ hour: 'x' }, { hour: 5 }] }).hours).toEqual([])
  })
})

describe('assessAvoid', () => {
  const a = assessAvoid(fixture, { format: $ })
  it('groups by verdict, most money lost first', () => {
    expect(a.avoid.map(h => h.hour)).toEqual([14])
    expect(a.caution.map(h => h.hour)).toEqual([10])
    expect(a.unclear.map(h => h.hour)).toEqual([15])
    expect(a.notEnoughData.map(h => h.hour)).toEqual([3])
  })
  it('writes plain-English reasons', () => {
    const r = a.avoid[0].reasons
    expect(r[0]).toBe('Lost $512.40 in total — your biggest-losing hour')
    expect(r[1]).toBe('17 of 25 trades lost · typical trade -$18.20')
    expect(r[2]).toBe('In 99% of 5,000 reshuffles of these trades, the typical trade still lost money')
    expect(r[3]).toBe('Average result likely between -$51.10 and +$12.80 per trade')
    expect(r[4]).toBe('Lost money in both the first and second half of the period')
  })
  it('second-half-only and unclear wording', () => {
    const r = a.unclear[0].reasons
    expect(r).toContain('Only lost in the second half — a more recent problem')
    expect(r).toContain('Could easily be bad luck — not enough evidence yet')
  })
  it('summary: cost and net without avoid hours', () => {
    expect(a.summary.avoidTotal).toBeCloseTo(-512.4, 2)
    expect(a.summary.netWithoutAvoid).toBeCloseTo(a.summary.netTotal + 512.4, 2)
  })
})

describe('assessFocus', () => {
  const f = assessFocus(fixture, { format: $ })
  it('groups by focus verdict, most money made first', () => {
    expect(f.focus.map(h => h.hour)).toEqual([9])
    expect(f.unclear.map(h => h.hour)).toEqual([13])
    expect(f.summary.focusTotal).toBeCloseTo(310.5, 2)
  })
  it('flags profit that comes from a few big winners', () => {
    const r = f.unclear[0].reasons
    expect(r).toContain('Profit comes from a few big winners; the typical trade here lost money')
    expect(r).toContain('Only made money in the second half')
    expect(r).toContain('Made money, but it could be a few lucky trades')
    expect(r[0]).toBe('Made $420.35 in total — your best hour')
  })
  it('focus hour reasons', () => {
    const r = f.focus[0].reasons
    expect(r).toContain('9 of 15 trades won · typical trade +$10.00')
    expect(r).toContain('In 95% of 5,000 reshuffles, the typical trade still made money')
    expect(r).toContain('Made money in both the first and second half of the period')
  })
})
