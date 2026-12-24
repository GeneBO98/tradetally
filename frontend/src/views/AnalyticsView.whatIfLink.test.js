import { flushPromises, shallowMount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia } from 'pinia'
import api from '@/services/api'
import AnalyticsView from './AnalyticsView.vue'

const access = vi.hoisted(() => ({ isProUser: true, showProLock: false }))
vi.mock('@/composables/useProAccess', () => ({ useProAccess: () => access }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useRoute: () => ({ query: {}, hash: '' }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { tier: 'pro', settings: {} }, proOnboardingStep: 0 }) }))
vi.mock('@/stores/uiPreferences', () => ({ useUiPreferencesStore: () => ({ notifyChanged: vi.fn(), get: vi.fn(), set: vi.fn() }) }))
vi.mock('@/lib/chartSetup', () => ({ Chart: vi.fn(() => ({ destroy: vi.fn(), update: vi.fn() })), chartGain: () => '', chartLoss: () => '', chartAccent: () => '' }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), put: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })) } }))

// A layout saved while the slot still held the What-If card.
const savedLayout = [
  { id: 'what-if-simulator', visible: true, size: 'full' },
  { id: 'overview', visible: true, size: 'full' }
]

async function render() {
  const wrapper = shallowMount(AnalyticsView, {
    global: { plugins: [createPinia()], stubs: { draggable: false, ProLockedSection: { template: '<slot />' }, RouterLink: { props: ['to'], template: '<a :data-to="JSON.stringify(to)"><slot /></a>' } } }
  })
  await flushPromises()
  return wrapper
}

describe('AnalyticsView What-If slot', () => {
  beforeEach(() => {
    api.get.mockReset().mockImplementation(async url => url === '/settings'
      ? { data: { settings: { analyticsChartLayout: savedLayout } } }
      : { data: {} })
    Object.assign(access, { isProUser: true, showProLock: false })
  })

  it('keeps a saved layout slot and links it to the Behavioral simulator tab', async () => {
    const wrapper = await render()
    const line = wrapper.get('[data-testid="what-if-simulator-link"]')
    expect(line.text()).toContain('What-If Simulator')
    expect(JSON.parse(line.get('a').attributes('data-to'))).toEqual({ name: 'behavioral-analytics', query: { tab: 'simulator' } })
    expect(line.find('.badge-primary').exists()).toBe(false)
    expect(api.get.mock.calls.map(([url]) => url)).not.toContain('/analytics/what-if')
  })

  it('marks the link Pro for users without Pro access', async () => {
    Object.assign(access, { isProUser: false, showProLock: true })
    const wrapper = await render()
    expect(wrapper.get('[data-testid="what-if-simulator-link"] .badge-primary').text()).toBe('Pro')
  })
})

describe('sector progress polling', () => {
  it('only refreshes the visible sector tab, stops on stalled progress and disposes its timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    const pending = { data: { uncategorizedSymbols: 3, totalSymbols: 5, processedSymbols: 2 } }
    api.get.mockReset().mockImplementation(async url => url.startsWith('/analytics/sectors') ? pending : { data: {} })
    access.isProUser = { value: true }
    const refreshCalls = () => api.get.mock.calls.filter(([url]) => url === '/analytics/sectors/refresh').length
    let wrapper
    try {
      wrapper = await render()
      await vi.advanceTimersByTimeAsync(60000)
      expect(refreshCalls()).toBe(0)
      expect(api.get.mock.calls.some(([url]) => url === '/analytics/sectors')).toBe(false)
      await wrapper.findAll('button').find(btn => btn.text().includes('By Symbol')).trigger('click')
      await vi.advanceTimersByTimeAsync(180000)
      expect(refreshCalls()).toBe(6)
      await wrapper.findAll('button').find(btn => btn.text() === 'Refresh').trigger('click')
      await flushPromises()
      expect(refreshCalls()).toBe(7)
      wrapper.unmount()
      wrapper = null
      await vi.advanceTimersByTimeAsync(90000)
      expect(refreshCalls()).toBe(7)
    } finally {
      wrapper?.unmount()
      access.isProUser = true
      vi.useRealTimers()
    }
  })
})
