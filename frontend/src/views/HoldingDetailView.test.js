import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import HoldingDetailView from './HoldingDetailView.vue'
import RecordDividendModal from '@/components/investments/RecordDividendModal.vue'

const { store } = vi.hoisted(() => ({
  store: {
    getHolding: vi.fn(), getLots: vi.fn(), getDividends: vi.fn(), getProfile: vi.fn(),
    recordDividend: vi.fn(), updateHolding: vi.fn(), analyzeStock: vi.fn()
  }
}))
vi.mock('@/stores/investments', () => ({ useInvestmentsStore: () => store }))
vi.mock('@/composables/useNotification', () => ({ useNotification: () => ({ showDangerConfirmation: vi.fn() }) }))
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { id: 'h1' } }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    formatCurrency: (value) => (value === null || value === undefined || Number.isNaN(value) ? '-' : `E${Number(value).toFixed(2)}`),
    currencySymbol: 'E'
  })
}))

// The shapes HoldingsService.rowToHolding / rowToLot / rowToDividend return.
const holding = {
  id: 'h1', symbol: 'KO', totalShares: 100, averageCostBasis: 50, totalCostBasis: 5000,
  currentPrice: 60, currentValue: 6000, unrealizedPnl: 1000, unrealizedPnlPercent: 20
}
const lot = { id: 'l1', shares: 100, costPerShare: 50, totalCost: 5000, purchaseDate: '2026-01-05' }
const dividend = { id: 'd1', totalAmount: 45, dividendPerShare: 0.45, sharesHeld: 100, paymentDate: '2026-04-01' }

const mountView = async () => {
  const wrapper = mount(HoldingDetailView, {
    global: { stubs: { StockLogo: true, PositionThesisPanel: true, EightPillarsCard: true, AddLotModal: true, BaseDatePicker: true, BaseSelect: true } }
  })
  await flushPromises()
  return wrapper
}

describe('HoldingDetailView', () => {
  beforeEach(() => {
    store.getHolding.mockResolvedValue({ ...holding })
    store.getLots.mockResolvedValue([{ ...lot }])
    store.getDividends.mockResolvedValue([{ ...dividend }, { ...dividend, id: 'd2', totalAmount: 55, dividendPerShare: 0.55 }])
    store.getProfile.mockResolvedValue(null)
    store.recordDividend.mockResolvedValue({})
  })

  it('shows shares, cost basis and unrealized P&L from the API fields', async () => {
    const cards = (await mountView()).findAll('.card.p-4').map(card => card.text().replace(/\s+/g, ' '))

    expect(cards[0]).toBe('Shares 100')
    expect(cards[1]).toBe('Current Value E6000.00 @ E60.00/share')
    expect(cards[2]).toBe('Cost Basis E5000.00 @ E50.00/share')
    expect(cards[3]).toMatch(/E1000\.00 ?\+20\.0%/)
  })

  it('shows dividends, their total and the yield on cost', async () => {
    const wrapper = await mountView()
    wrapper.vm.activeTab = 'dividends'
    await flushPromises()
    const text = wrapper.text().replace(/\s+/g, ' ')

    expect(text).toContain('Total Dividends Received E100.00')
    expect(text).toMatch(/Yield on Cost \+?2\.0%/)
    expect(text).toContain('E45.00')
    expect(text).toContain('E0.45')
  })

  it('does not report a total loss on a lot while there is no quote', async () => {
    store.getHolding.mockResolvedValue({ ...holding, currentPrice: null, currentValue: null, unrealizedPnl: null, unrealizedPnlPercent: null })
    const wrapper = await mountView()

    expect(wrapper.text()).not.toContain('100.0%')
    expect(wrapper.vm.lots[0]).toMatchObject({ currentValue: null, gainLoss: null, gainLossPercent: null })
    expect(wrapper.findAll('.card.p-4')[3].text().replace(/\s+/g, ' ')).toBe('Unrealized P&L -')
  })

  it('records a dividend with the fields the API requires', async () => {
    const wrapper = await mountView()
    wrapper.vm.showRecordDividend = true
    await flushPromises()
    const modal = wrapper.getComponent(RecordDividendModal)
    expect(modal.props('shares')).toBe(100)
    await modal.get('input[type="number"]').setValue('45')
    await modal.get('form').trigger('submit')
    await flushPromises()

    expect(store.recordDividend).toHaveBeenCalledWith('h1', expect.objectContaining({
      dividendPerShare: 0.45, sharesHeld: 100, paymentDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    }))
  })

  it('explains a missing holding and offers a way back instead of a retry', async () => {
    store.getHolding.mockRejectedValue({ message: 'Request failed', response: { status: 404, data: { error: 'Holding not found' } } })
    const text = (await mountView()).text()

    expect(text).toContain('This holding was not found')
    expect(text).toContain('Investments')
    expect(text).not.toContain('Try Again')
  })

  it('keeps the retry for other errors', async () => {
    store.getHolding.mockRejectedValue({ message: 'Network Error' })
    const text = (await mountView()).text()

    expect(text).toContain('Network Error')
    expect(text).toContain('Try Again')
  })
})
