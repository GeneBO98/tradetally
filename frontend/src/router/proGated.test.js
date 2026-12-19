import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { RouterView } from 'vue-router'
import router, { proGated } from '@/router'
import { PRO_ROUTE_GATES } from '@/constants/proRouteGates'
import { resetTrialEligibility } from '@/composables/useProUpgradeCta'

const { user, registration, trackFeatureUsage, get, fetchRegistrationConfig } = vi.hoisted(() => ({
  user: { id: 'u1', tier: 'free', billingEnabled: true, role: 'user' },
  registration: { billingEnabled: true },
  trackFeatureUsage: vi.fn(),
  get: vi.fn(),
  fetchRegistrationConfig: vi.fn()
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: true, user, fetchUser: vi.fn() }) }))
vi.mock('@/composables/useRegistrationMode', async () => {
  const { computed, ref } = await import('vue')
  const config = ref(null)
  return {
    useRegistrationMode: () => {
      config.value = { ...registration }
      return {
        registrationConfig: config,
        fetchRegistrationConfig,
        isBillingEnabled: computed(() => config.value?.billingEnabled === true)
      }
    }
  }
})
vi.mock('@/composables/useAnalytics', () => ({
  useAnalytics: () => ({ track: vi.fn(), trackPageView: vi.fn(), trackFeatureUsage, identifyUser: vi.fn() })
}))
vi.mock('@/services/api', () => ({ default: { get, put: vi.fn(), post: vi.fn() } }))
// Keep the real views out of this test: every gated route resolves to this stub.
vi.mock('@/views/TradeManagementView.vue', () => ({
  default: { name: 'TradeManagementView', template: '<div data-testid="real-view">real</div>' }
}))

const FREE_ROUTES = [
  '/analysis/trade-management', '/metrics/health', '/analysis', '/analysis/compare',
  '/analysis/retirement', '/markets', '/price-alerts', '/web-mentions', '/notifications',
  '/metrics/edge-report', '/metrics/partial-exits'
]

function proRoutes() {
  return router.getRoutes().filter(route => route.meta.proFeature)
}

describe('Pro-gated routes', () => {
  beforeEach(() => {
    resetTrialEligibility()
    get.mockReset()
    get.mockResolvedValue({ data: { data: { has_used_trial: true } } })
    trackFeatureUsage.mockReset()
    user.tier = 'free'
    registration.billingEnabled = true
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  })

  it('uses an in-page lock (proFeature) instead of the pricing redirect on every Pro page', () => {
    expect(router.getRoutes().filter(route => route.meta.requiresTier)).toEqual([])
    const keys = proRoutes().map(route => route.meta.proFeature)
    expect(keys.length).toBeGreaterThanOrEqual(15)
    for (const key of keys) expect(PRO_ROUTE_GATES[key]).toBeTruthy()
    for (const route of proRoutes()) expect(typeof route.components.default).toBe('function')
  })

  it.each(FREE_ROUTES)('keeps a free user on %s', async (path) => {
    await router.push(path)
    expect(router.currentRoute.value.path).toBe(path)
    expect(router.currentRoute.value.meta.proFeature).toBeTruthy()
  })

  it('renders the lock, not the view, for a free user and skips feature_usage', async () => {
    await router.push('/analysis/trade-management')
    const App = defineComponent({ render: () => h(RouterView) })
    const wrapper = mount(App, { global: { plugins: [createPinia(), router], stubs: { RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
    await flushPromises()
    expect(wrapper.find('[data-testid="real-view"]').exists()).toBe(false)
    expect(wrapper.find('h1').text()).toBe('Trade Management')
    expect(wrapper.text()).toContain('Trade Management is a Pro feature')
    expect(wrapper.find('a').attributes('href')).toBe('/pricing?feature=trade_management&redirect=%2Fanalysis%2Ftrade-management')
    expect(trackFeatureUsage).not.toHaveBeenCalled()
  })

  it('renders the view for Pro users and on billing-disabled instances', async () => {
    for (const setup of [() => { user.tier = 'pro' }, () => { registration.billingEnabled = false }]) {
      user.tier = 'free'
      registration.billingEnabled = true
      setup()
      await router.push('/')
      await router.push('/analysis/trade-management')
      const App = defineComponent({ render: () => h(RouterView) })
      const wrapper = mount(App, { global: { plugins: [createPinia(), router] } })
      await flushPromises()
      expect(wrapper.find('[data-testid="real-view"]').exists()).toBe(true)
      expect(trackFeatureUsage).toHaveBeenCalledWith('trade-management', expect.anything())
      trackFeatureUsage.mockReset()
      wrapper.unmount()
    }
  })

  it('rejects unknown gate keys at definition time', () => {
    expect(() => proGated('not_a_feature', () => Promise.resolve({}))).toThrow(/Unknown Pro route gate/)
  })
})
