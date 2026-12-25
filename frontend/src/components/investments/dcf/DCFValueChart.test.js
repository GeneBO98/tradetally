import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'

const { charts } = vi.hoisted(() => ({ charts: [] }))

vi.mock('@/lib/chartSetup', () => ({
  Chart: Object.assign(vi.fn().mockImplementation(function (_ctx, config) {
    this.data = config.data
    this.options = config.options
    this.update = vi.fn()
    this.destroy = vi.fn()
    charts.push(this)
  }), { defaults: { font: { family: 'sans-serif' } } }),
  chartAccent: () => 'orange'
}))
vi.mock('@/composables/useDarkMode', () => ({ useDarkMode: () => ({ isDark: ref(false) }) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    formatCurrency: (value, { currency, compact, maximumFractionDigits = 2 } = {}) =>
      `${currency} ${(compact ? value / 1000 : Number(value)).toFixed(maximumFractionDigits)}${compact ? 'K' : ''}`
  })
}))

import DCFValueChart from './DCFValueChart.vue'

function projection(discountRate) {
  return {
    methods: ['pe'],
    discount_rate: discountRate,
    base_cash_flow: 10,
    years: [{ year: 1, cash_flow: 11 }, { year: 2, cash_flow: 12.1 }],
    terminal_price: 121
  }
}

function results(overrides = {}) {
  return {
    currency: 'EUR',
    inputs: { current_price: 100 },
    projection_low: null,
    projection_medium: projection(0.1),
    projection_high: projection(0),
    ...overrides
  }
}

const text = (wrapper, id) => wrapper.get(`[data-testid="${id}"]`).text()
const button = (wrapper, label) => wrapper.findAll('button').find(item => item.text().startsWith(label))

describe('DCFValueChart', () => {
  beforeEach(() => {
    charts.length = 0
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: () => ({ width: 140 }) })
  })

  it('opens on Base at the entered rate and compares it with the current price', async () => {
    const wrapper = mount(DCFValueChart, { props: { results: results() } })
    await nextTick()

    expect(text(wrapper, 'dcf-chart-rate')).toBe('10%')
    expect(text(wrapper, 'dcf-chart-value')).toBe('EUR 120.00')
    expect(text(wrapper, 'dcf-chart-caption')).toBe('20% above the current price of EUR 100.00')
    expect(charts[0].data.labels).toEqual(['Today', 'Year 1', 'Year 2'])
    expect(charts[0].data.datasets[0].data).toEqual([10, 11, 12.1])
    expect(charts[0].data.datasets[2].data).toEqual([])
    expect(charts[0].options.layout.padding.right).toBe(156)
    expect(button(wrapper, 'Bear').attributes('disabled')).toBeDefined()
  })

  it('does not call a value that matches the price 0% above or below it', () => {
    const wrapper = mount(DCFValueChart, { props: { results: results({ inputs: { current_price: 120.2 } }) } })
    expect(text(wrapper, 'dcf-chart-caption')).toBe('About the same as the current price of EUR 120.20')
  })

  it('re-discounts while the rate is dragged and goes back on reset', async () => {
    const wrapper = mount(DCFValueChart, { props: { results: results() } })
    await nextTick()
    await wrapper.get('#dcf-chart-rate').setValue('21')

    // 11/1.21 + 12.1/1.4641 + 121/1.4641
    expect(text(wrapper, 'dcf-chart-value')).toBe('EUR 100.00')
    expect(text(wrapper, 'dcf-chart-caption')).toBe('Down 17% from EUR 120.00 at your 10%')
    expect(charts).toHaveLength(1)
    expect(charts[0].data.datasets[2].data).toHaveLength(3)

    await button(wrapper, 'Reset').trigger('click')
    expect(text(wrapper, 'dcf-chart-value')).toBe('EUR 120.00')
    expect(charts[0].data.datasets[2].data).toEqual([])
  })

  it('switches scenario and drops the trial rate', async () => {
    const wrapper = mount(DCFValueChart, { props: { results: results() } })
    await wrapper.get('#dcf-chart-rate').setValue('21')
    await button(wrapper, 'Bull').trigger('click')

    expect(button(wrapper, 'Bull').attributes('aria-pressed')).toBe('true')
    expect(button(wrapper, 'Base').attributes('aria-pressed')).toBe('false')
    expect(text(wrapper, 'dcf-chart-rate')).toBe('0%')
    expect(text(wrapper, 'dcf-chart-value')).toBe('EUR 144.10')
  })

  it('labels the axis without needless decimals', async () => {
    mount(DCFValueChart, { props: { results: results() } })
    await nextTick()
    const label = (values) => {
      const ticks = values.map(value => ({ value }))
      return values.map((value, index) => charts[0].options.scales.y.ticks.callback(value, index, ticks))
    }

    expect(label([0, 5])).toEqual(['EUR 0', 'EUR 5'])
    expect(label([0, 2.5])).toEqual(['EUR 0.00', 'EUR 2.50'])
    expect(label([5000, 20000])).toEqual(['EUR 5K', 'EUR 20K'])
    expect(label([2500, 12500])).toEqual(['EUR 2.5K', 'EUR 12.5K'])
  })

  it('explains the missing chart for a loaded saved valuation only', () => {
    const saved = mount(DCFValueChart, { props: { results: { fair_value_medium: 120 } } })
    expect(saved.text()).toContain('select Calculate Fair Value')

    const noMethod = mount(DCFValueChart, {
      props: { results: results({ projection_medium: null, projection_high: null }) }
    })
    expect(noMethod.text()).toBe('')
  })
})
