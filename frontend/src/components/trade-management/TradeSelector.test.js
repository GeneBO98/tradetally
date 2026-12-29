import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/composables/useUserTimezone', () => ({ useUserTimezone: () => ({ formatDateTime: String }) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({ useCurrencyFormatter: () => ({ formatCurrency: String }) }))

import TradeSelector from './TradeSelector.vue'

const trades = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, symbol: 'AAPL', side: 'long', pnl: 1, trade_number: i + 1, can_analyze: true }))
const mountPicker = (pagination, props = {}) => mount(TradeSelector, { props: { trades, pagination, ...props } })
const button = (wrapper, name) => wrapper.findAll('button').find(b => b.text() === name)

describe('TradeSelector pages', () => {
  it('says which trades are on the page and asks for the next ones', async () => {
    const wrapper = mountPicker({ total: 928, limit: 10, offset: 10, has_more: true })
    expect(wrapper.text()).toContain('Showing 11 to 20 of 928 trades')
    await button(wrapper, 'Next').trigger('click')
    await button(wrapper, 'Previous').trigger('click')
    expect(wrapper.emitted('page')).toEqual([[20], [0]])
  })

  it('has no page controls when everything fits, and none that do nothing', () => {
    expect(button(mountPicker({ total: 10, limit: 10, offset: 0, has_more: false }), 'Next')).toBeUndefined()
    const first = mountPicker({ total: 11, limit: 10, offset: 0, has_more: true })
    expect(button(first, 'Previous').attributes('disabled')).toBeDefined()
    expect(button(first, 'Next').attributes('disabled')).toBeUndefined()
  })
})
