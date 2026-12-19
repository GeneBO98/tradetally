import { describe, it, expect, beforeEach, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import {
  buildPricingLink,
  isTrialEligible,
  loadTrialEligibility,
  resetTrialEligibility,
  useProUpgradeCta,
  TRIAL_CTA_LABEL,
  PLANS_CTA_LABEL
} from '@/composables/useProUpgradeCta'

const { get, track } = vi.hoisted(() => ({ get: vi.fn(), track: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { get } }))
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, useRoute: () => ({ name: 'trade-management', path: '/analysis/trade-management', fullPath: '/analysis/trade-management?tab=r' }) }
})

function mountCta(options) {
  let api
  const Comp = defineComponent({
    setup() {
      api = useProUpgradeCta(options)
      return () => h('a', { href: api.pricingLink.value, onClick: api.trackClick }, api.ctaLabel.value)
    }
  })
  const wrapper = mount(Comp)
  return { wrapper, api: () => api }
}

describe('buildPricingLink', () => {
  it('carries the feature and the return path', () => {
    expect(buildPricingLink('trade_management', '/analysis/trade-management?tab=r'))
      .toBe('/pricing?feature=trade_management&redirect=%2Fanalysis%2Ftrade-management%3Ftab%3Dr')
  })

  it('omits an empty feature and defaults the redirect', () => {
    expect(buildPricingLink(null, '')).toBe('/pricing?redirect=%2F')
  })
})

describe('isTrialEligible', () => {
  it('is true only for a user with no trial and no subscription on file', () => {
    expect(isTrialEligible({ has_used_trial: false, subscription: null, isOnTrial: false })).toBe(true)
    expect(isTrialEligible({ has_used_trial: true, subscription: null })).toBe(false)
    expect(isTrialEligible({ has_used_trial: false, subscription: { status: 'canceled' } })).toBe(false)
    expect(isTrialEligible({ has_used_trial: false, isOnTrial: true })).toBe(false)
    expect(isTrialEligible({})).toBe(false)
    expect(isTrialEligible(null)).toBe(false)
  })
})

describe('useProUpgradeCta', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetTrialEligibility()
    get.mockReset()
    track.mockReset()
    useAuthStore().user = { id: 'u1', tier: 'free', billingEnabled: true }
  })

  it('offers the trial to a trial-eligible user', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: false, subscription: null } } })
    const { wrapper } = mountCta({ feature: 'trade_management', placement: 'route_gate', visible: ref(true) })
    expect(wrapper.text()).toBe(PLANS_CTA_LABEL)
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/billing/subscription')
    expect(wrapper.text()).toBe(TRIAL_CTA_LABEL)
    expect(wrapper.find('a').attributes('href'))
      .toBe('/pricing?feature=trade_management&redirect=%2Fanalysis%2Ftrade-management%3Ftab%3Dr')
  })

  it('shows plans when the trial was used or the lookup fails', async () => {
    get.mockResolvedValueOnce({ data: { data: { has_used_trial: true, subscription: null } } })
    const used = mountCta({ feature: 'edge_report', visible: ref(true) })
    await flushPromises()
    expect(used.wrapper.text()).toBe(PLANS_CTA_LABEL)

    resetTrialEligibility()
    get.mockRejectedValueOnce(Object.assign(new Error('400'), { response: { status: 400 } }))
    const failed = mountCta({ feature: 'edge_report', visible: ref(true) })
    await flushPromises()
    expect(failed.wrapper.text()).toBe(PLANS_CTA_LABEL)
  })

  it('does not look anything up while the prompt is hidden', async () => {
    mountCta({ feature: 'edge_report', visible: ref(false) })
    await flushPromises()
    expect(get).not.toHaveBeenCalled()
    expect(track).not.toHaveBeenCalled()
  })

  it('shares one lookup between gates', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: true } } })
    mountCta({ feature: 'a', visible: ref(true) })
    mountCta({ feature: 'b', visible: ref(true) })
    await loadTrialEligibility('u1')
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('reports shown and clicked with the feature key', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: false } } })
    const { wrapper } = mountCta({ feature: 'ai_analysis', placement: 'locked_section', variant: 'compact', visible: ref(true) })
    await flushPromises()
    expect(track).toHaveBeenCalledWith('upgrade_prompt_shown', expect.objectContaining({
      feature: 'ai_analysis', placement: 'locked_section', variant: 'compact', cta: 'trial'
    }))
    await wrapper.find('a').trigger('click')
    expect(track).toHaveBeenCalledWith('upgrade_prompt_clicked', expect.objectContaining({
      feature: 'ai_analysis', placement: 'locked_section', path: '/analysis/trade-management', cta: 'trial'
    }))
  })

  it('falls back to the route name when no feature key is given', async () => {
    get.mockResolvedValue({ data: { data: { has_used_trial: true } } })
    const { wrapper } = mountCta({ visible: ref(true) })
    await flushPromises()
    await wrapper.find('a').trigger('click')
    expect(track).toHaveBeenCalledWith('upgrade_prompt_clicked', expect.objectContaining({ feature: 'trade-management' }))
  })
})
