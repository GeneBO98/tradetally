import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
vi.mock('@/services/api', () => ({ default: api }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn() })
}))

import { useInvestmentsStore } from '@/stores/investments'
import DCFValuationSection from './DCFValuationSection.vue'

const loadValuation = vi.fn()
const stubs = {
  HistoricalMetricsTable: true,
  SavedValuationsList: true,
  DCFCalculator: { name: 'DCFCalculator', template: '<div />', methods: { loadValuation } }
}

function mountSection(symbol) {
  return mount(DCFValuationSection, { props: { symbol, analysis: { currentPrice: 100 } }, global: { stubs } })
}

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('DCFValuationSection', () => {
  let store

  beforeEach(() => {
    setActivePinia(createPinia())
    store = useInvestmentsStore()
    vi.clearAllMocks()
    api.get.mockImplementation(url => Promise.resolve({
      data: url === '/investments/valuations' ? [] : { symbol: url.split('/').pop() }
    }))
  })

  it('drops the last stock viewed and loads its own figures', async () => {
    store.dcfMetrics = { symbol: 'AAPL' }
    store.dcfResults = { symbol: 'AAPL' }

    const wrapper = mountSection('MSFT')
    expect(store.dcfMetrics).toBeNull()
    expect(store.dcfResults).toBeNull()

    await wrapper.get('h2').trigger('click')
    await flushPromises()
    expect(store.dcfMetrics).toEqual({ symbol: 'MSFT' })
  })

  it.each(['resolves', 'fails'])('ignores a calculation that %s after the stock changes', async outcome => {
    const pending = deferred()
    api.post.mockReturnValue(pending.promise)
    const wrapper = mountSection('AAPL')
    await wrapper.get('h2').trigger('click')
    await flushPromises()
    wrapper.getComponent({ name: 'DCFCalculator' }).vm.$emit('calculate', {})
    expect(store.dcfLoading).toBe(true)

    await wrapper.setProps({ symbol: 'MSFT' })
    await flushPromises()
    if (outcome === 'resolves') pending.resolve({ data: { symbol: 'AAPL' } })
    else pending.reject(new Error('timeout'))
    await flushPromises()

    expect(store.dcfResults).toBeNull()
    expect(store.dcfMetrics).toEqual({ symbol: 'MSFT' })
    expect(store.dcfLoading).toBe(false)
    expect(store.error).toBeNull()
  })

  it('clears the old results when a saved valuation replaces the assumptions', async () => {
    const wrapper = mountSection('AAPL')
    await wrapper.get('h2').trigger('click')
    await flushPromises()
    store.dcfResults = { symbol: 'AAPL' }

    wrapper.getComponent({ name: 'SavedValuationsList' }).vm.$emit('load', { id: 1 })
    expect(store.dcfResults).toBeNull()
    expect(loadValuation).toHaveBeenCalledWith({ id: 1 })
  })
})
