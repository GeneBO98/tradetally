import { createPinia, setActivePinia } from 'pinia'
import { shallowMount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: {} }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() })
}))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => ({}) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { timezone: 'UTC' } }) }))
vi.mock('@/services/api', () => ({
  default: { get: vi.fn(async () => ({ data: { accounts: [] } })) }
}))

import TradeFormView from './TradeFormView.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'

describe('trade form futures preview', () => {
  let wrapper
  afterEach(() => wrapper?.unmount())

  it('keeps the form usable when switching to futures without a point value', async () => {
    setActivePinia(createPinia())
    wrapper = shallowMount(TradeFormView)
    await flushPromises()
    const instrument = wrapper.findAllComponents(BaseSelect)
      .find(select => select.props('modelValue') === 'stock')
    instrument.vm.$emit('update:modelValue', 'future')
    await flushPromises()
    expect(wrapper.find('#pointValue').exists()).toBe(true)
    // The row is reserved from the start so typing never shifts the layout.
    expect(wrapper.get('[data-pnl-preview]').text()).toContain('—')

    await wrapper.findAll('button').find(button => button.text().includes('Add Complete Trade')).trigger('click')
    wrapper.findAllComponents(BaseSelect).find(select => select.props('placeholder') === 'Select').vm.$emit('update:modelValue', 'long')
    await wrapper.get('#exec-entry-price-0').setValue('100')
    await wrapper.get('#exec-exit-price-0').setValue('102')
    await wrapper.get('#exec-quantity-0').setValue('2')
    await wrapper.get('#pointValue').setValue('5')
    expect(wrapper.get('[data-pnl-preview]').text()).toContain('+$20.00')

    for (const value of ['', '0', '-5']) {
      await wrapper.get('#pointValue').setValue(value)
      expect(wrapper.get('[data-pnl-preview]').text()).toContain('—')
      expect(wrapper.get('[data-pnl-preview]').text()).not.toContain('$20.00')
      expect(wrapper.find('#pointValue').exists()).toBe(true)
    }
  })

  it('takes the commission and fees of each execution off the preview', async () => {
    setActivePinia(createPinia())
    wrapper = shallowMount(TradeFormView)
    await flushPromises()
    Object.assign(wrapper.vm.form, {
      side: 'long',
      executions: [
        { action: 'buy', quantity: 100, price: 10, datetime: '2026-03-02T10:00', commission: 1, fees: 0.5 },
        { action: 'sell', quantity: 100, price: 11, datetime: '2026-03-02T11:00', commission: 1, fees: 0.5 }
      ]
    })
    await flushPromises()
    expect(wrapper.get('[data-pnl-preview]').text()).toContain('+$97.00')
  })
})
