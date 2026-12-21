import { shallowMount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import TradeDetailView from './TradeDetailView.vue'

const { fetchTrade } = vi.hoisted(() => ({ fetchTrade: vi.fn() }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'trade-1' }, query: {} }),
  useRouter: () => ({ push: vi.fn() })
}))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => ({ fetchTrade, tradesCurrency: 'USD' }) }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user: { settings: {}, tier: 'pro' }, isAuthenticated: false })
}))
vi.mock('@/composables/useSymbolMetadata', () => ({
  useSymbolMetadata: () => ({ metadataBySymbol: {}, normalizeSymbol: value => value })
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn().mockResolvedValue({ data: {} }) } }))

const fill = (action, quantity, price) => ({ action, quantity, price, datetime: '2026-03-02T15:00:00Z' })
const valueAfter = (wrapper, label, tag = 'dt') => wrapper.findAll(tag)
  .find(node => node.text() === label)?.element.nextElementSibling.textContent.replace(/\s+/g, ' ').trim()

describe('trade detail position size and open P&L', () => {
  let wrapper

  beforeEach(() => {
    setActivePinia(createPinia())
    sessionStorage.clear()
    return () => wrapper?.unmount()
  })

  async function mountTrade(overrides) {
    fetchTrade.mockResolvedValue({
      id: 'trade-1', user_id: 'owner', symbol: 'AAPL', side: 'long', instrument_type: 'stock',
      quantity: 100, entry_price: 10, exit_price: null, pnl: null,
      entry_time: '2026-03-02T15:00:00Z', exit_time: null, trade_date: '2026-03-02', tags: [],
      ...overrides
    })
    wrapper = shallowMount(TradeDetailView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    return wrapper
  }

  it('shows Open, not a zero gain, while there is no quote', async () => {
    await mountTrade({ executions: [fill('buy', 100, 10)], unrealizedPnl: null, unrealizedPnlPercent: null, currentPrice: null })

    expect(wrapper.vm.openUnrealizedPnL).toBeNull()
    expect(wrapper.vm.openUnrealizedPnLPercent).toBeNull()
    expect(wrapper.text()).not.toContain('(unrealized)')
  })

  it('still shows a real zero', async () => {
    await mountTrade({ executions: [fill('buy', 100, 10)], unrealizedPnl: 0, unrealizedPnlPercent: 0, currentPrice: 10 })

    expect(wrapper.vm.openUnrealizedPnL).toBe(0)
    expect(wrapper.text()).toContain('(unrealized)')
  })

  it('counts the contracts of a closed option once', async () => {
    await mountTrade({
      instrument_type: 'option', contract_size: 100, quantity: 5, exit_price: 2, pnl: 500, exit_time: '2026-03-03T15:00:00Z',
      executions: [fill('buy', 5, 1), fill('sell', 5, 2)]
    })

    expect(valueAfter(wrapper, 'Contracts')).toBe('5 (500 shares)')
  })

  it('shows what is still held of a partly covered short', async () => {
    await mountTrade({ side: 'short', executions: [fill('sell', 100, 10), fill('buy', 40, 9)] })

    expect(valueAfter(wrapper, 'Quantity Held')).toBe('60 140 total traded')
  })

  it('shows the contracts still held of a partly covered short option', async () => {
    await mountTrade({
      side: 'short', instrument_type: 'option', contract_size: 100, quantity: 5,
      executions: [fill('sell', 5, 2), fill('buy', 2, 1)]
    })

    expect(valueAfter(wrapper, 'Contracts')).toBe('3 (300 shares) 7 total traded')
  })

  it('does not repeat the total for an untouched open short', async () => {
    await mountTrade({ side: 'short', executions: [fill('sell', 100, 10)] })

    expect(valueAfter(wrapper, 'Quantity Held')).toBe('100')
  })

  it('includes the point value in the traded volume of futures', async () => {
    await mountTrade({
      symbol: 'ESH6', instrument_type: 'future', point_value: 50, quantity: 1, exit_price: 5010, pnl: 500,
      exit_time: '2026-03-02T16:00:00Z', executions: [fill('buy', 1, 5000), fill('sell', 1, 5010)]
    })

    expect(wrapper.vm.executionSummary.totalVolume).toBe((5000 + 5010) * 50)
  })

  it('keeps fractional quantities', async () => {
    await mountTrade({ instrument_type: 'crypto', symbol: 'BTC', quantity: 0.25, executions: [fill('buy', 0.25, 60000), fill('sell', 0.1, 61000)] })

    expect(valueAfter(wrapper, 'Quantity Held')).toBe('0.15 0.35 total traded')
    expect(valueAfter(wrapper, 'Shares Held', 'div')).toBe('0.15')
  })
})
