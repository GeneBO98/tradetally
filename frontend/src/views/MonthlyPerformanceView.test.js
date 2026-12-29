import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'

const { getMonthlyPerformance, chartConfigs } = vi.hoisted(() => ({
  getMonthlyPerformance: vi.fn(),
  chartConfigs: []
}))

vi.mock('@/lib/chartSetup', () => ({
  Chart: vi.fn().mockImplementation(function (_ctx, config) {
    chartConfigs.push(config)
    return { destroy: vi.fn() }
  })
}))

vi.mock('@/stores/trades', () => ({
  useTradesStore: () => ({ getMonthlyPerformance })
}))

vi.mock('@/stores/uiPreferences', () => ({
  useUiPreferencesStore: () => ({ notifyChanged: vi.fn() })
}))

vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({ selectedAccount: ref(null) })
}))

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    currencySymbol: ref('$'),
    formatCurrency: (value) => `$${Number(value).toFixed(2)}`
  })
}))

vi.mock('@/services/api', () => ({
  default: { get: vi.fn().mockResolvedValue({ data: { strategies: [] } }) }
}))

import MonthlyPerformanceView from '@/views/MonthlyPerformanceView.vue'

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

function month(index, { total = 0, wins = 0, losses = 0, pnl = 0, best = 0, worst = 0 } = {}) {
  return {
    month: index + 1,
    monthName: MONTH_NAMES[index],
    trades: { total, wins, losses, breakeven: 0 },
    pnl: { total: pnl, average: 0, avgWin: 0, avgLoss: 0, best, worst },
    metrics: {
      winRate: total > 0 ? (wins / total) * 100 : 0,
      winRateExcludingBreakeven: 0,
      avgRValue: 0,
      totalRValue: 0,
      tradingDays: total > 0 ? 1 : 0
    }
  }
}

function response({ best, worst, monthly }) {
  const trades = monthly.reduce((sum, m) => sum + m.trades.total, 0)
  return {
    monthly,
    yearTotals: {
      trades: { total: trades, wins: 0, losses: 0, breakeven: 0 },
      pnl: { total: 0, best, worst, avgMonthly: 0 },
      metrics: { winRate: 100, winRateExcludingBreakeven: 100, avgRValue: 0, totalRValue: 0 }
    }
  }
}

async function mountView() {
  const wrapper = mount(MonthlyPerformanceView, {
    global: { stubs: { BaseSelect: true, TagManagement: true } }
  })
  await flushPromises()
  return wrapper
}

// The view draws charts 100ms after the data lands.
const waitForCharts = () => new Promise((resolve) => setTimeout(resolve, 150))

describe('MonthlyPerformanceView', () => {
  beforeEach(() => {
    localStorage.clear()
    chartConfigs.length = 0
    getMonthlyPerformance.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({})
  })

  it('colours a positive worst trade green when every trade was a win', async () => {
    const monthly = MONTH_NAMES.map((_, i) => month(i))
    monthly[2] = month(2, { total: 3, wins: 3, pnl: 200, best: 120, worst: 43.89 })
    getMonthlyPerformance.mockResolvedValue(response({ best: 120, worst: 43.89, monthly }))

    const wrapper = await mountView()
    const worst = wrapper.get('[data-testid="year-worst-trade"]')
    expect(worst.text()).toBe('$43.89')
    expect(worst.classes()).toContain('text-green-700')
    expect(worst.classes()).not.toContain('text-red-600')
  })

  it('colours a negative best trade red when every trade was a loss', async () => {
    const monthly = MONTH_NAMES.map((_, i) => month(i))
    monthly[4] = month(4, { total: 2, losses: 2, pnl: -80, best: -15, worst: -65 })
    getMonthlyPerformance.mockResolvedValue(response({ best: -15, worst: -65, monthly }))

    const wrapper = await mountView()
    const best = wrapper.get('[data-testid="year-best-trade"]')
    expect(best.text()).toBe('$-15.00')
    expect(best.classes()).toContain('text-red-600')
    expect(best.classes()).not.toContain('text-green-700')
  })

  it('shows chart skeletons until the charts are drawn', async () => {
    const monthly = MONTH_NAMES.map((_, i) => month(i))
    getMonthlyPerformance.mockResolvedValue(response({ best: 0, worst: 0, monthly }))

    const wrapper = await mountView()
    expect(wrapper.find('[data-testid="pnl-chart-skeleton"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="winrate-chart-skeleton"]').exists()).toBe(true)
    // The canvas stays mounted underneath so the chart has somewhere to draw.
    expect(wrapper.find('#winrate-chart').exists()).toBe(true)

    await waitForCharts()
    expect(wrapper.find('[data-testid="pnl-chart-skeleton"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="winrate-chart-skeleton"]').exists()).toBe(false)
  })

  it('keeps the result in the row and opens the rest under the month', async () => {
    const monthly = MONTH_NAMES.map((_, i) => month(i))
    monthly[2] = month(2, { total: 3, wins: 2, losses: 1, pnl: 200 })
    getMonthlyPerformance.mockResolvedValue(response({ best: 120, worst: -20, monthly }))

    const wrapper = await mountView()
    const headers = wrapper.findAll('thead th')
    const alwaysShown = headers.filter(th => !th.classes().includes('hidden')).map(th => th.text())
    expect(alwaysShown).toEqual(['Month', 'Win Rate', 'Total P&L'])

    // Only months with trades have something to open.
    const toggles = wrapper.findAll('tbody button')
    expect(toggles).toHaveLength(1)
    await toggles[0].trigger('click')
    expect(toggles[0].attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-testid="month-detail"]').text()).toContain('Avg Loss')
    await toggles[0].trigger('click')
    expect(wrapper.find('[data-testid="month-detail"]').exists()).toBe(false)
    // Let this view's delayed chart draw finish before the next test reads configs.
    await waitForCharts()
  })

  it('leaves gaps in the win rate line for months without trades', async () => {
    const monthly = MONTH_NAMES.map((_, i) => month(i))
    monthly[5] = month(5, { total: 4, wins: 3, losses: 1, pnl: 100 })
    monthly[8] = month(8, { total: 2, wins: 1, losses: 1, pnl: 10 })
    getMonthlyPerformance.mockResolvedValue(response({ best: 0, worst: 0, monthly }))

    await mountView()
    await waitForCharts()

    const winRate = chartConfigs.find((c) => c.type === 'line')
    const dataset = winRate.data.datasets[0]
    expect(dataset.data).toEqual([null, null, null, null, null, 75, null, null, 50, null, null, null])
    expect(dataset.spanGaps).toBe(false)
    expect(dataset.tension).toBe(0)
  })
})
