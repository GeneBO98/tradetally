import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import PublicTradesView from './PublicTradesView.vue'
import api from '@/services/api'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: null, isAuthenticated: false }) }))

const card = async (trade) => {
  api.get.mockResolvedValue({ data: { trades: [{
    id: 't1', symbol: 'AAPL', side: 'long', trade_date: '2026-03-02', entry_price: '10', exit_price: null,
    quantity: '100.00000000', username: 'demo', pnl: null, ...trade
  }] } })
  const wrapper = shallowMount(PublicTradesView, { global: { stubs: { RouterLink: true } } })
  await flushPromises()
  return (label) => wrapper.findAll('dt').find(node => node.text() === label).element.nextElementSibling.textContent.trim()
}

describe('PublicTradesView position value', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ['stock', { instrument_type: 'stock' }, '$1,000.00'],
    ['option', { instrument_type: 'option', quantity: '2', entry_price: '1.5', contract_size: '100' }, '$300.00'],
    ['future', { instrument_type: 'future', quantity: '1', entry_price: '5000', point_value: '50' }, '$250,000.00'],
    ['future with no point value', { instrument_type: 'future', quantity: '1', entry_price: '5000', point_value: null }, '-']
  ])('values a %s with its multiplier', async (name, trade, expected) => {
    expect((await card(trade))('Value')).toBe(expected)
  })

  it('shows fractional quantities', async () => {
    expect((await card({ instrument_type: 'crypto', quantity: '0.25000000' }))('Quantity')).toBe('0.25')
  })
})
