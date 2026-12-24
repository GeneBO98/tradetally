import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import router from '@/router'
import api from '@/services/api'
import BehavioralAnalyticsView from './BehavioralAnalyticsView.vue'

const { track, user } = vi.hoisted(() => ({ track: vi.fn(), user: { tier: 'free', billingEnabled: true } }))
vi.mock('@/composables/useAnalytics', () => ({
  useAnalytics: () => ({ track, trackPageView: vi.fn(), trackFeatureUsage: vi.fn() })
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: true, user }) }))
vi.mock('@/composables/useRegistrationMode', () => ({
  useRegistrationMode: () => ({ registrationConfig: { value: {} }, isBillingEnabled: { value: true } })
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))

async function render(hasAccess, query = {}) {
  user.tier = hasAccess ? 'pro' : 'free'
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  api.get.mockImplementation(async path => {
    if (path === '/features/check/behavioral_analytics') return { data: { hasAccess } }
    return { data: { data: path.endsWith('/alerts') ? [] : {} } }
  })
  await router.replace({ name: 'behavioral-analytics', query })
  expect(router.currentRoute.value.name).toBe('behavioral-analytics')
  const wrapper = shallowMount(BehavioralAnalyticsView, { global: { plugins: [createPinia(), router], stubs: { teleport: true, StickyFilterBar: false, FilterButton: false, BaseModal: false } } })
  await flushPromises()
  return wrapper
}

describe('discipline simulator tab', () => {
  it.each([true, false])('tracks selection with has_access=%s while keeping results gated', async hasAccess => {
    const wrapper = await render(hasAccess)
    expect(track).not.toHaveBeenCalled()
    await wrapper.findAll('nav button').find(b => b.text() === 'What-If Simulator').trigger('click')
    await flushPromises()
    expect(track.mock.calls).toEqual([['discipline_simulator_tab_selected', { has_access: hasAccess }]])
    expect(wrapper.findComponent({ name: 'DisciplineSimulator' }).exists()).toBe(hasAccess)
    expect(wrapper.findComponent({ name: 'ProUpgradePrompt' }).exists()).toBe(!hasAccess)
    if (!hasAccess) expect(api.get.mock.calls).toEqual([['/features/check/behavioral_analytics']])
    wrapper.unmount()
  })

  it('applies the full trade filter panel to the simulator and keeps the selected range visible', async () => {
    localStorage.removeItem('behavioralAnalyticsFilters')
    const wrapper = await render(true, { tab: 'simulator' })
    const trigger = wrapper.get('button[aria-haspopup="dialog"]')
    const bar = wrapper.getComponent({ name: 'StickyFilterBar' })
    const panel = () => wrapper.getComponent({ name: 'TradeFilters' })
    expect(wrapper.text()).toContain('All time')
    expect(wrapper.findComponent({ name: 'BehaviorOverview' }).exists()).toBe(false)
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(bar.props('overlayOpen')).toBe(false)
    expect(panel().props('periodOnly')).toBe(false)
    expect(bar.props('compactOverlay')).toBe(false)
    await trigger.trigger('click')
    expect(bar.props('overlayOpen')).toBe(true)
    const scope = {
      startDate: '2026-03-01', endDate: '2026-03-15', accounts: 'A', symbol: 'XYZ',
      setups: 'Gap', tags: 'plan,trend', daysOfWeek: '1,3', market_sessions: 'regular', minPnl: 0
    }
    panel().vm.$emit('filter', scope)
    await flushPromises()
    expect(bar.props('overlayOpen')).toBe(false)
    expect(wrapper.text()).toContain('Mar 1 - Mar 15, 2026')
    expect(bar.props('filters')).toEqual(scope)
    expect(wrapper.getComponent({ name: 'DisciplineSimulator' }).props('filters')).toEqual(scope)
    await router.replace({ query: { tab: 'overview' } })
    await flushPromises()
    expect(panel().props('periodOnly')).toBe(false)
    expect(bar.props('compactOverlay')).toBe(false)
    expect(wrapper.getComponent({ name: 'BehaviorOverview' }).props('filters')).toEqual({ startDate: '2026-03-01', endDate: '2026-03-15', accounts: 'A' })
    wrapper.unmount()
    localStorage.removeItem('behavioralAnalyticsFilters')
  })

  it('resolves access before counting a direct link and ignores unrelated query changes', async () => {
    const wrapper = await render(true, { tab: 'simulator' })
    await router.replace({ query: { tab: 'simulator', filter: 'example' } })
    await flushPromises()
    expect(track.mock.calls).toEqual([['discipline_simulator_tab_selected', { has_access: true }]])
    wrapper.unmount()
  })
})
