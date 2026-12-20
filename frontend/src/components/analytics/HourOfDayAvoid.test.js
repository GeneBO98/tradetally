import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({ formatCurrency: v => `$${Number(v).toFixed(0)}` })
}))
vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ use12Hour: { value: false } })
}))
vi.mock('@/components/analytics/HourOfDayBarChart.vue', () => ({
  default: { name: 'HourOfDayBarChart', props: ['config', 'height'], template: '<div data-testid="bar-chart" />' }
}))
import HourOfDayAvoid from '@/components/analytics/HourOfDayAvoid.vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'

const dollars = (o = {}) => ({ total: -100, mean: -10, trimmedMean: -9, median: -8, best: 50, worst: -90, ci90: [-20, 5], firstHalfTotal: -60, secondHalfTotal: -40, ...o })
const block = (o = {}) => ({
  n: 20, winners: 6, losers: 14, pLossTrimmed: 0.98, pLossMean: 0.9, pWinTrimmed: 0.02, pWinMean: 0.1, p: 0.02, pPos: 0.98,
  significant: true, significantPos: false, stable: true, stablePos: false,
  verdict: 'avoid', focusVerdict: 'losing', dollars: dollars(), ...o
})
const rBlock = (o = {}) => ({ ...block(), dollars: undefined, values: dollars({ total: -4.2, mean: -0.4, trimmedMean: -0.3, median: -0.3, best: 1, worst: -2, ci90: null, firstHalfTotal: null, secondHalfTotal: null }), ...o })
const hour = (h, money, r = rBlock({ verdict: 'notEnoughData' })) => ({ hour: h, money, r })
const data = {
  meta: { B: 5000, minSample: 10 },
  hours: [
    hour(14, block()),
    hour(10, block({ verdict: 'caution', significant: false, dollars: dollars({ total: -50 }) }), rBlock({ verdict: 'avoid' })),
    hour(15, block({ verdict: 'unclear', significant: false, stable: false, dollars: dollars({ total: -20, firstHalfTotal: 30, secondHalfTotal: -50 }) })),
    hour(9, block({ verdict: 'ok', focusVerdict: 'focus', dollars: dollars({ total: 300 }) })),
    hour(3, block({ n: 3, verdict: 'notEnoughData', dollars: dollars({ total: -5 }) }))
  ]
}
const mountIt = (props = {}) => mount(HourOfDayAvoid, { props: { data, ...props } })

describe('HourOfDayAvoid', () => {
  it('shows a loading status while loading', () => {
    const w = mount(HourOfDayAvoid, { props: { loading: true } })
    expect(w.find('[role="status"]').text()).toContain('Crunching your trades')
    expect(w.find('.callout-danger').exists()).toBe(false)
  })

  it('shows a loading status when no data has arrived yet', () => {
    const w = mount(HourOfDayAvoid)
    expect(w.find('[role="status"]').exists()).toBe(true)
  })

  it('shows the error with a retry button that emits retry', async () => {
    const w = mount(HourOfDayAvoid, { props: { error: 'Could not load assessment', data } })
    expect(w.find('[role="alert"].callout-danger').text()).toContain('Could not load assessment')
    expect(w.find('[role="status"]').exists()).toBe(false)
    await w.find('button.btn-link').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })

  it('renders verdict cards with the right callout classes and reasons', () => {
    const w = mountIt()
    const avoid = w.find('.callout-danger')
    expect(avoid.text()).toContain('14:00')
    expect(avoid.find('.badge-danger').text()).toBe('Avoid')
    expect(avoid.text()).toContain('Lost $100 in total') // magnitude, no sign
    expect(avoid.text()).toContain('14 of 20 trades lost')
    expect(avoid.text()).toContain('Lost money in both the first and second half of the period')
    const caution = w.find('.callout-warning')
    expect(caution.text()).toContain('10:00')
    expect(caution.find('.badge-warning').text()).toBe('Caution')
    expect(caution.text()).toContain('Likely a loser, but not strong enough yet')
    expect(w.text()).toContain('Lost money, but could be bad luck')
    expect(w.text()).toContain('Could easily be bad luck')
    expect(w.text()).toContain('Only lost in the second half')
  })

  it('does not list winning or too-small hours as cards, but names the small ones', () => {
    const w = mountIt()
    expect(w.findAll('.callout-danger')).toHaveLength(1)
    expect(w.findAll('.callout-warning')).toHaveLength(1)
    expect(w.text()).not.toContain('09:00')
    expect(w.text()).toContain('Not enough data (fewer than 10 trades): 03:00')
  })

  it('summarises how much the avoid hours cost', () => {
    const w = mountIt()
    expect(w.text()).toContain('This hour costs you $100 in total.')
    expect(w.text()).toContain('Without it, your net P&L would be')
  })

  it('shows the empty/no-qualifying summary when nothing is avoid or caution', () => {
    const only = { meta: data.meta, hours: [hour(9, block({ verdict: 'ok', dollars: dollars({ total: 300 }) }))] }
    const w = mountIt({ data: only })
    expect(w.text()).toContain('No hour is clearly bad yet')
    expect(w.text()).toContain('None of your hours with enough trades lost money overall.')
    expect(w.find('.callout-danger').exists()).toBe(false)
    expect(w.find('.callout-warning').exists()).toBe(false)
  })

  it('handles an empty hours list', () => {
    const w = mountIt({ data: { meta: data.meta, hours: [] } })
    expect(w.text()).toContain('No hour is clearly bad yet')
    expect(w.findComponent(HourOfDayBarChart).props('config')).toBeNull()
  })

  it('switches to the R block and R wording in R mode', () => {
    const w = mountIt({ rValueMode: true })
    const avoid = w.find('.callout-danger')
    expect(avoid.text()).toContain('10:00') // only the R-mode avoid hour
    expect(avoid.text()).toContain('4.2R')
    expect(avoid.text()).not.toContain('$')
    expect(w.text()).toContain('trades with a stop loss')
    expect(w.text()).toContain('net R would be')
    expect(w.text()).toMatch(/costs? you \d+\.\dR in total/) // magnitude: no plus sign
    expect(w.text()).not.toMatch(/costs? you \+/)
  })
})
