import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

// Mount the real dashboard and vuedraggable item slots: replacing the draggable
// with an empty stub misses render errors that it displays as red stack traces.
// Heavy child cards remain stubbed; these tests cover view loading and filters.

const { apiMock, defaultGetImplementation, stub } = vi.hoisted(() => {
  // __esModule marks the mock as an ES module namespace so Vue's
  // defineAsyncComponent unwraps `.default` (several of these components are now
  // lazy-loaded). Without it, Vitest's mock-namespace proxy throws when Vue
  // probes __esModule/__isTeleport on the resolved module.
  const stub = (name) => ({
    __esModule: true,
    default: { name, template: `<div data-stub="${name}"></div>` }
  })

  const defaultGetImplementation = (url) => {
    if (typeof url === 'string') {
      if (url.startsWith('/settings')) {
        return Promise.resolve({ data: { settings: { statisticsCalculation: 'average' } } })
      }
      if (url.startsWith('/trades/analytics')) {
        return Promise.resolve({
          data: {
            summary: {},
            performanceBySymbol: [],
            dailyPnL: [],
            dailyWinRate: [],
            topTrades: { best: [], worst: [] }
          }
        })
      }
      if (url.startsWith('/trades?')) {
        return Promise.resolve({ data: { trades: [] } })
      }
      if (url === '/trades/open-positions-quotes') {
        return Promise.resolve({ data: { positions: [] } })
      }
    }
    return Promise.resolve({ data: {} })
  }

  return {
    stub,
    defaultGetImplementation,
    apiMock: {
      get: vi.fn(defaultGetImplementation),
      post: vi.fn(() => Promise.resolve({ data: {} })),
      put: vi.fn(() => Promise.resolve({ data: {} })),
      delete: vi.fn(() => Promise.resolve({ data: {} }))
    }
  }
})

vi.mock('@/services/api', () => ({ default: apiMock }))

// Partial mock: the auth store pulls in the real app router module, which
// needs createRouter/createWebHistory; only the composables are stubbed.
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useRoute: () => ({ path: '/dashboard', query: {}, params: {} })
  }
})

vi.mock('@/lib/chartSetup', () => {
  class ChartStub {
    constructor() {}
    update() {}
    resize() {}
    destroy() {}
  }
  return { Chart: ChartStub, default: ChartStub }
})

vi.mock('@/composables/useGlobalAccountFilter', async () => {
  const { ref, computed } = await import('vue')
  const selectedAccount = ref(null)
  return {
    STORAGE_KEY: 'tradetally_global_account',
    UNSORTED_ACCOUNT: '__unsorted__',
    useGlobalAccountFilter: () => ({
      selectedAccount,
      selectedAccountLabel: computed(() => 'All Accounts'),
      accounts: ref([]),
      loading: ref(false),
      initialize: vi.fn(),
      refresh: vi.fn(),
      setAccount: vi.fn()
    })
  }
})

// Heavy child components — visual only, irrelevant to the filter wiring.
vi.mock('@/components/dashboard/TradeNewsSection.vue', () => stub('TradeNewsSection'))
vi.mock('@/components/dashboard/UpcomingEarningsSection.vue', () => stub('UpcomingEarningsSection'))
vi.mock('@/components/diary/TodaysJournalEntry.vue', () => stub('TodaysJournalEntry'))
vi.mock('@/components/dashboard/AiInsightCard.vue', () => stub('AiInsightCard'))
vi.mock('@/components/dashboard/CalendarHeatmap.vue', () => stub('CalendarHeatmap'))
vi.mock('@/components/dashboard/StreakMomentumCard.vue', () => stub('StreakMomentumCard'))
vi.mock('@/components/dashboard/BehavioralAlertsCard.vue', () => stub('BehavioralAlertsCard'))
vi.mock('@/components/dashboard/RecentTradesTimeline.vue', () => stub('RecentTradesTimeline'))
vi.mock('@/components/dashboard/WinLossPulse.vue', () => stub('WinLossPulse'))
vi.mock('@/components/MdiIcon.vue', () => stub('MdiIcon'))
vi.mock('@/components/yearWrapped/YearWrappedBanner.vue', () => stub('YearWrappedBanner'))
vi.mock('@/components/yearWrapped/YearWrappedModal.vue', () => stub('YearWrappedModal'))
vi.mock('@/components/onboarding/OnboardingCard.vue', () => ({
  __esModule: true,
  default: { name: 'OnboardingCard', template: '<div data-stub="OnboardingCard"><slot /></div>' }
}))
vi.mock('@/components/common/StockLogo.vue', () => stub('StockLogo'))

// TradeFilters is stubbed but keeps its `filter` emit contract so the test
// can drive the exact event the real component fires from the modal.
vi.mock('@/components/trades/TradeFilters.vue', () => ({
  // TradeFilters is lazy-loaded via defineAsyncComponent in DashboardView;
  // __esModule lets Vue unwrap `.default` from the mocked module namespace.
  __esModule: true,
  default: {
    name: 'TradeFilters',
    props: {
      autoApplyOnMount: { type: Boolean, default: true },
      hideTimePeriod: { type: Boolean, default: false }
    },
    emits: ['filter'],
    template: '<div data-stub="TradeFilters"></div>'
  }
}))

import DashboardView from '@/views/DashboardView.vue'
import { writeDashboardStatusSnapshot } from '@/utils/dashboardPrompts'
import { useTradesStore } from '@/stores/trades'
import { useAuthStore } from '@/stores/auth'

const FILTER_BUTTON_SELECTOR = 'button[aria-label="More filters"]'

describe('DashboardView loading and advanced filter wiring', () => {
  let wrapper
  let pinia

  beforeEach(() => {
    // One pinia shared by the mounted view and the test's useXStore() calls.
    pinia = createPinia()
    setActivePinia(pinia)
    apiMock.get.mockImplementation(defaultGetImplementation)
    sessionStorage.clear()
  })

  afterEach(() => {
    // Unmount so the view's auto-update intervals are cleared.
    if (wrapper) {
      wrapper.unmount()
      wrapper = null
    }
  })

  async function mountDashboard() {
    const mounted = mount(DashboardView, {
      global: {
        plugins: [pinia],
        stubs: {
          teleport: true,
          RouterLink: { template: '<a><slot /></a>' }
        }
      }
    })
    await flushPromises()
    expect(mounted.findAll('pre').map(node => node.text())).toEqual([])
    return mounted
  }

  it('shows both feeds in the Pro sidebar without positions and lets users hide and restore it', async () => {
    useAuthStore().user = { id: 1, tier: 'pro' }
    wrapper = await mountDashboard()
    await flushPromises()
    for (const name of ['TradeNewsSection', 'UpcomingEarningsSection']) {
      expect(wrapper.findAll(`aside [data-stub="${name}"]`)).toHaveLength(1)
    }
    await wrapper.get('[aria-label="Customize dashboard"]').trigger('click')
    await wrapper.get('[title="Hide news rail"]').trigger('click')
    expect(wrapper.vm.dashboardLayout.find(section => section.id === 'news-rail').visible).toBe(false)
    await wrapper.get('[aria-label="Exit customize mode"]').trigger('click')
    expect(wrapper.find('aside').exists()).toBe(false)
    await wrapper.get('[aria-label="Customize dashboard"]').trigger('click')
    await wrapper.get('[title="Show news rail"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('aside [data-stub="TradeNewsSection"]').exists()).toBe(true)
  })

  it('keeps the sidebar hidden for free accounts even during customization', async () => {
    useAuthStore().user = { id: 1, tier: 'free', billingEnabled: true }
    wrapper = await mountDashboard()
    await wrapper.get('[aria-label="Customize dashboard"]').trigger('click')
    expect(wrapper.find('aside').exists()).toBe(false)
  })

  it('shows the active trial for a new account only after guided onboarding ends', async () => {
    const auth = useAuthStore()
    auth.user = { id: 'trial', onboarding_completed: false, onboarding_step: 1 }
    apiMock.get.mockImplementation(url => {
      if (url === '/users/onboarding-status') return Promise.resolve({ data: { is_new: true, has_activated: false } })
      if (url === '/billing/status') return Promise.resolve({ data: { data: { billing_available: true } } })
      if (url === '/billing/subscription') {
        return Promise.resolve({ data: { data: { trial: { active: true, days_remaining: 14 } } } })
      }
      return defaultGetImplementation(url)
    })

    wrapper = await mountDashboard()
    expect(wrapper.text()).not.toContain('Pro Trial')
    await auth.skipOnboarding()
    await flushPromises()
    expect(wrapper.text()).toContain('Pro Trial')
    expect(wrapper.text()).toContain('14 days left')
    const banner = wrapper.findAll('.card').find(card => card.text().includes('Pro Trial'))
    await banner.get('button[aria-label="Dismiss"]').trigger('click')
    expect(wrapper.text()).not.toContain('Pro Trial')
  })

  it('offers all three activation paths during step one and waits for sample opt-in', async () => {
    useAuthStore().user = { id: 'new', onboarding_completed: false, onboarding_step: 0 }
    apiMock.get.mockImplementation(url => url === '/users/onboarding-status'
      ? Promise.resolve({ data: { is_new: true, has_activated: false, has_imported: false } })
      : defaultGetImplementation(url))
    apiMock.post.mockClear()
    wrapper = await mountDashboard()
    expect(wrapper.text()).toContain('Step 1 of 5')
    expect(wrapper.text()).toContain('Import your first trades')
    expect(wrapper.text()).toContain('Connect a broker')
    expect(wrapper.text()).toContain('Explore with sample trades')
    expect(wrapper.text()).not.toContain('Set your review focus')
    expect(apiMock.post).not.toHaveBeenCalledWith('/trades/sample-data')
    await wrapper.get('[data-testid="load-sample-trades-btn"]').trigger('click')
    await flushPromises()
    expect(apiMock.post).toHaveBeenCalledWith('/trades/sample-data')
    expect(wrapper.text()).toContain('Next: Trading Journal')
    expect(wrapper.text()).not.toContain('Step 1 of 5')
  })

  it('waits for the sample check before starting the real-trade guide', async () => {
    let finishCheck
    const sampleCheck = new Promise(resolve => { finishCheck = resolve })
    apiMock.get.mockImplementation(url => {
      if (url === '/users/onboarding-status') return Promise.resolve({ data: { has_imported: true } })
      if (url === '/trades/sample-data/check') return sampleCheck
      return defaultGetImplementation(url)
    })
    wrapper = await mountDashboard()
    expect(wrapper.find('[data-testid="first-analytics-guide"]').exists()).toBe(false)
    finishCheck({ data: { has_sample_data: true } })
    await flushPromises()
    expect(wrapper.find('[data-testid="first-analytics-guide"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="sample-data-banner"]').exists()).toBe(true)
  })

  it('explains what the first closed trades mean before continuing the tour', async () => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/users/onboarding-status') return Promise.resolve({ data: { has_imported: true } })
      if (url === '/trades/sample-data/check') return Promise.resolve({ data: { has_sample_data: false } })
      if (url === '/trades/analytics?excludeSample=true') {
        return defaultGetImplementation(url).then(({ data }) => ({ data: {
          ...data,
          summary: { totalTrades: 4, totalNetPnL: -52, winningTrades: 3, losingTrades: 0, winRate: 75, worstTrade: -100, profitFactor: 0.48 }
        } }))
      }
      return defaultGetImplementation(url)
    })

    wrapper = await mountDashboard()

    const guide = wrapper.get('[data-testid="first-analytics-guide"]')
    const click = async (label) => guide.findAll('button').find(button => button.text() === label).trigger('click')
    const highlighted = () => wrapper.get('[data-metric-spotlight]').attributes('data-onboarding-metric')
    expect(guide.text()).toContain('4 closed trades')
    expect(guide.text()).toContain('$52.00')
    expect(guide.text()).toContain('75.0% win rate')
    expect(guide.text()).toContain('How much trading experience')
    expect(wrapper.find('[data-metric-spotlight]').exists()).toBe(false)

    await click('Beginner')
    expect(highlighted()).toBe('net-result')
    expect(wrapper.get('[data-metric-spotlight]').text()).toContain('$52.00')
    expect(guide.text()).toContain('trading costs')
    await click('Next metric')
    expect(highlighted()).toBe('win-rate')
    expect(wrapper.get('[data-metric-spotlight]').text()).toMatch(/75(?:\.0)?%/)
    for (const metric of ['profit-factor', 'streak', 'score']) {
      await click('Next metric')
      expect(highlighted()).toBe(metric)
    }

    await click('Change level')
    await click('Intermediate')
    expect(highlighted()).toBe('profit-factor')
    expect(guide.text()).toContain('Above 1')
    await click('Next metric')
    expect(highlighted()).toBe('score')

    await click('Change level')
    await click('Advanced')
    expect(highlighted()).toBe('net-result')
    expect(guide.find('[data-testid="metric-explanation"]').exists()).toBe(false)
    await click('Next metric')
    expect(highlighted()).toBe('win-rate')
    expect(guide.find('[data-testid="metric-explanation"]').exists()).toBe(false)
  })

  it('does not use mixed dashboard data when no real trades have closed', async () => {
    apiMock.get.mockImplementation((url) => {
      if (url === '/users/onboarding-status') return Promise.resolve({ data: { has_imported: true } })
      if (url === '/trades/sample-data/check') return Promise.resolve({ data: { has_sample_data: false } })
      if (url.startsWith('/trades/analytics')) {
        const summary = url === '/trades/analytics?excludeSample=true'
          ? { totalTrades: 0 }
          : { totalTrades: 10, totalNetPnL: 999, winRate: 75, worstTrade: -50, profitFactor: 2 }
        return defaultGetImplementation(url).then(({ data }) => ({ data: { ...data, summary } }))
      }
      return defaultGetImplementation(url)
    })

    wrapper = await mountDashboard()

    const guide = wrapper.get('[data-testid="first-analytics-guide"]')
    await guide.findAll('button').find(button => button.text() === 'Beginner').trigger('click')
    expect(guide.text()).toContain('No closed trades yet')
    expect(wrapper.get('[data-metric-spotlight]').text()).not.toContain('999')
  })

  function getBadge(w) {
    // The button also contains a visible "Filters" label span; the count
    // badge is the rounded pill.
    return w.get(FILTER_BUTTON_SELECTOR).find('span.rounded-full')
  }

  async function openFiltersModal(w) {
    await w.get(FILTER_BUTTON_SELECTOR).trigger('click')
    expect(w.find('[role="dialog"]').exists()).toBe(true)
    // TradeFilters is a defineAsyncComponent; flush the loader microtask so it
    // resolves and mounts before the test queries it via findComponent.
    await flushPromises()
  }

  it('hydrates persisted filters on mount without counting symbolExact:false toward the badge', async () => {
    localStorage.setItem('tradeFilters', JSON.stringify({ tags: ['swing'], symbolExact: false }))

    wrapper = await mountDashboard()

    // Badge shows 1 — only the tags filter counts; the persisted
    // symbolExact:false toggle must not produce a phantom second filter.
    const badge = getBadge(wrapper)
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('1')

    // Hydration writes through to the shared trades store.
    const tradesStore = useTradesStore()
    expect(tradesStore.filters.tags).toEqual(['swing'])
    expect(tradesStore.filters.symbolExact).toBe(false)
  })

  it('shows no badge when only inactive values (symbolExact:false) are persisted', async () => {
    localStorage.setItem('tradeFilters', JSON.stringify({ symbolExact: false }))

    wrapper = await mountDashboard()

    expect(getBadge(wrapper).exists()).toBe(false)
  })

  it('hides the duplicate Time Period date control in the dashboard modal', async () => {
    // The dashboard header owns the date range (quick-range selector) and
    // ignores date filters from this panel, so the panel's own date picker is
    // hidden to avoid the confusing non-functional duplicate (issue #350).
    wrapper = await mountDashboard()
    await openFiltersModal(wrapper)

    const tradeFilters = wrapper.findComponent({ name: 'TradeFilters' })
    expect(tradeFilters.exists()).toBe(true)
    expect(tradeFilters.props('hideTimePeriod')).toBe(true)
  })

  it('an empty filter emit (Reset) clears the store, closes the modal, and clears the badge', async () => {
    localStorage.setItem('tradeFilters', JSON.stringify({ tags: ['swing'], symbolExact: false }))

    wrapper = await mountDashboard()

    // Sanity: the hydrated tags filter shows on the badge.
    expect(getBadge(wrapper).text()).toBe('1')

    await openFiltersModal(wrapper)

    // Reset inside TradeFilters emits an empty spec; the dashboard treats that
    // as "no advanced filters" (this is the path that replaced "Clear all").
    const tradeFilters = wrapper.findComponent({ name: 'TradeFilters' })
    expect(tradeFilters.exists()).toBe(true)
    tradeFilters.vm.$emit('filter', {})
    await flushPromises()

    // Store filters are reset.
    const tradesStore = useTradesStore()
    expect(tradesStore.filters.tags).toEqual([])

    // Modal closed, badge gone.
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(getBadge(wrapper).exists()).toBe(false)
  })

  it('applying filters from the modal writes normalized arrays to the trades store and counts the badge', async () => {
    wrapper = await mountDashboard()

    expect(getBadge(wrapper).exists()).toBe(false)

    await openFiltersModal(wrapper)

    // The real TradeFilters panel can emit comma-separated strings; the view
    // must normalize them before pushing into the shared store.
    const tradeFilters = wrapper.findComponent({ name: 'TradeFilters' })
    expect(tradeFilters.exists()).toBe(true)
    tradeFilters.vm.$emit('filter', { tags: 'a,b', symbolExact: false })
    await flushPromises()

    const tradesStore = useTradesStore()
    expect(Array.isArray(tradesStore.filters.tags)).toBe(true)
    expect(tradesStore.filters.tags).toEqual(['a', 'b'])

    // Modal closes on apply.
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)

    // Badge counts the tags filter once; symbolExact:false stays excluded.
    const badge = getBadge(wrapper)
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('1')

    // Applying refetches dashboard data with the advanced filters appended.
    const analyticsCalls = apiMock.get.mock.calls
      .map(([url]) => url)
      .filter((url) => typeof url === 'string' && url.startsWith('/trades/analytics'))
    expect(analyticsCalls.at(-1)).toContain('tags=a%2Cb')
  })

  it('keeps the initial loader visible until uncached dashboard data settles', async () => {
    let resolveAnalytics
    let resolveOpenPositions
    apiMock.get.mockClear()

    apiMock.get.mockImplementation((url) => {
      if (typeof url === 'string' && url.startsWith('/trades/analytics')) {
        return new Promise((resolve) => { resolveAnalytics = resolve })
      }
      if (url === '/trades/open-positions-quotes') {
        return new Promise((resolve) => { resolveOpenPositions = resolve })
      }
      return defaultGetImplementation(url)
    })

    wrapper = mount(DashboardView, {
      global: {
        plugins: [pinia],
        stubs: {
          teleport: true,
          RouterLink: { template: '<a><slot /></a>' }
        }
      }
    })

    await flushPromises()

    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
    expect(wrapper.findComponent({ name: 'draggable' }).exists()).toBe(false)

    resolveAnalytics({
      data: {
        summary: {},
        performanceBySymbol: [],
        dailyPnL: [],
        dailyWinRate: [],
        topTrades: { best: [], worst: [] }
      }
    })
    resolveOpenPositions({ data: { positions: [] } })
    await flushPromises()

    expect(apiMock.get.mock.calls.filter(([url]) => url === '/trades/open-positions-quotes')).toHaveLength(1)

    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
    expect(wrapper.findComponent({ name: 'draggable' }).exists()).toBe(true)
    expect(wrapper.findAll('pre')).toHaveLength(0)
  })

  it('renders positions while live quotes are pending and applies prices when they arrive', async () => {
    const position = {
      symbol: 'PLTR', side: 'long', instrumentType: 'stock',
      totalQuantity: 1, totalCost: 100, currentPrice: null, unrealizedPnL: null,
      trades: [{ id: 'trade-1', quantity: 1, entry_price: 100 }]
    }
    let resolveQuotes
    apiMock.get.mockImplementation((url, config) => {
      if (url !== '/trades/open-positions-quotes') return defaultGetImplementation(url)
      if (config.params.skipQuotes) return Promise.resolve({ data: { positions: [position] } })
      return new Promise(resolve => { resolveQuotes = resolve })
    })

    wrapper = await mountDashboard()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
    expect(wrapper.text()).toContain('PLTR')
    expect(wrapper.vm.quotesLoading).toBe(true)

    resolveQuotes({ data: { positions: [{ ...position, currentPrice: 105, unrealizedPnL: 5 }] } })
    await flushPromises()
    expect(wrapper.vm.openTrades[0].currentPrice).toBe(105)
    expect(wrapper.vm.quotesLoading).toBe(false)
  })

  it('waits for the full positions response if the fast request fails validation', async () => {
    let resolveQuotes
    apiMock.get.mockImplementation((url, config) => {
      if (url !== '/trades/open-positions-quotes') return defaultGetImplementation(url)
      if (config.params.skipQuotes) return Promise.resolve({ data: { positions: null } })
      return new Promise(resolve => { resolveQuotes = resolve })
    })

    wrapper = await mountDashboard()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
    resolveQuotes({ data: { positions: [] } })
    await flushPromises()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
  })

  it.each([null, { summary: {} }, { summary: {}, topTrades: { best: null } }])('ignores incomplete cached analytics while fresh data loads: %j', async cached_data => {
    wrapper = await mountDashboard()
    const cache_key = wrapper.vm.getAnalyticsCacheKey()
    expect(cache_key).toBeTruthy()
    wrapper.unmount()
    wrapper = null
    sessionStorage.setItem(cache_key, JSON.stringify(cached_data))

    let resolve_analytics
    apiMock.get.mockImplementation(url => {
      if (url.startsWith('/trades/analytics')) {
        return new Promise(resolve => { resolve_analytics = resolve })
      }
      return defaultGetImplementation(url)
    })
    wrapper = await mountDashboard()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
    resolve_analytics(await defaultGetImplementation('/trades/analytics'))
    await flushPromises()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
    expect(wrapper.findAll('pre')).toHaveLength(0)
  })

  it('does not render stale cached positions without their trade list', async () => {
    wrapper = await mountDashboard()
    const cache_key = wrapper.vm.getOpenPositionsCacheKey()
    wrapper.unmount()
    wrapper = null
    sessionStorage.setItem(cache_key, JSON.stringify([{ symbol: 'PLTR', instrumentType: 'option', totalQuantity: 1 }]))
    let resolve_positions
    apiMock.get.mockImplementation(url => {
      if (url === '/trades/open-positions-quotes') {
        return new Promise(resolve => { resolve_positions = resolve })
      }
      return defaultGetImplementation(url)
    })
    wrapper = await mountDashboard()
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
    resolve_positions({ data: { positions: [] } })
    await flushPromises()
    expect(wrapper.findAll('pre')).toHaveLength(0)
    expect(wrapper.findComponent({ name: 'draggable' }).exists()).toBe(true)
  })

  it('keeps valid cached content mounted through delayed and malformed refreshes', async () => {
    const positions = [{
      symbol: 'PLTR', side: 'short', instrumentType: 'option',
      totalQuantity: 1, totalCost: 350, currentValue: null,
      unrealizedPnL: null, requires_manual_price: true,
      trades: [{ id: 'trade-1', quantity: 1, entry_price: 3.5 }]
    }]
    apiMock.get.mockImplementation(url => url === '/trades/open-positions-quotes'
      ? Promise.resolve({ data: { positions } }) : defaultGetImplementation(url))
    wrapper = await mountDashboard()
    wrapper.unmount()
    wrapper = null

    let resolve_analytics
    let resolve_positions
    apiMock.get.mockImplementation(url => {
      if (url.startsWith('/trades/analytics')) return new Promise(resolve => { resolve_analytics = resolve })
      if (url === '/trades/open-positions-quotes') return new Promise(resolve => { resolve_positions = resolve })
      return defaultGetImplementation(url)
    })
    wrapper = await mountDashboard()
    const dashboard_element = wrapper.findComponent({ name: 'draggable' }).element
    expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
    expect(wrapper.text()).toContain('PLTR')

    resolve_analytics({ data: null })
    resolve_positions({ data: { positions: [{ symbol: 'PLTR' }] } })
    await flushPromises()
    resolve_positions({ data: { positions: null } })
    await flushPromises()
    expect(wrapper.findAll('pre')).toHaveLength(0)
    expect(wrapper.findComponent({ name: 'draggable' }).element).toBe(dashboard_element)
    expect(wrapper.text()).toContain('PLTR')
  })

  describe('one banner at a time', () => {
    const practice = { data: { profile: null, sessions: [{ day: '2026-12-12', net: 40, trades: 2, wins: 1, stops: 2, kept: null }] } }

    function bannerMocks({ trial = true } = {}) {
      apiMock.get.mockImplementation(url => {
        if (url === '/users/onboarding-status') return Promise.resolve({ data: { is_new: true, has_imported: true, has_activated: true } })
        if (url === '/trades/sample-data/check') return Promise.resolve({ data: { has_sample_data: false } })
        if (url === '/billing/status') return Promise.resolve({ data: { data: { billing_available: true } } })
        if (url === '/billing/subscription') return Promise.resolve({ data: { data: { trial: { active: trial, days_remaining: 9 } } } })
        if (url === '/year-wrapped/banner-status') return Promise.resolve({ data: { success: true, data: { show: true, year: 2026 } } })
        if (url === '/playbooks/practice') return Promise.resolve(practice)
        return defaultGetImplementation(url)
      })
    }

    it('shows trial, then review setup, then Wrapped, never stacked', async () => {
      useAuthStore().user = { id: 'prio', onboarding_completed: true, onboarding_step: 6 }
      bannerMocks()
      wrapper = await mountDashboard()

      expect(wrapper.text()).toContain('Pro Trial')
      expect(wrapper.text()).not.toContain('Set your review focus')
      expect(wrapper.find('[data-stub="YearWrappedBanner"]').exists()).toBe(false)

      const trial = wrapper.findAll('.card').find(card => card.text().includes('Pro Trial'))
      await trial.get('button[aria-label="Dismiss"]').trigger('click')
      expect(wrapper.text()).toContain('Set your review focus')
      expect(wrapper.find('[data-stub="YearWrappedBanner"]').exists()).toBe(false)

      await wrapper.findAll('button').find(button => button.text() === 'Maybe later').trigger('click')
      expect(wrapper.text()).not.toContain('Set your review focus')
      expect(wrapper.find('[data-stub="YearWrappedBanner"]').exists()).toBe(true)
    })

    it('lays out remembered banners on first paint while status revalidates', async () => {
      const auth = useAuthStore()
      auth.user = { id: 'seeded', onboarding_completed: true, onboarding_step: 6 }
      bannerMocks()
      wrapper = await mountDashboard()
      expect(wrapper.text()).toContain('Pro Trial')
      wrapper.unmount()
      wrapper = null

      // Next visit: the status requests hang, yet the banner is already there
      // and the dashboard is not held behind the loader for them.
      setActivePinia(pinia = createPinia())
      useAuthStore().user = { id: 'seeded', onboarding_completed: true, onboarding_step: 6 }
      const pending = new Promise(() => {})
      apiMock.get.mockImplementation(url => {
        if (url.startsWith('/billing') || url.startsWith('/users/onboarding-status') || url.startsWith('/year-wrapped')) return pending
        return defaultGetImplementation(url)
      })
      wrapper = await mountDashboard()
      expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
      expect(wrapper.text()).toContain('Pro Trial')
    })

    it('does not paint a remembered onboarding state that the next import can change', async () => {
      useAuthStore().user = { id: 'stale', onboarding_completed: true, onboarding_step: 6 }
      writeDashboardStatusSnapshot('stale', {
        onboarding: { is_new: true, has_imported: false, has_activated: false },
        sampleData: true,
        billing: { billingAvailable: false, subscription: null }
      })
      let resolveOnboarding
      apiMock.get.mockImplementation(url => {
        if (url === '/users/onboarding-status') return new Promise(resolve => { resolveOnboarding = resolve })
        if (url === '/trades/sample-data/check') return Promise.resolve({ data: { has_sample_data: false } })
        return defaultGetImplementation(url)
      })
      wrapper = await mountDashboard()
      expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('Get started with TradeTally')
      resolveOnboarding({ data: { is_new: true, has_imported: true, has_activated: true } })
      await flushPromises()
      expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('Get started with TradeTally')
      expect(wrapper.find('[data-testid="sample-data-banner"]').exists()).toBe(false)
    })

    it('holds the loader for banner status on a first visit instead of inserting it later', async () => {
      useAuthStore().user = { id: 'fresh', onboarding_completed: true, onboarding_step: 6 }
      let resolveBilling
      apiMock.get.mockImplementation(url => {
        if (url === '/billing/status') return new Promise(resolve => { resolveBilling = resolve })
        if (url === '/billing/subscription') return Promise.resolve({ data: { data: { trial: { active: true, days_remaining: 3 } } } })
        return defaultGetImplementation(url)
      })
      wrapper = await mountDashboard()
      expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(true)
      resolveBilling({ data: { data: { billing_available: true } } })
      await flushPromises()
      expect(wrapper.find('.spinner.spinner-lg').exists()).toBe(false)
      expect(wrapper.text()).toContain('3 days left')
    })
  })

  describe('open positions', () => {
    const position = (symbol, totalCost, currentPrice) => ({
      symbol, position_key: symbol, side: 'long', instrumentType: 'stock', currency: 'USD',
      totalQuantity: 10, totalCost, avgPrice: totalCost / 10, currentPrice,
      currentValue: currentPrice === null ? null : currentPrice * 10,
      unrealizedPnL: currentPrice === null ? null : currentPrice * 10 - totalCost,
      trades: [{ id: symbol + '-1', quantity: 10, entry_price: totalCost / 10 }]
    })

    function symbolOrder(w) {
      const text = w.text()
      return ['NVDA', 'VOO'].sort((a, b) => text.indexOf(a) - text.indexOf(b))
    }

    it('keeps rows in place when quotes arrive and requests each range set once', async () => {
      // A reload restores the last list (ordered by P&L) before refreshing it.
      wrapper = await mountDashboard()
      const cacheKey = wrapper.vm.getOpenPositionsCacheKey()
      wrapper.unmount()
      wrapper = null
      sessionStorage.setItem(cacheKey, JSON.stringify([position('NVDA', 1500, 180), position('VOO', 5000, 520)]))
      localStorage.setItem('openPositionsView', 'range')
      apiMock.get.mockClear()
      let resolveQuotes
      let resolveRanges
      apiMock.get.mockImplementation((url, config) => {
        if (url === '/trades/open-positions-quotes') {
          if (config?.params?.skipQuotes) {
            // Unquoted refresh in yet another order than the cached list.
            return Promise.resolve({ data: { positions: [position('VOO', 5000, null), position('NVDA', 1500, null)] } })
          }
          return new Promise(resolve => { resolveQuotes = resolve })
        }
        if (url === '/trades/open-positions-ranges') return new Promise(resolve => { resolveRanges = resolve })
        return defaultGetImplementation(url)
      })

      wrapper = await mountDashboard()
      expect(symbolOrder(wrapper)).toEqual(['VOO', 'NVDA'])
      expect(wrapper.findAll('[data-testid="position-range-loading"]').length).toBeGreaterThan(0)
      expect(wrapper.text()).not.toContain('No 52-week data')

      // The quoted response comes back in a different order (by P&L).
      resolveQuotes({ data: { positions: [position('NVDA', 1500, 180), position('VOO', 5000, 520)] } })
      await flushPromises()
      expect(symbolOrder(wrapper)).toEqual(['VOO', 'NVDA'])

      const rangeCalls = apiMock.get.mock.calls.filter(([url]) => url === '/trades/open-positions-ranges')
      expect(rangeCalls).toHaveLength(1)
      expect(rangeCalls[0][1]).toEqual({ params: { symbols: 'NVDA,VOO' } })

      resolveRanges({ data: { ranges: { VOO: { week_52_high: 600, week_52_low: 400 } } } })
      await flushPromises()
      expect(wrapper.find('[data-testid="position-range-loading"]').exists()).toBe(false)
      // NVDA had no data in the response: now it says so.
      expect(wrapper.text()).toContain('No 52-week data')
    })

    it('leaves the cost of unpriced positions out of the total return', async () => {
      const positions = [position('NVDA', 1000, 110), position('VOO', 9000, null)]
      apiMock.get.mockImplementation(url => (
        url === '/trades/open-positions-quotes'
          ? Promise.resolve({ data: { positions } })
          : defaultGetImplementation(url)
      ))
      wrapper = await mountDashboard()
      expect(wrapper.vm.totalUnrealizedPnLAccount).toBe(100)
      expect(wrapper.vm.totalUnrealizedPnLPercent).toBeCloseTo(10, 6)
    })
  })

  describe('Pro gating', () => {
    function getUrls(prefix) {
      return apiMock.get.mock.calls
        .map(([url]) => url)
        .filter((url) => typeof url === 'string' && url.startsWith(prefix))
    }

    it('free users: no AI insight call, upgrade card shown, advanced filter params dropped', async () => {
      useAuthStore().user = { id: 1, tier: 'free', billingEnabled: true, role: 'user' }
      wrapper = await mountDashboard()

      expect(getUrls('/analytics/recommendations')).toHaveLength(0)
      expect(wrapper.find('[data-testid="ai-insight-locked"]').exists()).toBe(true)
      expect(wrapper.find('[data-stub="AiInsightCard"]').exists()).toBe(false)

      await openFiltersModal(wrapper)
      const tradeFilters = wrapper.findComponent({ name: 'TradeFilters' })
      tradeFilters.vm.$emit('filter', { tags: 'a', sectors: 'Technology', minPrice: 5 })
      await flushPromises()

      const last = getUrls('/trades/analytics').at(-1)
      expect(last).toContain('tags=a')
      expect(last).not.toContain('sectors=')
      expect(last).not.toContain('minPrice=')
      expect(getUrls('/analytics/recommendations')).toHaveLength(0)
    })

    it('keeps facts visible until enrichment is ready and cancels refreshes on unmount', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        useAuthStore().user = { id: 1, tier: 'pro', billingEnabled: true }
        let refreshes = 0
        apiMock.get.mockImplementation(url => {
          if (!url.startsWith('/analytics/recommendations')) return defaultGetImplementation(url)
          const refresh = url.includes('refreshSummary=stamp')
          if (refresh) refreshes++
          return Promise.resolve({ data: {
            analysisDate: 'stamp', summary: { body: refresh ? 'updated' : 'facts' },
            enrichmentPending: !refresh
          } })
        })
        wrapper = await mountDashboard()
        expect(wrapper.vm.aiInsights[0].body).toBe('facts')
        expect(wrapper.vm.aiInsightLoading).toBe(false)
        await vi.advanceTimersByTimeAsync(5000)
        expect(refreshes).toBe(1)
        expect(wrapper.vm.aiInsights[0].body).toBe('updated')
        await wrapper.vm.fetchAiInsight()
        wrapper.unmount()
        wrapper = null
        await vi.advanceTimersByTimeAsync(10000)
        expect(refreshes).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('ignores a late result after the dashboard filter changes', async () => {
      useAuthStore().user = { id: 1, tier: 'pro', billingEnabled: true }
      wrapper = await mountDashboard()
      let resolveEarlier
      apiMock.get.mockImplementationOnce(() => new Promise(resolve => { resolveEarlier = resolve }))
      const earlier = wrapper.vm.fetchAiInsight()
      apiMock.get.mockResolvedValueOnce({ data: { summary: { body: 'current' } } })
      await wrapper.vm.fetchAiInsight()
      resolveEarlier({ data: { summary: { body: 'obsolete' } } })
      await earlier
      expect(wrapper.vm.aiInsights[0].body).toBe('current')
    })

    it('Pro users: AI insight fetched and advanced filter params sent', async () => {
      useAuthStore().user = { id: 1, tier: 'pro', billingEnabled: true, role: 'user' }
      wrapper = await mountDashboard()

      expect(getUrls('/analytics/recommendations').length).toBeGreaterThan(0)
      expect(wrapper.find('[data-testid="ai-insight-locked"]').exists()).toBe(false)

      await openFiltersModal(wrapper)
      const tradeFilters = wrapper.findComponent({ name: 'TradeFilters' })
      tradeFilters.vm.$emit('filter', { tags: 'a', sectors: 'Technology', minPrice: 5 })
      await flushPromises()

      const last = getUrls('/trades/analytics').at(-1)
      expect(last).toContain('sectors=Technology')
      expect(last).toContain('minPrice=5')
    })
  })
})
