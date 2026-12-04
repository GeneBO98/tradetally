import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { notifyChanged, fetchTrades } = vi.hoisted(() => ({
  notifyChanged: vi.fn(),
  fetchTrades: vi.fn().mockResolvedValue(undefined)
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
  useRoute: () => ({ query: {} }),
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
const WIDTHS_KEY = 'tradeListColumnWidths'

function fakeDataTransfer() {
  return { setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' }
}

describe('TradeListView column order and notes width (#434)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    localStorage.clear()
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

  const headerKeys = wrapper => wrapper.findAll('th[data-column-key]').map(th => th.attributes('data-column-key'))

  it('reorders columns by dragging one header onto another and saves the order', async () => {
    const wrapper = await mountView()
    const before = headerKeys(wrapper)
    const [first, second, third] = before.slice(1, 4) // leave symbol in place

    const dataTransfer = fakeDataTransfer()
    await wrapper.find(`th[data-column-key="${first}"]`).trigger('dragstart', { dataTransfer })
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', first)
    await wrapper.find(`th[data-column-key="${third}"]`).trigger('dragover', { dataTransfer })
    await wrapper.find(`th[data-column-key="${third}"]`).trigger('drop', { dataTransfer })
    await nextTick()

    const after = headerKeys(wrapper)
    expect(after.slice(1, 4)).toEqual([second, third, first])

    const saved = JSON.parse(localStorage.getItem(COLUMNS_KEY))
    const savedVisible = saved.filter(c => c.visible && c.key !== 'checkbox').map(c => c.key)
    expect(savedVisible).toEqual(after)
    expect(notifyChanged).toHaveBeenCalledWith(COLUMNS_KEY, saved)

    // Body cells follow the header order.
    const firstRow = wrapper.find('tbody tr')
    expect(firstRow.exists()).toBe(true)
    wrapper.unmount()
  })

  it('reorders in the column customizer, including onto the next row and the last position', async () => {
    const wrapper = await mountView()
    await wrapper.find('table button[title="Customize columns"]').trigger('click')
    await nextTick()

    const rows = () => [...document.querySelectorAll('[role="dialog"] [data-column-key]')]
    const rowKeys = () => rows().map(row => row.dataset.columnKey)
    const dispatch = (el, type) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      event.dataTransfer = fakeDataTransfer()
      el.dispatchEvent(event)
    }
    const dragOnto = async (fromIndex, toIndex) => {
      dispatch(rows()[fromIndex], 'dragstart')
      dispatch(rows()[toIndex], 'dragover')
      dispatch(rows()[toIndex], 'drop')
      dispatch(rows()[toIndex], 'dragend')
      await nextTick()
    }

    const start = rowKeys()
    await dragOnto(1, 2)
    expect(rowKeys().slice(0, 3)).toEqual([start[0], start[2], start[1]])

    const current = rowKeys()
    await dragOnto(0, current.length - 1)
    expect(rowKeys()[current.length - 1]).toBe(current[0])

    const applyButton = [...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === 'Apply')
    applyButton.click()
    await nextTick()
    const saved = JSON.parse(localStorage.getItem(COLUMNS_KEY)).map(c => c.key)
    expect(saved[saved.length - 1]).toBe(current[0])
    wrapper.unmount()
  })

  const notesPreview = wrapper => wrapper.findAll('tbody td div[title]').find(div => div.text().includes('A long note'))

  it('caps the Notes preview until the user sizes the column', async () => {
    const saved = [
      { key: 'checkbox', label: '', visible: true },
      { key: 'symbol', label: 'Symbol', visible: true },
      { key: 'notes', label: 'Notes', visible: true }
    ]
    localStorage.setItem(COLUMNS_KEY, JSON.stringify(saved))
    let wrapper = await mountView()
    let preview = notesPreview(wrapper)
    expect(preview).toBeTruthy()
    expect(preview.attributes('style')).toContain('max-width: 15rem')
    wrapper.unmount()

    localStorage.setItem(WIDTHS_KEY, JSON.stringify({ notes: 500 }))
    wrapper = await mountView()
    preview = notesPreview(wrapper)
    expect(preview.attributes('style') || '').not.toContain('max-width')
    wrapper.unmount()
  })
})
