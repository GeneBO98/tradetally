import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const { api_get } = vi.hoisted(() => ({ api_get: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { get: api_get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }))

import CashflowView from './CashflowView.vue'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'

const ACCOUNTS = [
  { id: 'a1', accountName: 'Main', accountIdentifier: 'MAIN1', isPrimary: true, initialBalance: 0 },
  { id: 'a2', accountName: 'Swing', accountIdentifier: null, isPrimary: false, initialBalance: 0 }
]
const cashflowFor = (id) => ({
  account: ACCOUNTS.find(a => a.id === id),
  cashflow: [],
  summary: { ytdDeposits: 0, ytdWithdrawals: 0, totalInflow: 0, totalOutflow: 0, currentBalance: 10, initialBalance: 0 }
})

async function mountView() {
  const wrapper = mount(CashflowView, {
    global: {
      stubs: {
        BaseDatePicker: true, BalanceEquityCurve: true, PlaidReviewQueue: true, PlaidFundingPanel: true, AccountModal: true,
        BaseModal: true, TransactionForm: true,
        BaseSelect: { name: 'BaseSelect', props: ['modelValue', 'options'], emits: ['update:modelValue'], template: '<div />' }
      }
    }
  })
  await flushPromises()
  return wrapper
}
const shown = (wrapper) => wrapper.get('[data-testid="cashflow-balance-account"]').text()
const picker = (wrapper) => wrapper.findAllComponents({ name: 'BaseSelect' }).find(s => s.props('options')?.[0]?.id === 'a1')

describe('CashflowView account scope', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useGlobalAccountFilter().clearAccount()
    api_get.mockReset()
    api_get.mockImplementation(async (url) => {
      const match = url.match(/^\/accounts\/(a\d)\/cashflow$/)
      if (match) return { data: { data: cashflowFor(match[1]) } }
      return { data: { data: url === '/accounts' ? ACCOUNTS : [] } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('names the one account it shows while the app is on all accounts', async () => {
    const wrapper = await mountView()
    expect(shown(wrapper)).toBe('Main')
    expect(wrapper.find('[data-testid="cashflow-scope-note"]').exists()).toBe(true)

    picker(wrapper).vm.$emit('update:modelValue', 'a2')
    await flushPromises()
    expect(shown(wrapper)).toBe('Swing')
    expect(useGlobalAccountFilter().selectedAccount.value).toBeNull()
  })

  it('follows the account chosen for the whole app, and keeps the two in step', async () => {
    const { selectedAccount, setAccount } = useGlobalAccountFilter()
    setAccount('Swing')
    const wrapper = await mountView()
    expect(shown(wrapper)).toBe('Swing')
    expect(wrapper.find('[data-testid="cashflow-scope-note"]').exists()).toBe(false)

    setAccount('MAIN1')
    await flushPromises()
    expect(shown(wrapper)).toBe('Main')

    picker(wrapper).vm.$emit('update:modelValue', 'a2')
    await flushPromises()
    expect(selectedAccount.value).toBe('Swing')
  })

  it('ignores a slow reply for an account you have already left', async () => {
    const wrapper = await mountView()
    let finish
    api_get.mockImplementation((url) => {
      if (url === '/accounts/a2/cashflow') return new Promise(resolve => { finish = () => resolve({ data: { data: cashflowFor('a2') } }) })
      if (url === '/accounts/a1/cashflow') return Promise.resolve({ data: { data: cashflowFor('a1') } })
      return Promise.resolve({ data: { data: [] } })
    })
    picker(wrapper).vm.$emit('update:modelValue', 'a2')
    await flushPromises()
    picker(wrapper).vm.$emit('update:modelValue', 'a1')
    await flushPromises()
    finish()
    await flushPromises()
    expect(shown(wrapper)).toBe('Main')
  })
})
