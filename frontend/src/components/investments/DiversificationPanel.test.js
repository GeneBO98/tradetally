import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, nextTick } from 'vue'

const store = vi.hoisted(() => ({ fetchDiversification: vi.fn(), updateHolding: vi.fn() }))
const selectedAccount = ref(null)

vi.mock('@/stores/investments', () => ({ useInvestmentsStore: () => store }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({ useGlobalAccountFilter: () => ({ selectedAccount }) }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn() })
}))

import DiversificationPanel from './DiversificationPanel.vue'
import { pick } from '@/test/baseSelect'

const sector = (name, weight, benchmark, extra = {}) => ({
  sector: name, weight_percent: weight, benchmark_percent: benchmark, difference_percent: weight - benchmark,
  forward_pe: 15.39, trailing_pe: 15.78, pe_vs_market_percent: -19, valuation: 'below', holdings: [], ...extra
})
const response = (overrides = {}) => ({
  status: 'ready',
  position_count: 2,
  coverage_percent: 90,
  concentration: {
    level: 'concentrated', top_sector: 'Information Technology', top_sector_percent: 100,
    top_sector_benchmark_percent: 35.3, sectors_held: 1
  },
  suggestions: [sector('Financials', 0, 12.27)],
  sectors: [
    sector('Information Technology', 100, 35.3, { holdings: [{ symbol: 'MSFT', basis: 'sector_data', weight_percent: 100 }] }),
    sector('Financials', 0, 12.27)
  ],
  excluded: [{ symbol: 'QQQ', holding_id: 'h1', reason: 'no_sector', portfolio_percent: 10 }],
  overrides: [],
  market: { forward_pe: 19.02, trailing_pe: 22.16, as_of: '2026-12-23' },
  shiller_pe: { ratio: 38.33, as_of: '2026-12-01', long_run_average: 17 },
  updating: { valuations: false, symbols: 0, prices: 0 },
  ...overrides
})

let wrapper
async function render(...responses) {
  for (const item of responses) store.fetchDiversification.mockResolvedValueOnce(item)
  wrapper = mount(DiversificationPanel)
  await flushPromises()
  return wrapper
}

describe('DiversificationPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    selectedAccount.value = null
  })
  afterEach(() => {
    wrapper?.unmount()
    vi.useRealTimers()
  })

  it('shows the concentration, the suggested sectors and the Shiller P/E', async () => {
    await render(response())
    expect(wrapper.get('[data-testid="diversification-summary"]').text())
      .toContain('Information Technology is your largest sector at 100.0%, compared with 35.3% of the S&P 500.')
    expect(wrapper.get('[data-testid="diversification-suggestion"]').text())
      .toContain('You hold none; the S&P 500 holds 12.3%. Forward P/E is 15.4, 19% below the index.')
    expect(wrapper.get('[data-testid="market-valuation"]').text()).toContain('2.3 times its long-run average of about 17')
    expect(wrapper.findAll('[data-testid="sector-row"]')).toHaveLength(2)
  })

  it('renders sector weights without P/E or Shiller data', async () => {
    await render(response({
      status: 'no_benchmark', concentration: null, suggestions: [], shiller_pe: null,
      sectors: [sector('Energy', 100, null, { forward_pe: null, trailing_pe: null, pe_vs_market_percent: null, valuation: 'unknown' })],
      market: { forward_pe: null, trailing_pe: null, as_of: null }
    }))
    expect(wrapper.text()).toContain('S&P 500 sector data is unavailable right now')
    expect(wrapper.text()).toContain('The Shiller P/E is unavailable right now.')
    expect(wrapper.get('[data-testid="sector-row"]').text()).toContain('100.0%')
  })

  it('polls while background data loads, then stops', async () => {
    vi.useFakeTimers()
    await render(response({ updating: { valuations: true, symbols: 0, prices: 0 } }), response())
    await vi.advanceTimersByTimeAsync(4000)
    expect(store.fetchDiversification).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20000)
    expect(store.fetchDiversification).toHaveBeenCalledTimes(2)
  })

  it('reloads for the selected account and ignores a late reply for the old one', async () => {
    let finishFirst
    store.fetchDiversification.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
    wrapper = mount(DiversificationPanel)
    store.fetchDiversification.mockResolvedValueOnce(response({ status: 'empty' }))
    selectedAccount.value = 'IRA'
    await nextTick()
    await flushPromises()
    finishFirst(response())
    await flushPromises()
    expect(store.fetchDiversification).toHaveBeenLastCalledWith({ accounts: 'IRA' })
    expect(wrapper.text()).toContain('No holdings yet')
  })

  it('saves a sector for a holding that has none', async () => {
    await render(response(), response({ excluded: [] }))
    store.updateHolding.mockResolvedValue({})
    await pick(wrapper, undefined, 'Financials')
    await flushPromises()
    expect(store.updateHolding).toHaveBeenCalledWith('h1', { sector: 'Financials' })
    expect(wrapper.find('[data-testid="excluded-holdings"]').exists()).toBe(false)
  })

  it('lets a sector set by hand be cleared', async () => {
    const overrides = [{ symbol: 'UBER', holding_id: 'h2', sector: 'Information Technology' }]
    await render(response({ excluded: [], overrides }), response({ excluded: [] }))
    store.updateHolding.mockResolvedValue({})
    await pick(wrapper, undefined, '')
    await flushPromises()
    expect(store.updateHolding).toHaveBeenCalledWith('h2', { sector: '' })
    expect(wrapper.find('[data-testid="sector-overrides"]').exists()).toBe(false)
  })

  it('names missing prices as the cause when they are', async () => {
    await render(response({
      status: 'low_coverage', concentration: null, suggestions: [], coverage_percent: 20,
      excluded: [{ symbol: 'WMT', holding_id: 'h1', reason: 'unpriced', portfolio_percent: 80 }]
    }))
    expect(wrapper.text()).toContain('Prices are missing for much of your portfolio')
  })

  it('offers a retry when loading fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store.fetchDiversification.mockRejectedValueOnce(new Error('500'))
    await render()
    store.fetchDiversification.mockResolvedValueOnce(response())
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Your Sectors and Their P/E Ratios')
  })
})
