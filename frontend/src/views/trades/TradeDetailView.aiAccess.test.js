import { shallowMount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  fetchTrade: vi.fn(),
  user: { id: 'owner', tier: 'free', billingEnabled: true, settings: {} },
  credits: null
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'trade-1' }, query: {} }),
  useRouter: () => ({ push: vi.fn() })
}))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => ({ fetchTrade: mocks.fetchTrade, tradesCurrency: 'USD' }) }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user: mocks.user, isAuthenticated: false })
}))
vi.mock('@/composables/useSymbolMetadata', () => ({
  useSymbolMetadata: () => ({ metadataBySymbol: {}, normalizeSymbol: value => value })
}))
vi.mock('@/services/api', () => ({
  default: {
    get: vi.fn(async url => url === '/ai/credits'
      ? { data: { credits: mocks.credits, costs: { new_session: 10, followup: 2, chat_message: 2 } } }
      : { data: {} })
  }
}))

import TradeDetailView from './TradeDetailView.vue'
import api from '@/services/api'

const CLOUD_FREE = { allocated: 200, used: 10, remaining: 190, unlimited: false, own_provider: false, tier_restricted: false }
const PUBLIC_FREE = { allocated: 0, used: 0, remaining: 0, unlimited: false, own_provider: false, tier_restricted: true }

describe('trade detail AI analysis access', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    sessionStorage.clear()
    api.get.mockClear()
    mocks.user = { id: 'owner', tier: 'free', billingEnabled: true, settings: {} }
    mocks.fetchTrade.mockResolvedValue({
      id: 'trade-1', user_id: 'owner', symbol: 'AAPL', side: 'long',
      entry_price: 100, exit_price: 101, quantity: 1, pnl: 1,
      entry_time: '2026-09-01T12:00:00Z', exit_time: '2026-09-01T13:00:00Z',
      trade_date: '2026-09-01', tags: [], executions: []
    })
  })

  async function mountDetail() {
    const wrapper = shallowMount(TradeDetailView, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    return wrapper
  }

  function aiUpgradePrompt(wrapper) {
    return wrapper.findAllComponents({ name: 'ProUpgradePrompt' })
      .find(prompt => String(prompt.attributes('description') || prompt.props?.('description') || '').includes('AI review'))
  }

  function analyzeButton(wrapper) {
    return wrapper.findAll('button').find(button => button.text().includes('Analyze Trade'))
  }

  it('shows no Pro badge and opens the analysis panel for a free account with AI credits', async () => {
    mocks.credits = CLOUD_FREE
    const wrapper = await mountDetail()
    expect(api.get).toHaveBeenCalledWith('/ai/credits')
    expect(wrapper.find('[data-ai-pro-badge]').exists()).toBe(false)

    await analyzeButton(wrapper).trigger('click')
    // The shallow stub still starts the lazy panel import on first render.
    await vi.dynamicImportSettled()
    expect(wrapper.vm.showAIPanel).toBe(true)
    expect(aiUpgradePrompt(wrapper)).toBeUndefined()
    expect(wrapper.vm.hasAITradeAccess).toBe(true)
    wrapper.unmount()
  })

  it('shows the Pro badge and upgrade prompt when the tier has no AI credits', async () => {
    mocks.credits = PUBLIC_FREE
    const wrapper = await mountDetail()
    expect(wrapper.find('[data-ai-pro-badge]').exists()).toBe(true)

    await analyzeButton(wrapper).trigger('click')
    expect(aiUpgradePrompt(wrapper)).toBeDefined()
    expect(wrapper.vm.hasAITradeAccess).toBe(false)
    wrapper.unmount()
  })

  it('does not lock a free account that has only used up this month\'s credits', async () => {
    mocks.credits = { ...CLOUD_FREE, used: 200, remaining: 0 }
    const wrapper = await mountDetail()
    expect(wrapper.find('[data-ai-pro-badge]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('never shows the badge to Pro users and skips the credit check', async () => {
    mocks.user = { id: 'owner', tier: 'pro', billingEnabled: true, settings: {} }
    mocks.credits = PUBLIC_FREE
    const wrapper = await mountDetail()
    expect(api.get).not.toHaveBeenCalledWith('/ai/credits')
    expect(wrapper.find('[data-ai-pro-badge]').exists()).toBe(false)
    wrapper.unmount()
  })
})
