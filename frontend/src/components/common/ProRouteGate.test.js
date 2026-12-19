import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import ProRouteGate from '@/components/common/ProRouteGate.vue'
import ProLockedSection from '@/components/common/ProLockedSection.vue'
import { useAuthStore } from '@/stores/auth'
import { resetTrialEligibility } from '@/composables/useProUpgradeCta'
import { getProRouteGate } from '@/constants/proRouteGates'

const { get, track, registrationConfig } = vi.hoisted(() => ({
  get: vi.fn(),
  track: vi.fn(),
  registrationConfig: { value: { billingEnabled: true } }
}))
vi.mock('@/services/api', () => ({ default: { get } }))
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))
vi.mock('@/composables/useRegistrationMode', async () => {
  const { computed, ref: vueRef } = await import('vue')
  const config = vueRef(null)
  return {
    useRegistrationMode: () => {
      config.value = registrationConfig.value
      return { registrationConfig: config, isBillingEnabled: computed(() => config.value?.billingEnabled === true) }
    }
  }
})
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, useRoute: () => ({ name: 'trade-management', path: '/analysis/trade-management', fullPath: '/analysis/trade-management' }) }
})

const RouterLinkStub = { props: ['to'], template: '<a :href="to"><slot /></a>' }
const gate = getProRouteGate('trade_management')

function mountGate() {
  const viewMounted = ref(false)
  const View = { setup() { viewMounted.value = true }, template: '<div data-testid="real-view">Real view</div>' }
  const wrapper = mount(ProRouteGate, {
    props: { gate },
    slots: { default: View },
    global: { stubs: { RouterLink: RouterLinkStub } }
  })
  return { wrapper, viewMounted }
}

describe('ProRouteGate', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetTrialEligibility()
    get.mockReset()
    track.mockReset()
    registrationConfig.value = { billingEnabled: true }
  })

  it('renders the in-page lock for a free user and never mounts the view', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: false, subscription: null } } })
    useAuthStore().user = { id: 'u1', tier: 'free', billingEnabled: true, role: 'user' }
    const { wrapper, viewMounted } = mountGate()
    await flushPromises()

    expect(viewMounted.value).toBe(false)
    expect(wrapper.find('[data-testid="real-view"]').exists()).toBe(false)
    expect(wrapper.find('h1').text()).toBe('Trade Management')
    expect(wrapper.text()).toContain('Trade Management is a Pro feature')
    expect(wrapper.text()).toContain(gate.description)
    const cta = wrapper.find('a')
    expect(cta.text()).toBe('Start 14-day free trial')
    expect(cta.attributes('href')).toBe('/pricing?feature=trade_management&redirect=%2Fanalysis%2Ftrade-management')
    expect(track).toHaveBeenCalledWith('upgrade_prompt_shown', expect.objectContaining({ feature: 'trade_management', placement: 'route_gate' }))

    await cta.trigger('click')
    expect(track).toHaveBeenCalledWith('upgrade_prompt_clicked', expect.objectContaining({ feature: 'trade_management', placement: 'route_gate' }))
  })

  it('labels the CTA "See Pro plans" once the trial is used', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: true } } })
    useAuthStore().user = { id: 'u2', tier: 'free', billingEnabled: true }
    const { wrapper } = mountGate()
    await flushPromises()
    expect(wrapper.find('a').text()).toBe('See Pro plans')
  })

  it('renders the real view for Pro users', async () => {
    useAuthStore().user = { id: 'u3', tier: 'pro', billingEnabled: true }
    const { wrapper, viewMounted } = mountGate()
    await flushPromises()
    expect(viewMounted.value).toBe(true)
    expect(wrapper.find('[data-testid="pro-route-gate"]').exists()).toBe(false)
    expect(get).not.toHaveBeenCalled()
  })

  it('renders the real view when billing is disabled for the user (self-hosted)', async () => {
    useAuthStore().user = { id: 'u4', tier: 'free', billingEnabled: false }
    const { wrapper, viewMounted } = mountGate()
    await flushPromises()
    expect(viewMounted.value).toBe(true)
    expect(wrapper.text()).not.toContain('Pro feature')
  })

  it('renders the real view when the instance has billing disabled', async () => {
    registrationConfig.value = { billingEnabled: false }
    useAuthStore().user = { id: 'u5', tier: 'free', billingEnabled: true }
    const { viewMounted } = mountGate()
    await flushPromises()
    expect(viewMounted.value).toBe(true)
  })

  it('renders neither view nor lock until the user loads', async () => {
    useAuthStore().user = null
    const { wrapper, viewMounted } = mountGate()
    await flushPromises()
    expect(viewMounted.value).toBe(false)
    expect(wrapper.find('[data-testid="pro-route-gate"]').exists()).toBe(false)
  })
})

describe('ProLockedSection CTA', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetTrialEligibility()
    get.mockReset()
    track.mockReset()
  })

  it('links to pricing with the feature and return path and reports the feature key', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: false } } })
    useAuthStore().user = { id: 'u6', tier: 'free', billingEnabled: true }
    const wrapper = mount(ProLockedSection, {
      props: { title: 'AI Insight', description: 'Daily insight.', feature: 'ai_analysis' },
      global: { stubs: { RouterLink: RouterLinkStub } }
    })
    await flushPromises()
    const cta = wrapper.find('a')
    expect(cta.text()).toBe('Start 14-day free trial')
    expect(cta.attributes('href')).toBe('/pricing?feature=ai_analysis&redirect=%2Fanalysis%2Ftrade-management')
    await cta.trigger('click')
    expect(track).toHaveBeenCalledWith('upgrade_prompt_clicked', expect.objectContaining({ feature: 'ai_analysis', placement: 'locked_section' }))
  })

  it('renders the slot for Pro users', () => {
    useAuthStore().user = { id: 'u7', tier: 'pro', billingEnabled: true }
    const wrapper = mount(ProLockedSection, {
      props: { title: 'T', description: 'D' },
      slots: { default: '<p data-testid="real">real</p>' },
      global: { stubs: { RouterLink: RouterLinkStub } }
    })
    expect(wrapper.find('[data-testid="real"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="pro-locked-section"]').exists()).toBe(false)
  })
})
