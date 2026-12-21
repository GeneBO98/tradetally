import { shallowMount, flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import EdgeReportView from './EdgeReportView.vue'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { get, post: vi.fn() } }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn() })
}))
// The hosted build adds a Pro tour to this view; these keep the test shared.
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { tier: 'pro' }, proOnboardingStep: null }) }))
vi.mock('@/composables/useProAccess', async () => {
  const { ref } = await import('vue')
  return { useProAccess: () => ({ isProUser: ref(true), isTierResolved: ref(true), showProLock: ref(false) }) }
})

const report = edge => ({
  id: 'r1', week_start: '2026-12-07', week_end: '2026-12-13',
  report: {
    week: { total_trades: 8, winning_trades: 4, losing_trades: 4, win_rate: 50, total_pnl: 40, profit_factor: 1.2 },
    edge,
    leak: null,
    action_item: 'Review this week\'s TSLA trades against your plan before trading it again.'
  }
})

async function mountWith(edge) {
  get.mockResolvedValue({ data: { reports: [report(edge)] } })
  const wrapper = shallowMount(EdgeReportView)
  await flushPromises()
  return wrapper
}

describe('Edge Report wording', () => {
  it('labels the best group as this week\'s result and flags a small sample', async () => {
    const wrapper = await mountWith({ type: 'symbol', name: 'AAPL', trades: 3, win_rate: 66.67, total_pnl: 150 })
    expect(wrapper.text()).toContain('Best this week')
    expect(wrapper.text()).toContain('Biggest drag this week')
    expect(wrapper.text()).not.toMatch(/Your edge|Your leak/)
    expect(wrapper.find('[data-edge-small-sample]').text()).toBe('3 trades is too few to call this an edge yet.')
  })

  it('does not flag a group with enough trades', async () => {
    const wrapper = await mountWith({ type: 'symbol', name: 'AAPL', trades: 12, win_rate: 60, total_pnl: 900 })
    expect(wrapper.find('[data-edge-small-sample]').exists()).toBe(false)
  })

  it('reads well for a one-trade edge kept in an older report', async () => {
    const wrapper = await mountWith({ type: 'symbol', name: 'NVDA', trades: 1, win_rate: 100, total_pnl: 900 })
    expect(wrapper.find('[data-edge-small-sample]').text()).toBe('One trade is too few to call this an edge yet.')
  })
})

describe('Edge Report profit factor', () => {
  it.each([[999.99, '∞'], [1.2, '1.20']])('shows %s as %s', async (profit_factor, shown) => {
    const row = report(null)
    row.report.week.profit_factor = profit_factor
    get.mockResolvedValue({ data: { reports: [row] } })
    const wrapper = shallowMount(EdgeReportView)
    await flushPromises()
    const label = wrapper.findAll('.text-label').find(node => node.text() === 'Profit Factor')
    expect(label.element.nextElementSibling.textContent.trim()).toBe(shown)
  })
})
