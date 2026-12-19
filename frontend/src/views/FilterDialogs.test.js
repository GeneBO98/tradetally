import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import DiaryView from './DiaryView.vue'
import PartialExitAnalyticsView from './PartialExitAnalyticsView.vue'
import api from '@/services/api'
import { pick, selectHandle, optionsOf, selectedValue } from '@/test/baseSelect'
import { pickDate } from '@/test/datePicker'

const { diary } = vi.hoisted(() => ({
  diary: {
    entries: [], pagination: {}, updateFilters: vi.fn(), resetFilters: vi.fn(),
    fetchEntries: vi.fn(), fetchTags: vi.fn(async () => ['pullback', 'trend'])
  }
}))

vi.mock('@/stores/diary', () => ({ useDiaryStore: () => diary }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { tier: 'pro' } }) }))
vi.mock('@/stores/uiPreferences', () => ({ useUiPreferencesStore: () => ({ notifyChanged: vi.fn() }) }))
vi.mock('@/composables/useProAccess', () => ({ useProAccess: () => ({ isProUser: true, showProLock: false }) }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({ selectedAccount: { value: 'A' }, selectedAccountLabel: { value: 'Main' } })
}))
vi.mock('vue-router', () => ({ useRouter: () => ({}), useRoute: () => ({ query: {} }) }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(async () => ({ data: { partials: [] } })) } }))

let wrapper
async function render(view) {
  wrapper = shallowMount(view, {
    global: {
      plugins: [createPinia()],
      stubs: {
        StickyFilterBar: false, FilterButton: false, BaseModal: false, teleport: true, RouterLink: true,
        TradeFilters: {
          name: 'TradeFilters', emits: ['filter', 'reset'],
          template: '<div><slot /></div>'
        }
      }
    }
  })
  await flushPromises()
}

const open = () => wrapper.get('button[aria-haspopup="dialog"]').trigger('click')
const close = () => wrapper.get('button[aria-label="Close"]').trigger('click')
const bar = () => wrapper.get('[data-testid="sticky-filter-bar"]')

describe('page filters', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })
  afterEach(() => {
    wrapper?.unmount()
    localStorage.clear()
  })

  it('keeps journal searches, tags and dates together, and ignores the trading account', async () => {
    await render(DiaryView)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(bar().text()).toContain('All entries')
    expect(bar().text()).not.toContain('Main')
    await open()
    await wrapper.get('#diary-filter-search').setValue('#pu')
    await wrapper.get('.dropdown-menu button').trigger('click')
    await pick(wrapper, '[aria-label="Entry type"]', 'playbook')
    await pickDate(wrapper, null, '2026-03-01')
    expect(diary.fetchEntries).toHaveBeenCalledTimes(1)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(diary.fetchEntries).toHaveBeenCalledTimes(2)
    expect(diary.updateFilters).toHaveBeenLastCalledWith(expect.objectContaining({
      entryType: 'playbook', search: '#pullback', startDate: '2026-03-01'
    }))
    expect(bar().text()).toContain('#pullback')
    expect(bar().text()).toContain('Mar 1, 2026')
    expect(bar().text()).toContain('Playbook')
    expect(localStorage.getItem('diarySearchQuery')).toBe('#pullback')
    await open()
    await wrapper.get('#diary-filter-search').setValue('discard')
    await close()
    await open()
    expect(wrapper.get('#diary-filter-search').element.value).toBe('#pullback')
    await wrapper.get('form .btn-secondary').trigger('click')
    expect(diary.resetFilters).toHaveBeenCalledOnce()
    expect(localStorage.getItem('diarySearchQuery')).toBeNull()
    expect(bar().text()).toContain('All entries')
  })

  it('applies partial thresholds along with trade filters and resets both sets', async () => {
    await render(PartialExitAnalyticsView)
    expect(wrapper.get('[role="dialog"]').isVisible()).toBe(false)
    await open()
    await pick(wrapper, '[aria-label="Min Partials"]', 2)
    await pick(wrapper, '[aria-label="Max Partials"]', 5)
    await pick(wrapper, '[aria-label="Min Eligible Trades"]', 10)
    expect(api.get).toHaveBeenCalledOnce()
    const tradeFilters = wrapper.getComponent({ name: 'TradeFilters' })
    tradeFilters.vm.$emit('filter', { symbol: 'ABC' })
    await flushPromises()
    expect(api.get).toHaveBeenLastCalledWith('/trades/analytics/partial-exits', {
      params: { accounts: 'A', symbol: 'ABC', minPartials: 2, maxPartials: 5 }
    })
    expect(bar().text()).toContain('Partials: 2 to 5')
    expect(bar().text()).toContain('Min 10 trades per level')
    await open()
    await pick(wrapper, '[aria-label="Min Partials"]', 3)
    await close()
    await open()
    expect(selectedValue(wrapper, '[aria-label="Min Partials"]')).toBe(2)
    wrapper.getComponent({ name: 'TradeFilters' }).vm.$emit('reset')
    wrapper.getComponent({ name: 'TradeFilters' }).vm.$emit('filter', {})
    await flushPromises()
    expect(api.get).toHaveBeenLastCalledWith('/trades/analytics/partial-exits', { params: { accounts: 'A' } })
    expect(bar().text()).not.toContain('Partials:')
    expect(bar().text()).not.toContain('trades per level')
  })
})
