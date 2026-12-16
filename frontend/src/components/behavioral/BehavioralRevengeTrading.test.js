import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import BehavioralRevengeTrading from './BehavioralRevengeTrading.vue'

vi.mock('@/composables/useUserTimezone', () => ({ useUserTimezone: () => ({}) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({ useCurrencyFormatter: () => ({}) }))

it('distinguishes empty event history from an all-clear result', () => {
  const wrapper = mount(BehavioralRevengeTrading, {
    props: { pagination: { total: 0 }, revengeAnalysis: { events: [], analysis_freshness: { latest_analysis_run_at: null } } },
  })
  expect(wrapper.text()).toContain('No recorded revenge trading events')
  expect(wrapper.text()).not.toContain('Current calculation')
  expect(wrapper.text()).not.toContain('Great job')
})
