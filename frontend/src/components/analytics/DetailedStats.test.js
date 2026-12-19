import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import DetailedStats from '@/components/analytics/DetailedStats.vue'
import { useAuthStore } from '@/stores/auth'

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, useRoute: () => ({ fullPath: '/metrics', query: {}, params: {} }) }
})
vi.mock('@/components/common/StockLogo.vue', () => ({
  __esModule: true,
  default: { name: 'StockLogo', template: '<span></span>' }
}))

const overview = { sqn: '3.21', kelly_percentage: '17.89', k_ratio: '4.56', pnl_std_dev: 123.45 }

function mountStats(props = {}) {
  return mount(DetailedStats, {
    props: { overview, symbolStats: [], ...props },
    global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } }
  })
}

describe('DetailedStats Pro gating', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('never renders advanced metric values for free users', () => {
    useAuthStore().user = { tier: 'free', billingEnabled: true }
    const wrapper = mountStats({ isFreeTier: true })
    const text = wrapper.text()
    expect(text).not.toContain('3.21')
    expect(text).not.toContain('17.89')
    expect(text).not.toContain('4.56')
    expect(text).toContain('Pro Feature')
  })

  it('does not render values or the lock while the user is still loading', () => {
    const wrapper = mountStats({ isFreeTier: false })
    expect(wrapper.text()).not.toContain('3.21')
    expect(wrapper.text()).not.toContain('Pro Feature')
  })

  it('renders advanced metric values for Pro users', () => {
    useAuthStore().user = { tier: 'pro', billingEnabled: true }
    const wrapper = mountStats({ isFreeTier: false })
    const text = wrapper.text()
    expect(text).toContain('3.21')
    expect(text).toContain('17.89%')
    expect(text).toContain('4.56')
    expect(text).not.toContain('Pro Feature')
  })
})

describe('DetailedStats win/loss rows', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  function statRow(wrapper, label) {
    const row = wrapper.find(`[data-stat="${label}"]`)
    expect(row.exists()).toBe(true)
    return row.findAll('span')[1]
  }

  // /analytics/overview sends worst_trade = MIN(pnl) and avg_loss = 0 when
  // there are no losses, so an all-winning account would read "$50 loss".
  it('shows a neutral dash for loss stats when there are no losing trades', () => {
    const wrapper = mountStats({
      overview: {
        total_trades: 1, winning_trades: 1, losing_trades: 0,
        total_pnl: 50, best_trade: 50, worst_trade: 50,
        avg_win: 50, avg_loss: 0, profit_factor: 'Infinite'
      }
    })

    const largestLoss = statRow(wrapper, 'Largest Loss')
    expect(largestLoss.text()).toBe('—')
    expect(largestLoss.classes()).not.toContain('text-red-600')
    expect(largestLoss.attributes('title')).toBe('No losing trades')

    const avgLoss = statRow(wrapper, 'Average Losing Trade')
    expect(avgLoss.text()).toBe('—')
    expect(avgLoss.classes()).not.toContain('text-red-600')

    expect(statRow(wrapper, 'Largest Gain').text()).toContain('50.00')
    expect(statRow(wrapper, 'Largest Gain').classes()).toContain('text-green-700')
  })

  it('shows a neutral dash for win stats when there are no winning trades', () => {
    const wrapper = mountStats({
      overview: {
        total_trades: 1, winning_trades: 0, losing_trades: 1,
        total_pnl: -20, best_trade: -20, worst_trade: -20,
        avg_win: 0, avg_loss: -20, profit_factor: '0.00'
      }
    })

    expect(statRow(wrapper, 'Largest Gain').text()).toBe('—')
    expect(statRow(wrapper, 'Largest Gain').classes()).not.toContain('text-green-700')
    expect(statRow(wrapper, 'Average Winning Trade').text()).toBe('—')
    expect(statRow(wrapper, 'Largest Loss').text()).toContain('20.00')
    expect(statRow(wrapper, 'Largest Loss').classes()).toContain('text-red-600')
  })

  it('renders an infinite profit factor as ∞ with an accessible title', () => {
    const wrapper = mountStats({
      overview: { total_trades: 1, winning_trades: 1, losing_trades: 0, profit_factor: 'Infinite' }
    })
    const pf = statRow(wrapper, 'Profit Factor')
    expect(pf.text()).toBe('∞')
    expect(pf.attributes('title')).toBe('No losing trades')
  })
})

describe('DetailedStats profit factor', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('shows a no-loss profit factor as infinity, like the Dashboard', () => {
    const wrapper = mountStats({ overview: { ...overview, profit_factor: '999.99' }, isFreeTier: true })
    expect(wrapper.text()).toContain('∞')
    expect(wrapper.text()).not.toContain('999.99')
  })

  it('shows a normal profit factor as a number', () => {
    const wrapper = mountStats({ overview: { ...overview, profit_factor: '4.20' }, isFreeTier: true })
    expect(wrapper.text()).toContain('4.2')
  })
})
