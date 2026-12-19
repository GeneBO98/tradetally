import { shallowMount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  route: { params: {}, query: {} },
  fetchTrade: vi.fn(),
  createTrade: vi.fn().mockResolvedValue({ id: 'new-trade' }),
  updateTrade: vi.fn().mockResolvedValue({})
}))

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/stores/trades', () => ({
  useTradesStore: () => ({
    fetchTrade: mocks.fetchTrade,
    createTrade: mocks.createTrade,
    updateTrade: mocks.updateTrade,
    fetchTrades: vi.fn(),
    fetchAnalytics: vi.fn()
  })
}))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user: { timezone: 'UTC' } })
}))
vi.mock('@/services/api', () => ({
  default: {
    get: vi.fn(async () => ({ data: { accounts: [] } })),
    post: vi.fn(async () => ({ data: {} }))
  }
}))

import TradeFormView from './TradeFormView.vue'
import { findSelect, optionsOf } from '@/test/baseSelect'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'

describe('manual trade entry form', () => {
  let wrapper

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    useGlobalAccountFilter().clearAccount()
    mocks.route.params = {}
    mocks.createTrade.mockClear()
    mocks.updateTrade.mockClear()
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => wrapper?.unmount())

  async function mountForm() {
    wrapper = shallowMount(TradeFormView, {
      attachTo: document.body,
      global: {
        stubs: {
          ImageUpload: { template: '<div />', data: () => ({ selectedFiles: [] }) },
          ChartUpload: { template: '<div />', data: () => ({ pendingCharts: [] }) }
        }
      }
    })
    await flushPromises()
  }

  function addCompleteTrade() {
    return wrapper.findAll('button').find(button => button.text().includes('Add Complete Trade')).trigger('click')
  }

  async function fillExecution(index, { quantity, entry, exit, entryTime, exitTime }) {
    await wrapper.get(`#exec-quantity-${index}`).setValue(String(quantity))
    await wrapper.get(`#exec-entry-price-${index}`).setValue(String(entry))
    if (exit !== undefined) await wrapper.get(`#exec-exit-price-${index}`).setValue(String(exit))
    if (entryTime) await wrapper.get(`#exec-entry-time-${index}`).setValue(entryTime)
    if (exitTime) await wrapper.get(`#exec-exit-time-${index}`).setValue(exitTime)
  }

  async function submit() {
    await wrapper.get('form').trigger('submit')
    await flushPromises()
  }

  describe('switching to a complete trade (grouped execution)', () => {
    it('moves the typed side, stop and targets into Execution 1 and saves exactly those', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      await wrapper.get('#stopLoss').setValue('185.5')
      await wrapper.get('#takeProfit').setValue('200')
      await wrapper.get('#takeProfitQty').setValue('6')

      await addCompleteTrade()

      expect(wrapper.find('#stopLoss').exists()).toBe(false)
      expect(wrapper.get('#exec-stop-loss-0').element.value).toBe('185.5')
      expect(wrapper.get('#exec-take-profit-0').element.value).toBe('200')
      expect(wrapper.get('#exec-take-profit-qty-0').element.value).toBe('6')
      expect(wrapper.vm.form.executions[0].side).toBe('long')

      await fillExecution(0, { quantity: 10, entry: 190, exit: 199, entryTime: '2026-12-01T09:30', exitTime: '2026-12-01T10:15' })
      await submit()

      expect(mocks.createTrade).toHaveBeenCalledTimes(1)
      const payload = mocks.createTrade.mock.calls[0][0]
      expect(payload.stopLoss).toBe(185.5)
      expect(payload.takeProfit).toBe(200)
      expect(payload.takeProfitTargets).toEqual([{ price: 200, shares: 6 }])
      expect(payload.executions[0]).toEqual(expect.objectContaining({
        stopLoss: 185.5,
        takeProfit: 200,
        takeProfitTargets: [{ price: 200, shares: 6 }]
      }))
    })

    it('keeps target quantities when a second complete trade is added', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      await wrapper.get('#takeProfit').setValue('200')
      await wrapper.get('#takeProfitQty').setValue('6')
      wrapper.vm.form.takeProfitTargets = [{ price: 210, shares: 4 }]
      await addCompleteTrade()
      await addCompleteTrade()
      await fillExecution(0, { quantity: 10, entry: 190, exit: 199 })
      await fillExecution(1, { quantity: 5, entry: 191, exit: 198 })
      await wrapper.get('#exec-take-profit-1').setValue('200')
      await wrapper.get('#exec-take-profit-qty-1').setValue('6')
      await submit()

      const payload = mocks.createTrade.mock.calls[0][0]
      expect(payload.takeProfitTargets).toEqual([{ price: 200, shares: 6 }, { price: 210, shares: 4 }])
      expect(payload.takeProfit).toBe(200)
    })

    it('does not save a hidden top-level target the user cleared on the execution', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      await wrapper.get('#stopLoss').setValue('185.5')
      await wrapper.get('#takeProfit').setValue('200')
      await addCompleteTrade()

      await wrapper.get('#exec-stop-loss-0').setValue('')
      await wrapper.get('#exec-take-profit-0').setValue('')
      await fillExecution(0, { quantity: 10, entry: 190, exit: 199 })
      await submit()

      const payload = mocks.createTrade.mock.calls[0][0]
      expect(payload.stopLoss).toBeNull()
      expect(payload.takeProfit).toBeNull()
      expect(payload.takeProfitTargets).toEqual([])
    })

    it('gives the stop and targets back to the top-level fields when the last complete trade is removed', async () => {
      await mountForm()
      await wrapper.get('#stopLoss').setValue('185.5')
      await wrapper.get('#takeProfit').setValue('200')
      await wrapper.get('#takeProfitQty').setValue('6')
      await addCompleteTrade()

      await wrapper.findAll('button').find(button => button.text() === 'Remove').trigger('click')
      await nextTick()

      expect(wrapper.get('#stopLoss').element.value).toBe('185.5')
      expect(wrapper.get('#takeProfit').element.value).toBe('200')
      expect(wrapper.get('#takeProfitQty').element.value).toBe('6')
    })

    it('reports a target quantity with no price instead of dropping it', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      await wrapper.get('#takeProfitQty').setValue('6')
      await addCompleteTrade()
      await fillExecution(0, { quantity: 10, entry: 190, exit: 199 })
      await submit()

      expect(mocks.createTrade).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('Execution 1: TP1 has a quantity but no price')
    })

    it('warns, without blocking, when target quantities exceed the position', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      await wrapper.get('#takeProfit').setValue('200')
      await wrapper.get('#takeProfitQty').setValue('12500')
      await addCompleteTrade()
      await fillExecution(0, { quantity: 10, entry: 190, exit: 199 })

      expect(wrapper.get('[data-tp-qty-warning="0"]').text()).toContain('larger than the position (10)')

      await submit()
      expect(mocks.createTrade.mock.calls[0][0].takeProfitTargets).toEqual([{ price: 200, shares: 12500 }])
    })
  })

  describe('layout stability', () => {
    it('renders Target Hit First and the Estimated P&L row before any values are typed', async () => {
      await mountForm()
      expect(wrapper.find('[data-target-hit-first]').exists()).toBe(true)
      expect(wrapper.get('[data-pnl-preview]').text()).toContain('—')
      expect(wrapper.text()).not.toContain('requires API')

      expect(optionsOf(wrapper, '#manualTargetHitFirst')[0].label).toBe('Set a stop loss first')
      expect(findSelect(wrapper, '#manualTargetHitFirst').props('disabled')).toBe(true)

      await wrapper.get('#stopLoss').setValue('185.5')
      expect(wrapper.find('[data-target-hit-first]').exists()).toBe(true)
      expect(optionsOf(wrapper, '#manualTargetHitFirst')[0].label).toBe('Detect automatically from market data')
      expect(findSelect(wrapper, '#manualTargetHitFirst').props('disabled')).toBe(false)
    })
  })

  describe('execution time inputs', () => {
    it('defaults new executions to minute precision so the seconds segment is hidden', async () => {
      await mountForm()
      await addCompleteTrade()
      wrapper.findAll('button').find(button => button.text().includes('Add Fill')).trigger('click')
      await nextTick()

      expect(wrapper.vm.form.executions[0].entryTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
      expect(wrapper.get('#exec-entry-time-0').attributes('step')).toBe('60')
      expect(wrapper.get('#exec-exit-time-0').attributes('step')).toBe('60')
      expect(wrapper.vm.form.executions[1].datetime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
      expect(wrapper.get('#exec-datetime-1').attributes('step')).toBe('60')
    })

    it('keeps imported seconds when editing and saves them unchanged', async () => {
      mocks.route.params = { id: 'trade-1' }
      mocks.fetchTrade.mockResolvedValue({
        id: 'trade-1', symbol: 'AAPL', side: 'long', instrument_type: 'stock',
        entry_time: '2026-09-10T14:30:37Z', exit_time: '2026-09-10T15:00:00Z',
        entry_price: 100, exit_price: 101, quantity: 1, executions: []
      })
      await mountForm()

      expect(wrapper.vm.form.executions[0].entryTime).toBe('2026-09-10T14:30:37')
      expect(wrapper.get('#exec-entry-time-0').attributes('step')).toBe('1')
      expect(wrapper.get('#exec-exit-time-0').attributes('step')).toBe('60')

      await submit()
      const payload = mocks.updateTrade.mock.calls[0][1]
      expect(payload.executions[0].entryTime).toBe('2026-09-10T14:30:37.000Z')
      expect(payload.entryTime).toBe('2026-09-10T14:30:37.000Z')
    })
  })

  describe('confidence', () => {
    it('is not rated by default and saves null', async () => {
      await mountForm()
      wrapper.vm.form.symbol = 'AAPL'
      wrapper.vm.form.side = 'long'
      expect(wrapper.get('[data-confidence-status]').text()).toBe('Not rated')
      expect(wrapper.find('[data-confidence-clear]').exists()).toBe(false)

      await addCompleteTrade()
      await fillExecution(0, { quantity: 10, entry: 190, exit: 199 })
      await submit()
      expect(mocks.createTrade.mock.calls[0][0].confidence).toBeNull()
    })

    it('can be picked and cleared again', async () => {
      await mountForm()
      await wrapper.get('[data-confidence="7"]').trigger('click')
      expect(wrapper.get('[data-confidence-status]').text()).toBe('Confidence: 7/10')
      expect(wrapper.get('[data-confidence="7"]').attributes('aria-pressed')).toBe('true')

      await wrapper.get('[data-confidence-clear]').trigger('click')
      expect(wrapper.get('[data-confidence-status]').text()).toBe('Not rated')
      expect(wrapper.vm.form.confidence).toBeNull()
    })

    it('keeps an existing rating and leaves unrated trades unrated when editing', async () => {
      mocks.route.params = { id: 'trade-1' }
      for (const [stored, expected] of [[8, 8], [null, null]]) {
        mocks.updateTrade.mockClear()
        mocks.fetchTrade.mockResolvedValue({
          id: 'trade-1', symbol: 'AAPL', side: 'long', instrument_type: 'stock',
          entry_time: '2026-09-10T14:30:00Z', entry_price: 100, quantity: 1,
          confidence: stored, executions: []
        })
        await mountForm()
        await submit()
        expect(mocks.updateTrade.mock.calls[0][1].confidence).toBe(expected)
        wrapper.unmount()
      }
      wrapper = null
    })
  })

  describe('additional fields', () => {
    it('starts collapsed on a new trade but shows where it will be filed', async () => {
      useGlobalAccountFilter().setAccount('****1611')
      await mountForm()
      expect(wrapper.get('[data-trade-account-field]').isVisible()).toBe(false)
      expect(wrapper.get('[data-additional-fields-summary]').text()).toContain('Account: ****1611')
      expect(wrapper.get('[data-additional-fields-summary]').text()).toContain('Confidence: Not rated')
      // Expanding on a new trade does not rewrite the saved edit-form preference.
      await wrapper.findAll('button').find(button => button.text().startsWith('Additional Fields')).trigger('click')
      expect(wrapper.get('[data-trade-account-field]').isVisible()).toBe(true)
      expect(localStorage.getItem('tradeFormSections')).toBeNull()
    })

    it('keeps the saved expanded state when editing', async () => {
      mocks.route.params = { id: 'trade-1' }
      mocks.fetchTrade.mockResolvedValue({
        id: 'trade-1', symbol: 'AAPL', side: 'long', instrument_type: 'stock',
        entry_time: '2026-09-10T14:30:00Z', entry_price: 100, quantity: 1,
        broker: 'IBKR', executions: []
      })
      await mountForm()
      expect(wrapper.get('[data-trade-account-field]').isVisible()).toBe(true)
    })
  })
})
