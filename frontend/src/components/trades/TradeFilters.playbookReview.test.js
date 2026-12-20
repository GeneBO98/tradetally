import { mount, flushPromises } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { pick, selectHandle, optionsOf, selectedValue } from '@/test/baseSelect'

const { routeQuery, proState } = vi.hoisted(() => ({
  routeQuery: {},
  proState: { isPro: true }
}))

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal()),
  useRoute: () => ({ query: routeQuery }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/services/api', () => ({
  default: { get: vi.fn().mockResolvedValue({ data: {} }) }
}))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => ({ filters: null }) }))
vi.mock('@/stores/uiPreferences', () => ({ useUiPreferencesStore: () => ({ notifyChanged: vi.fn() }) }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({ selectedAccount: ref(null) })
}))
vi.mock('@/composables/useProAccess', () => ({
  useProAccess: () => ({
    isProUser: computed(() => proState.isPro),
    isTierResolved: computed(() => true),
    showProLock: computed(() => !proState.isPro)
  })
}))

async function mountFilters() {
  const { default: TradeFilters } = await import('./TradeFilters.vue')
  const wrapper = mount(TradeFilters, {
    attachTo: document.body,
    global: {
      stubs: { TagManagement: true, DropdownItemManager: true, SymbolAutocomplete: true, ProUpgradePrompt: true }
    }
  })
  await flushPromises()
  return wrapper
}

const lastEmitted = wrapper => {
  const events = wrapper.emitted('filter') || []
  return events[events.length - 1]?.[0]
}

describe('TradeFilters', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    for (const key of Object.keys(routeQuery)) delete routeQuery[key]
    proState.isPro = true
  })

  it('does not attach a document listener after unmounting during the opening delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const wrapper = await mountFilters()
      wrapper.unmount()
      const listener = vi.spyOn(document, 'addEventListener')
      vi.advanceTimersByTime(100)
      expect(listener).not.toHaveBeenCalledWith('click', expect.any(Function))
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('discards canceled date edits on a mounted dialog and persists applied periods', async () => {
    localStorage.setItem('tradeFiltersPeriod', 'all')
    const wrapper = await mountFilters()
    await wrapper.setProps({ dialogOpen: true, periodOnly: true })
    await pick(wrapper, '[aria-label="Time period"]', 'custom')
    await wrapper.get('#startDate').setValue('2026-03-01')
    await wrapper.setProps({ dialogOpen: false })
    expect(localStorage.getItem('tradeFiltersPeriod')).toBe('all')
    await wrapper.setProps({ dialogOpen: true })
    expect(selectedValue(wrapper, '[aria-label="Time period"]')).toBe('all')
    expect(wrapper.find('#startDate').exists()).toBe(false)
    await pick(wrapper, '[aria-label="Time period"]', 'last_month')
    await wrapper.get('button.btn-primary').trigger('click')
    await wrapper.setProps({ dialogOpen: false })
    expect(lastEmitted(wrapper).date_preset).toBe('last_month')
    expect(localStorage.getItem('tradeFiltersPeriod')).toBe('last_month')
    expect(selectedValue(wrapper, '[aria-label="Time period"]')).toBe('last_month')
    wrapper.unmount()
  })

  it('applies playbook_review from the URL and opens the advanced panel', async () => {
    routeQuery.playbook_review = 'unreviewed'
    const wrapper = await mountFilters()

    expect(lastEmitted(wrapper)).toEqual(expect.objectContaining({ playbook_review: 'unreviewed' }))
    const button = wrapper.find('[data-testid="playbook-review-filter"]')
    expect(button.exists()).toBe(true)
    expect(button.text()).toBe('Not reviewed')
    wrapper.unmount()
  })

  it('lets the user pick a review status', async () => {
    const wrapper = await mountFilters()
    wrapper.vm.$.setupState.showAdvanced = true
    await flushPromises()

    await wrapper.find('[data-testid="playbook-review-filter"]').trigger('click')
    const option = wrapper.findAll('[data-dropdown="playbookReview"] .dropdown-menu > div')
      .find(el => el.text() === 'Reviewed')
    await option.trigger('click')
    expect(wrapper.find('[data-testid="playbook-review-filter"]').text()).toBe('Reviewed')

    wrapper.vm.$.setupState.applyFilters()
    expect(lastEmitted(wrapper).playbook_review).toBe('reviewed')
    wrapper.unmount()
  })

  it('does not send the filter for free users (playbooks are Pro)', async () => {
    proState.isPro = false
    routeQuery.playbook_review = 'unreviewed'
    const wrapper = await mountFilters()
    expect(lastEmitted(wrapper)).not.toHaveProperty('playbook_review')
    wrapper.unmount()
  })
})
