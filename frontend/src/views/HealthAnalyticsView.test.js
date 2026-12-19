import { shallowMount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import HealthAnalyticsView from './HealthAnalyticsView.vue'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { get, post: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { id: 'user-1' } }) }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({ useGlobalAccountFilter: () => ({ selectedAccount: ref(null) }) }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn(), showWarning: vi.fn() })
}))

const insights = [
  { id: 1, insightType: 'sleep_quality', title: 'Better days after 7+ hours of sleep', description: 'a', confidence: '0.80' },
  { id: 2, insightType: 'heart_rate', title: 'Higher win rate on higher-HRV days', description: 'b', confidence: '0.50' },
  { id: 3, insightType: 'insufficient_data', title: 'No clear link yet', description: 'c', confidence: '0.00' }
]

describe('health insight evidence labels', () => {
  it('shows the grade instead of a percentage confidence', async () => {
    get.mockImplementation(async url => ({ data: url === '/health/insights' ? { insights } : { data: [], connected: [] } }))
    const wrapper = shallowMount(HealthAnalyticsView)
    await flushPromises()
    const labels = wrapper.findAll('[data-health-evidence]').map(node => node.text())
    expect(labels).toEqual(['Clear in your data so far', 'Limited evidence, could be chance'])
    expect(wrapper.text()).not.toContain('Confidence:')
  })
})
