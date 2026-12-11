import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { notifyChanged, fetchTrades, routeQuery } = vi.hoisted(() => ({
  notifyChanged: vi.fn(),
  fetchTrades: vi.fn().mockResolvedValue(undefined),
  routeQuery: {}
}))

const tradesStoreMock = {
  trades: [
    {
      id: 'trade-1',
      symbol: 'AAPL',
      side: 'long',
      quantity: 10,
      entry_price: 100,
      exit_price: 105,
      entry_time: '2026-09-01T14:30:00Z',
      exit_time: '2026-09-01T15:00:00Z',
      trade_date: '2026-09-01',
      pnl: 50,
      pnl_percent: 5,
      commission: 0,
      fees: 0,
      tags: [],
      executions: [],
      instrument_type: 'stock',
      comment_count: 0,
      notes: 'A long note about the trade that should be cut off in the table',
      attachment_urls: ['/api/trades/trade-1/images/first.webp', '/api/trades/trade-1/images/second.webp']
    }
  ],
  currentTrade: null,
  loading: false,
  initialLoading: false,
  analyticsLoading: false,
  error: null,
  analytics: null,
  totalPnL: 50,
  totalNetPnL: 50,
  totalGrossPnL: 50,
  totalCosts: 0,
  winRate: '100.00',
  winRateExcludingBreakeven: '100.00',
  totalTrades: 1,
  pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
  filters: { accounts: '', includeArchived: false, tags: [] },
  fetchTrades,
  fetchAnalytics: vi.fn().mockResolvedValue(undefined),
  setFilters: vi.fn(),
  setPage: vi.fn(),
  nextPage: vi.fn(),
  prevPage: vi.fn(),
  bulkDeleteTrades: vi.fn(),
  bulkUpdateMetadata: vi.fn(),
  refreshAfterBulkUpdate: vi.fn().mockResolvedValue(undefined)
}

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: routeQuery }),
  useRouter: () => ({ push: vi.fn(), resolve: vi.fn() })
}))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => tradesStoreMock }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({}) }))
vi.mock('@/stores/uiPreferences', () => ({ useUiPreferencesStore: () => ({ notifyChanged }) }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({ selectedAccount: { value: null } })
}))
vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ formatTime: (value) => value, userTimezone: 'UTC' })
}))
vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    formatCurrency: (value) => String(value ?? 0),
    formatSignedCurrency: (value) => String(value ?? 0),
    currencySymbol: '$'
  })
}))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showWarning: vi.fn() })
}))
vi.mock('@/services/api', () => ({
  default: { defaults: { baseURL: '/api' }, get: vi.fn().mockResolvedValue({ data: {} }), post: vi.fn().mockResolvedValue({ data: {} }) }
}))


const COLUMNS_KEY = 'tradeListColumns'
const baseTrade = { ...tradesStoreMock.trades[0], notes: null, attachment_urls: [], chart_urls: [] }

function reviewedTrade(id, playbookReview) {
  return { ...baseTrade, id, playbookReview }
}

describe('TradeListView playbook review column and filter link (#435)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    localStorage.clear()
    for (const key of Object.keys(routeQuery)) delete routeQuery[key]
    tradesStoreMock.trades = [
      reviewedTrade('t-checklist', {
        playbookName: 'TENET', adherenceScore: 100, grade: null, reviewMode: 'checklist',
        followedPlan: true, reviewedAt: '2026-11-20T15:00:00Z'
      }),
      reviewedTrade('t-score', {
        playbookName: 'ORB', adherenceScore: 80, grade: 'B', reviewMode: 'score',
        followedPlan: null, reviewedAt: '2026-11-21T15:00:00Z'
      }),
      reviewedTrade('t-broke', {
        playbookName: 'Fade', adherenceScore: 42.6, grade: null, reviewMode: 'checklist',
        followedPlan: false, reviewedAt: '2026-11-22T15:00:00Z'
      }),
      reviewedTrade('t-none', null)
    ]
  })

  async function mountView() {
    const { default: TradeListView } = await import('./TradeListView.vue')
    const wrapper = mount(TradeListView, {
      attachTo: document.body,
      global: {
        mocks: { $route: { query: routeQuery }, $router: { push: vi.fn() } },
        stubs: {
          TradeCommentsDialog: true,
          EnrichmentStatus: true,
          TagManagement: true,
          StockLogo: true,
          MdiIcon: true,
          TradeFilters: true,
          BulkTradeAllocationModal: true,
          BulkTradeEditModal: true
        }
      }
    })
    await nextTick()
    await nextTick()
    return wrapper
  }

  const headerKeys = wrapper => wrapper.findAll('th[data-column-key]').map(th => th.attributes('data-column-key'))

  it('is an optional column, hidden by default and added hidden to saved layouts', async () => {
    let wrapper = await mountView()
    expect(headerKeys(wrapper)).not.toContain('playbookReview')
    wrapper.unmount()

    // A layout saved before the column existed
    localStorage.setItem(COLUMNS_KEY, JSON.stringify([
      { key: 'checkbox', label: 'Select', visible: true, required: true },
      { key: 'symbol', label: 'Symbol', visible: true, required: true },
      { key: 'pnl', label: 'Net P&L', visible: true }
    ]))
    wrapper = await mountView()
    expect(headerKeys(wrapper)).not.toContain('playbookReview')
    wrapper.unmount()
  })

  it('shows review status, score or grade, and flags a broken plan', async () => {
    localStorage.setItem(COLUMNS_KEY, JSON.stringify([
      { key: 'checkbox', label: 'Select', visible: true, required: true },
      { key: 'symbol', label: 'Symbol', visible: true, required: true },
      { key: 'playbookReview', label: 'Playbook Review', visible: true }
    ]))
    const wrapper = await mountView()
    expect(headerKeys(wrapper)).toContain('playbookReview')

    const cells = wrapper.findAll('[data-testid="playbook-review-cell"]')
    expect(cells).toHaveLength(4)
    const [checklist, score, broke, none] = cells

    expect(checklist.text()).toBe('TENET · 100')
    expect(checklist.find('.badge-primary').exists()).toBe(true)
    expect(checklist.attributes('title')).toMatch(/^TENET · reviewed /)

    expect(score.text()).toBe('ORB · B')

    expect(broke.text()).toBe('Fade · 43')
    expect(broke.find('.badge-warning').exists()).toBe(true)
    expect(broke.attributes('title')).toMatch(/broke plan$/)

    expect(none.text()).toBe('Not reviewed')
    expect(none.find('.badge-primary, .badge-warning').exists()).toBe(false)
    wrapper.unmount()
  })

  it('applies ?playbook_review=unreviewed from the "Review trades" link', async () => {
    routeQuery.playbook_review = 'unreviewed'
    const wrapper = await mountView()
    expect(tradesStoreMock.setFilters).toHaveBeenCalledWith(expect.objectContaining({ playbook_review: 'unreviewed' }))
    expect(wrapper.find('button[aria-label="Filters (active)"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('ignores unknown playbook_review values', async () => {
    routeQuery.playbook_review = 'maybe'
    const wrapper = await mountView()
    expect(tradesStoreMock.setFilters).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
