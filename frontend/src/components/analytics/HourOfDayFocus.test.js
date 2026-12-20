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
import HourOfDayFocus from '@/components/analytics/HourOfDayFocus.vue'

const dollars = (o = {}) => ({ total: 400, mean: 20, trimmedMean: 12, median: 10, best: 100, worst: -40, ci90: [5, 45], firstHalfTotal: 150, secondHalfTotal: 250, ...o })
const block = (o = {}) => ({
  n: 20, winners: 12, losers: 8, pLossTrimmed: 0.02, pLossMean: 0.1, pWinTrimmed: 0.97, pWinMean: 0.9, p: 0.03, pPos: 0.97,
  significant: false, significantPos: true, stable: false, stablePos: true,
  verdict: 'ok', focusVerdict: 'focus', dollars: dollars(), ...o
})
const rBlock = (o = {}) => ({ ...block(), dollars: undefined, values: dollars({ total: 3.4, mean: 0.3, trimmedMean: 0.2, median: 0.1, best: 2, worst: -1, ci90: null, firstHalfTotal: null, secondHalfTotal: null }), ...o })
const hour = (h, money, r = rBlock({ focusVerdict: 'notEnoughData' })) => ({ hour: h, money, r })
const data = {
  meta: { B: 5000, minSample: 10 },
  hours: [
    hour(9, block()),
    hour(10, block({ focusVerdict: 'promising', significantPos: false, dollars: dollars({ total: 150 }) }), rBlock()),
    hour(13, block({ focusVerdict: 'unclear', stablePos: false, dollars: dollars({ total: 80, trimmedMean: -9, firstHalfTotal: -10, secondHalfTotal: 90 }) })),
    hour(14, block({ focusVerdict: 'losing', dollars: dollars({ total: -300 }) })),
    hour(3, block({ n: 3, focusVerdict: 'notEnoughData', dollars: dollars({ total: 5 }) }))
  ]
}
const mountIt = (props = {}) => mount(HourOfDayFocus, { props: { data, ...props } })

describe('HourOfDayFocus', () => {
  it('shows a loading status while loading', () => {
    const w = mount(HourOfDayFocus, { props: { loading: true } })
    expect(w.find('[role="status"]').text()).toContain('Crunching your trades')
  })

  it('shows the error with a retry button that emits retry', async () => {
    const w = mount(HourOfDayFocus, { props: { error: 'Network down', data } })
    expect(w.find('[role="alert"]').text()).toContain('Network down')
    await w.find('button.btn-link').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })

  it('renders the focus card as callout-success with reasons', () => {
    const w = mountIt()
    const focus = w.find('.callout-success')
    expect(focus.text()).toContain('09:00')
    expect(focus.find('.badge-success').text()).toBe('Focus')
    expect(focus.text()).toContain('Made $400 in total — your best hour')
    expect(focus.text()).toContain('12 of 20 trades won')
    expect(focus.text()).toContain('Made money in both the first and second half of the period')
    expect(w.text()).toContain('This hour made you $400.')
  })

  it('renders promising and unclear sections as neutral cards', () => {
    const w = mountIt()
    expect(w.text()).toContain('Promising — looks good, not proven yet')
    expect(w.text()).toContain('Looks good, but not strong enough yet to rule out luck')
    expect(w.text()).toContain('Made money, but it could be luck')
    expect(w.text()).toContain('Profit comes from a few big winners')
    expect(w.findAll('.callout-success')).toHaveLength(1)
    expect(w.findAll('.callout-danger, .callout-warning')).toHaveLength(0)
  })

  it('leaves out losing and too-small hours but names the small ones', () => {
    const w = mountIt()
    expect(w.text()).not.toContain('14:00')
    expect(w.text()).toContain('Not enough data (fewer than 10 trades): 03:00')
  })

  it('shows the no-qualifying summary when no hour made money', () => {
    const only = { meta: data.meta, hours: [hour(14, block({ focusVerdict: 'losing', dollars: dollars({ total: -300 }) }))] }
    const w = mountIt({ data: only })
    expect(w.text()).toContain('No hour with enough trades made money overall.')
    expect(w.find('.callout-success').exists()).toBe(false)
  })

  it('uses the promising summary when there is no focus hour', () => {
    const w = mountIt({ data: { meta: data.meta, hours: [data.hours[1]] } })
    expect(w.text()).toContain('No hour is clearly good yet — these look promising:')
  })

  it('uses the R block and wording in R mode', () => {
    const w = mountIt({ rValueMode: true })
    const text = w.text()
    expect(text).toContain('10:00') // the only hour with a focus verdict in R mode
    expect(text).toContain('3.4R')
    expect(text).not.toContain('$')
    expect(text).toMatch(/made you \d+\.\dR\./) // magnitude: no plus sign
    expect(text).not.toMatch(/made you \+/)
    expect(text).toContain('trades with a stop loss')
    expect(text).toContain('total R per hour')
  })
})
