import { describe, it, expect, beforeEach, vi } from 'vitest'
import { shallowMount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { resetTrialEligibility } from '@/composables/useProUpgradeCta'
import SettingsView from './SettingsView.vue'

const { get, put, showSuccess, showError } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  showSuccess: vi.fn(),
  showError: vi.fn()
}))
vi.mock('@/services/api', () => ({ default: { get, put, post: vi.fn(), delete: vi.fn() } }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess, showError, showDangerConfirmation: vi.fn() })
}))
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track: vi.fn() }) }))
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    useRoute: () => ({ name: 'settings', path: '/settings', fullPath: '/settings', query: {}, params: {} }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
  }
})

function mountSettings(user, settings = { edgeReportEnabled: false }) {
  get.mockImplementation(async (path) => {
    if (path === '/settings') return { data: { settings } }
    if (path === '/billing/subscription') return { data: { data: { has_used_trial: false, subscription: null } } }
    return { data: {} }
  })
  useAuthStore().user = user
  return shallowMount(SettingsView, {
    global: {
      stubs: {
        RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }
      }
    }
  })
}

function edgeSwitch(wrapper) {
  return wrapper.find('#edgeReportEnabled')
}

describe('Settings: Weekly Edge Report switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetTrialEligibility()
    get.mockReset()
    put.mockReset()
    showSuccess.mockReset()
    showError.mockReset()
  })

  it('is disabled with a Pro badge and trial CTA for free users', async () => {
    const wrapper = mountSettings({ id: 'u1', tier: 'free', billingEnabled: true, role: 'user' })
    await flushPromises()

    expect(edgeSwitch(wrapper).attributes('disabled')).toBeDefined()
    expect(edgeSwitch(wrapper).attributes('aria-checked')).toBe('false')
    expect(wrapper.find('[data-testid="edge-report-pro-badge"]').text()).toBe('Pro')
    const note = wrapper.find('[data-testid="edge-report-pro-note"]')
    expect(note.text()).toContain('Weekly Edge Report is part of Pro.')
    expect(note.find('a').text()).toBe('Start 14-day free trial')
    expect(note.find('a').attributes('href')).toBe('/pricing?feature=edge_report&redirect=%2Fsettings')

    await edgeSwitch(wrapper).trigger('click')
    expect(put).not.toHaveBeenCalled()
  })

  it('shows no Pro marker when billing is disabled (self-hosted)', async () => {
    const wrapper = mountSettings({ id: 'u2', tier: 'free', billingEnabled: false, role: 'user' })
    await flushPromises()
    expect(edgeSwitch(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="edge-report-pro-badge"]').exists()).toBe(false)
  })

  it('saves immediately for Pro users', async () => {
    put.mockResolvedValue({ data: { settings: {} } })
    const wrapper = mountSettings({ id: 'u3', tier: 'pro', billingEnabled: true, role: 'user' })
    await flushPromises()

    await edgeSwitch(wrapper).trigger('click')
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/settings', { edgeReportEnabled: true })
    expect(edgeSwitch(wrapper).attributes('aria-checked')).toBe('true')
    expect(showSuccess).toHaveBeenCalled()
  })

  it('reverts and reports the error when the save fails', async () => {
    put.mockRejectedValue({ response: { status: 403, data: { error: 'Weekly Edge Report is part of Pro' } } })
    const wrapper = mountSettings({ id: 'u4', tier: 'pro', billingEnabled: true, role: 'user' })
    await flushPromises()

    await edgeSwitch(wrapper).trigger('click')
    await flushPromises()
    expect(edgeSwitch(wrapper).attributes('aria-checked')).toBe('false')
    expect(showError).toHaveBeenCalledWith('Error', 'Weekly Edge Report is part of Pro')
  })
})
