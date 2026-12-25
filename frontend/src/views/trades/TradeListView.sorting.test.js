import { mount } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { notifyChanged, fetchTrades } = vi.hoisted(() => ({
  notifyChanged: vi.fn(),
  fetchTrades: vi.fn().mockResolvedValue(undefined)
}))

const query = reactive({})
const replace = vi.fn()
const tradesStoreMock = reactive({
  sorting: { sortBy: null, sortOrder: 'asc' },
  setSort(key, direction) {
    this.sorting = { sortBy: key, sortOrder: direction }
    this.pagination.page = 1
  },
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
})

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: query }),
  useRouter: () => ({ push: vi.fn(), resolve: vi.fn(), replace })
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
  default: {
    defaults: { baseURL: '/api' },
    get: vi.fn().mockResolvedValue({ data: {} }),
    post: vi.fn().mockResolvedValue({ data: {} })
  }
}))

const COLUMNS_KEY = 'tradeListColumns'
describe('TradeListView P&L sorting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    localStorage.clear()
    for (const key of Object.keys(query)) delete query[key]
    tradesStoreMock.sorting = { sortBy: null, sortOrder: 'asc' }
    tradesStoreMock.pagination.page = 1
    tradesStoreMock.trades[0].chart_urls = []
  })
  async function mountView() {
    const { default: TradeListView } = await import('./TradeListView.vue')
    const wrapper = mount(TradeListView, {
      attachTo: document.body,
      global: {
        mocks: { $route: { query: {} }, $router: { push: vi.fn() } },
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

  it('sorts net P&L worst first, toggles direction, and preserves URL filters', async () => {
    query.symbol = 'AAPL'
    const wrapper = await mountView()
    fetchTrades.mockClear()
    const header = wrapper.get('th[data-column-key="pnl"]')
    expect(header.attributes('aria-sort')).toBe('none')
    await header.get('button').trigger('click')
    expect(tradesStoreMock.sorting).toEqual({ sortBy: 'pnl', sortOrder: 'asc' })
    expect(header.attributes('aria-sort')).toBe('ascending')
    expect(fetchTrades).toHaveBeenCalledOnce()
    expect(replace).toHaveBeenCalledWith({ query: { symbol: 'AAPL', sortBy: 'pnl', sortOrder: 'asc' } })
    await header.get('button').trigger('click')
    expect(header.attributes('aria-sort')).toBe('descending')
    expect(tradesStoreMock.sorting.sortOrder).toBe('desc')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Newest first')
      .trigger('click')
    expect(tradesStoreMock.sorting.sortBy).toBeNull()
    expect(header.attributes('aria-sort')).toBe('none')
    wrapper.unmount()
  })
  it('returns to page one with one fetch and supports gross P&L', async () => {
    localStorage.setItem(
      COLUMNS_KEY,
      JSON.stringify([
        { key: 'pnl', visible: true },
        { key: 'grossPnl', visible: true }
      ])
    )
    const wrapper = await mountView()
    tradesStoreMock.pagination.page = 3
    await nextTick()
    fetchTrades.mockClear()
    await wrapper.get('th[data-column-key="grossPnl"] button').trigger('click')
    expect(tradesStoreMock.pagination.page).toBe(1)
    expect(tradesStoreMock.sorting).toEqual({ sortBy: 'grossPnl', sortOrder: 'asc' })
    expect(fetchTrades).toHaveBeenCalledOnce()
    wrapper.unmount()
  })
  it('keeps the full initial fetch when resetting a sort from a later page', async () => {
    tradesStoreMock.pagination.page = 3
    tradesStoreMock.sorting = { sortBy: 'grossPnl', sortOrder: 'desc' }
    const wrapper = await mountView()
    expect(tradesStoreMock.pagination.page).toBe(1)
    expect(tradesStoreMock.sorting.sortBy).toBeNull()
    expect(fetchTrades.mock.calls).toEqual([[]])
    wrapper.unmount()
  })

  it('opens a sort-only deep link without a filter back link', async () => {
    query.sortBy = 'pnl'
    query.sortOrder = 'asc'
    const wrapper = await mountView()
    expect(tradesStoreMock.sorting).toEqual({ sortBy: 'pnl', sortOrder: 'asc' })
    expect(wrapper.get('th[data-column-key="pnl"]').attributes('aria-sort')).toBe('ascending')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Back')).toBe(false)
    delete query.sortBy
    await nextTick()
    expect(tradesStoreMock.sorting.sortBy).toBeNull()
    wrapper.unmount()
  })
})
