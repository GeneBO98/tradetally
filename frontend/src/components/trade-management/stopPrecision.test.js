import { shallowMount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import StopLossTakeProfitForm from './StopLossTakeProfitForm.vue'
import TakeProfitTargetsForm from './TakeProfitTargetsForm.vue'

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({ formatCurrency: value => `$${value}`, currencySymbol: '$' })
}))
vi.mock('@/services/api', () => ({ default: { patch: vi.fn() } }))

const mountForm = (trade) => shallowMount(StopLossTakeProfitForm, { props: { trade: { id: 't1', side: 'long', pnl: 0, ...trade } } })

describe('quick stop and target prices', () => {
  it.each([
    [{ symbol: 'EURUSD', instrument_type: 'forex', entry_price: '1.08500000' }, '1.07415'],
    [{ symbol: 'USDJPY', instrument_type: 'forex', entry_price: '155.25000000', side: 'short' }, '156.8025'],
    [{ symbol: 'DOGE', instrument_type: 'crypto', entry_price: '0.12340000' }, '0.122166'],
    [{ symbol: 'AAPL', instrument_type: 'stock', entry_price: '185.37' }, '183.52'],
    [{ symbol: 'AAPL', instrument_type: 'stock', entry_price: '100' }, '99.00'],
    [{ symbol: 'PENNY', instrument_type: 'stock', entry_price: '0.4567' }, '0.4521']
  ])('sets a 1%% stop for %o', (trade, expected) => {
    const wrapper = mountForm(trade)
    wrapper.vm.setStopLossPercent(1)

    expect(wrapper.vm.stopLoss).toBe(expected)
    // The browser refuses to submit a value that is not a multiple of the step.
    expect(wrapper.get('input[type="number"]').attributes('step')).toBe('any')
  })

  it('keeps forex precision in take profit targets', () => {
    const wrapper = shallowMount(TakeProfitTargetsForm, {
      props: { trade: { id: 't1', symbol: 'EURUSD', instrument_type: 'forex', side: 'long', entry_price: '1.0850', quantity: 1000 }, stopLoss: 1.07, initialTargets: [{ id: 'a', price: 1.1, percentage: 100 }] }
    })
    wrapper.vm.setTargetPercent(0, 1)

    expect(wrapper.vm.targets[0].price).toBe('1.09585')
  })
})
