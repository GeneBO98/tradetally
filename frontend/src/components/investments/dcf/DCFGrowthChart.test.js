import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'

const { charts } = vi.hoisted(() => ({ charts: [] }))

vi.mock('@/lib/chartSetup', () => ({
  Chart: Object.assign(vi.fn().mockImplementation(function (_ctx, config) {
    this.data = config.data
    this.options = config.options
    this.destroy = vi.fn()
    charts.push(this)
  }), { defaults: { font: { family: 'sans-serif' } } }),
  chartAccent: () => 'orange'
}))
vi.mock('@/composables/useDarkMode', () => ({ useDarkMode: () => ({ isDark: ref(false) }) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    formatCurrency: (value, { currency } = {}) => `${currency} ${Number(value).toFixed(2)}`
  })
}))

import DCFGrowthChart from './DCFGrowthChart.vue'

// At its own growth rate each scenario is worth 120.
const projection = {
  methods: ['pe'],
  growth_rate: 0.1,
  discount_rate: 0.1,
  base_cash_flow: 10,
  years: [{ year: 1, cash_flow: 11 }, { year: 2, cash_flow: 12.1 }],
  terminal_price: 121
}

function render(price, metrics = {}, overrides = {}) {
  return mount(DCFGrowthChart, {
    props: {
      metrics,
      results: {
        currency: 'EUR',
        inputs: { current_price: price },
        projection_low: null,
        projection_medium: projection,
        projection_high: projection,
        ...overrides
      }
    }
  })
}

const text = (wrapper, id) => wrapper.get(`[data-testid="${id}"]`).text()

describe('DCFGrowthChart', () => {
  beforeEach(() => {
    charts.length = 0
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: () => ({ width: 40 }) })
  })

  it('states the growth the price needs next to the growth the user entered', async () => {
    const wrapper = render(145)
    await nextTick()

    expect(text(wrapper, 'dcf-growth-needed')).toBe('21.4%')
    expect(text(wrapper, 'dcf-growth-entered')).toBe('10%')
    expect(wrapper.text()).toContain('11.4 points below what the price needs')
    expect(text(wrapper, 'dcf-growth-summary'))
      .toBe('At EUR 145.00, revenue would need to grow 21.4% a year for 2 years to earn your 10% required return.')
    expect(charts[0].data.datasets[0].data).toHaveLength(61)
  })

  it('says so when the price allows for shrinking revenue', () => {
    expect(text(render(80), 'dcf-growth-summary')).toMatch(/could shrink [\d.]+% a year for 2 years and still earn/)
    expect(render(120).text()).toContain('the same as the price needs')
  })

  it('lists past growth but keeps an extreme year off the chart', async () => {
    const wrapper = render(120, { revenue_growth_1yr: 2.4, revenue_growth_5yr: 0.05, revenue_growth_10yr: null })
    await nextTick()

    expect(wrapper.text()).toContain('240%')
    expect(wrapper.text()).not.toContain('10 years')
    expect(wrapper.text()).toContain('too far from the rest: 1 year (240%)')
    expect(charts[0].options.scales.x.min).toBeCloseTo(2, 6)
    expect(charts[0].options.scales.x.max).toBeLessThan(20)
  })

  it('draws past growth that the axis already covers', () => {
    // 34% is over 15 points from 50%, but showing 35.5% widens the axis past it.
    const wrapper = render(120, { revenue_growth_1yr: 0.34, revenue_growth_5yr: 0.355 }, {
      projection_medium: { ...projection, growth_rate: 0.5 }
    })
    expect(wrapper.text()).toContain('34%')
    expect(wrapper.text()).not.toContain('too far from the rest')
  })

  it('asks the parent to change scenario for both charts', async () => {
    const wrapper = render(120)
    await wrapper.findAll('button').find(item => item.text() === 'Bull').trigger('click')
    expect(wrapper.emitted('update:scenario')).toEqual([['high']])
  })

  it('stays hidden without a price or yearly figures', () => {
    expect(render(null).text()).toBe('')
    expect(mount(DCFGrowthChart, { props: { results: { fair_value_medium: 120 } } }).text()).toBe('')
  })
})
