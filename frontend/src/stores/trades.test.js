// Issue #350: the dashboard syncs shared filters into this store as arrays.
// Requests must serialize them as comma-separated strings — axios would send
// repeated tags[]= params that the backend coerces to '' (filter silently
// dropped) or [''] (matches nothing).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn()
  }
}))

vi.mock('@/services/api', () => ({
  default: api
}))

async function loadStore() {
  vi.resetModules()
  const { useTradesStore } = await import('./trades')
  return useTradesStore()
}

describe('trades store request params', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.get.mockReset()
    api.post.mockReset()
    api.patch.mockReset()
    localStorage.clear()
  })

  it('sorts the complete result set through API params while retaining filters and pagination', async () => {
    const store = await loadStore()
    store.setFilters({ symbol: 'AAPL', tags: ['earnings'] })
    store.setPage(3)
    store.setSort('pnl', 'asc')
    expect(store.pagination.page).toBe(1)
    api.get.mockResolvedValue({ data: { trades: [], total: 100 } })
    await store.fetchTrades({ suppressAnalytics: true, skipCountFetch: true })
    expect(api.get.mock.calls.find(([url]) => url === '/trades')[1].params).toMatchObject({
      symbol: 'AAPL',
      tags: 'earnings',
      sortBy: 'pnl',
      sortOrder: 'asc',
      offset: 0
    })
    api.get.mockClear()
    store.setPage(2)
    await store.fetchTrades({ suppressAnalytics: true, skipCountFetch: true })
    expect(api.get.mock.calls.find(([url]) => url === '/trades')[1].params).toMatchObject({
      sortBy: 'pnl',
      sortOrder: 'asc',
      offset: 50
    })
    api.get.mockClear()
    await store.fetchAnalytics()
    expect(api.get.mock.calls[0][1].params.sortBy).toBeUndefined()
  })
  it('serializes array filters as comma-separated strings', async () => {
    const store = await loadStore()
    store.setFilters({
      tags: ['earnings', 'gap'],
      strategies: ['breakout'],
      daysOfWeek: [1, 5]
    })

    api.get.mockResolvedValue({ data: {} })
    await store.fetchAnalytics()

    const [, config] = api.get.mock.calls[0]
    expect(config.params.tags).toBe('earnings,gap')
    expect(config.params.strategies).toBe('breakout')
    expect(config.params.daysOfWeek).toBe('1,5')
    for (const value of Object.values(config.params)) {
      expect(Array.isArray(value)).toBe(false)
    }
  })

  it('drops empty array filters from request params', async () => {
    const store = await loadStore()
    store.setFilters({ tags: [], strategies: ['breakout'] })

    api.get.mockResolvedValue({ data: {} })
    await store.fetchAnalytics()

    const [, config] = api.get.mock.calls[0]
    expect('tags' in config.params).toBe(false)
    expect(config.params.strategies).toBe('breakout')
  })

  it('sends the account mode on import so None can mean no account', async () => {
    const store = await loadStore()
    api.post.mockResolvedValue({ data: { importId: 'imp-1' } })
    const file = new File(['a,b'], 'trades.csv', { type: 'text/csv' })

    await store.importTrades(file, 'sierrachart', null, null, null, { account_mode: 'none' })

    const [url, formData] = api.post.mock.calls[0]
    expect(url).toBe('/trades/import')
    expect(formData.get('account_mode')).toBe('none')
  })

  it('bulk updates metadata and refreshes trades and analytics', async () => {
    const store = await loadStore()
    api.patch.mockResolvedValue({ data: { updated_trade_count: 2 } })
    api.get.mockResolvedValue({ data: { trades: [], summary: {} } })

    const result = await store.bulkUpdateMetadata(['trade-1', 'trade-2'], { setup: null, strategy: 'Breakout' })

    expect(api.patch).toHaveBeenCalledWith('/trades/bulk', {
      trade_ids: ['trade-1', 'trade-2'],
      updates: { setup: null, strategy: 'Breakout' }
    })
    expect(api.get.mock.calls.filter(([url]) => url === '/trades')).toHaveLength(1)
    expect(api.get.mock.calls.filter(([url]) => url === '/trades/analytics')).toHaveLength(1)
    // A synchronous count is requested so page clamping is reliable, and internal
    // store flags must never leak into query params
    const tradesCall = api.get.mock.calls.find(([url]) => url === '/trades')
    expect(tradesCall[1].params.skipCount).toBe('false')
    expect('suppressAnalytics' in tradesCall[1].params).toBe(false)
    expect(result).toEqual({ updated_trade_count: 2, refresh_failed: false })
  })

  it('bulk updates metadata using the current filters on refresh', async () => {
    const store = await loadStore()
    store.setFilters({ accounts: 'ACC-1', strategy: 'Momentum', tags: ['gap'] })
    api.patch.mockResolvedValue({ data: { updated_trade_count: 1 } })
    api.get.mockResolvedValue({ data: { trades: [], total: 0, summary: {} } })

    await store.bulkUpdateMetadata(['trade-1'], { account_identifier: null })

    const tradesCall = api.get.mock.calls.find(([url]) => url === '/trades')
    expect(tradesCall[1].params.accounts).toBe('ACC-1')
    expect(tradesCall[1].params.strategy).toBe('Momentum')
    expect(tradesCall[1].params.tags).toBe('gap')
    // Filters survive the bulk edit untouched
    expect(store.filters.accounts).toBe('ACC-1')
    expect(store.filters.strategy).toBe('Momentum')
  })

  it('refreshes an open currentTrade when it was part of the bulk edit', async () => {
    const store = await loadStore()
    store.currentTrade = { id: 'trade-1' }
    api.patch.mockResolvedValue({ data: { updated_trade_count: 1 } })
    api.get.mockImplementation(url => Promise.resolve({
      data: url === '/trades/trade-1' ? { trade: { id: 'trade-1', setup: null } } : { data: [] }
    }))

    await store.bulkUpdateMetadata(['trade-1'], { setup: null })

    expect(api.get.mock.calls.some(([url]) => url === '/trades/trade-1')).toBe(true)
    expect(store.currentTrade.setup).toBeNull()
  })

  it('distinguishes a failed refresh from a failed mutation', async () => {
    const store = await loadStore()
    api.patch.mockResolvedValue({ data: { updated_trade_count: 2 } })
    api.get.mockImplementation(url => {
      if (url === '/trades') return Promise.reject(new Error('network down'))
      return Promise.resolve({ data: { summary: {} } })
    })

    const result = await store.bulkUpdateMetadata(['trade-1', 'trade-2'], { strategy: 'Momentum' })

    // Resolves rather than rejects — the edit itself succeeded
    expect(result).toEqual({ updated_trade_count: 2, refresh_failed: true })
  })

  it('offers a refresh retry that never re-submits the edit', async () => {
    const store = await loadStore()
    api.patch.mockResolvedValue({ data: { updated_trade_count: 2 } })
    let tradeListFetches = 0
    api.get.mockImplementation(url => {
      if (url === '/trades') {
        tradeListFetches += 1
        if (tradeListFetches === 1) return Promise.reject(new Error('network down'))
        return Promise.resolve({ data: { trades: [], total: 0 } })
      }
      return Promise.resolve({ data: { summary: {} } })
    })

    const result = await store.bulkUpdateMetadata(['trade-1', 'trade-2'], { strategy: 'Momentum' })
    expect(result.refresh_failed).toBe(true)

    await store.refreshAfterBulkUpdate(['trade-1', 'trade-2'])

    // The edit is not submitted again
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(api.get.mock.calls.filter(([url]) => url === '/trades')).toHaveLength(2)
  })

  it('loads the last valid page when the current page becomes invalid', async () => {
    const store = await loadStore()
    store.setPage(2)
    api.patch.mockResolvedValue({ data: { updated_trade_count: 2 } })
    // Every fetch reports only 30 matching trades (single page)
    api.get.mockResolvedValue({ data: { trades: [], total: 30, summary: {} } })

    await store.bulkUpdateMetadata(['trade-1', 'trade-2'], { account_identifier: 'ACC-1' })

    expect(store.pagination.page).toBe(1)
    const tradesCalls = api.get.mock.calls.filter(([url]) => url === '/trades')
    expect(tradesCalls).toHaveLength(2)
    expect(tradesCalls[0][1].params.offset).toBe(50)
    expect(tradesCalls[1][1].params.offset).toBe(0)
  })

  it('reports a failed mutation as an error', async () => {
    const store = await loadStore()
    api.patch.mockRejectedValue({ response: { data: { error: 'One or more selected trades were not found' } } })

    await expect(store.bulkUpdateMetadata(['trade-1'], { setup: 'Gap' }))
      .rejects.toMatchObject({ response: { data: { error: 'One or more selected trades were not found' } } })

    expect(store.error).toBe('One or more selected trades were not found')
    // No refreshes after a failed mutation
    expect(api.get).not.toHaveBeenCalled()
  })
  it('sends import choices together with the broker report timezone', async () => {
    const store = await loadStore()
    const file = new File(['Symbol,Date/Time'], 'ibkr.csv', { type: 'text/csv' })
    api.post.mockResolvedValue({ data: { importId: 'import-1' } })

    await store.importTrades(file, 'ibkr', null, null, null, {
      strategy_mode: 'preserve', account_mode: 'preserve', include_notes: false
    }, 'America/New_York')

    const [, formData] = api.post.mock.calls[0]
    expect(formData.get('account_mode')).toBe('preserve')
    expect(formData.get('strategy_mode')).toBe('preserve')
    expect(formData.get('include_notes')).toBe('false')
    expect(formData.get('source_timezone')).toBe('America/New_York')
  })
})

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('trades store independent query requests', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.get.mockReset()
    localStorage.clear()
  })

  it.each(['sort', 'page'])('finishes analytics and count when %s replaces pending first rows', async action => {
    const store = await loadStore()
    const rows = deferred(), sortedRows = deferred(), summary = deferred(), count = deferred()
    let rowCalls = 0
    api.get.mockImplementation((url, config) => {
      if (url === '/trades/analytics') return summary.promise
      if (url === '/trades/count') return count.promise
      if (++rowCalls === 1) {
        // Match axios cancellation: the replaced first-page request returns null
        // through requestManager before the aggregate requests complete.
        config.cancelToken.promise.then(rows.reject)
        return rows.promise
      }
      return sortedRows.promise
    })
    store.setFilters({ symbol: 'AAPL' })
    const first = store.fetchTrades()
    if (action === 'sort') store.setSort('pnl', 'desc')
    else store.setPage(2)
    const replacement = store.fetchTrades({ suppressAnalytics: true, skipCountFetch: true })
    await first
    expect(store.loading).toBe(true)
    expect(store.analyticsLoading).toBe(true)
    summary.resolve({ data: { summary: { totalPnL: 123 } } })
    count.resolve({ data: { total: 101, totalPages: 3 } })
    await flushPromises()
    expect(store.analytics.summary.totalPnL).toBe(123)
    expect(store.pagination.total).toBe(101)
    expect(store.pagination.totalPages).toBe(3)
    expect(store.analyticsLoading).toBe(false)
    expect(store.loading).toBe(true)
    sortedRows.resolve({ data: { trades: [{ id: 'sorted' }], total: null } })
    await replacement
    expect(store.trades).toEqual([{ id: 'sorted' }])
    expect(store.loading).toBe(false)
    expect(store.error).toBeNull()
    for (const endpoint of ['/trades/analytics', '/trades/count']) {
      const calls = api.get.mock.calls.filter(([url]) => url === endpoint)
      expect(calls).toHaveLength(1)
      expect(calls[0][1].params).toMatchObject({ symbol: 'AAPL' })
      expect(calls[0][1].params.sortBy).toBeUndefined()
      expect(calls[0][1].params.offset).toBeUndefined()
    }
  })

  it('ignores stale rows, analytics and count after a new filtered query', async () => {
    const store = await loadStore()
    const oldRows = deferred(), oldSummary = deferred(), oldCount = deferred()
    const newSummary = deferred()
    api.get.mockImplementation((url, config) => {
      if (config.params.symbol === 'OLD') {
        return ({ '/trades': oldRows, '/trades/analytics': oldSummary, '/trades/count': oldCount })[url].promise
      }
      if (url === '/trades/analytics') return newSummary.promise
      return Promise.resolve({ data: url === '/trades/count'
        ? { total: 2, totalPages: 1 }
        : { trades: [{ id: 'new' }], total: null } })
    })
    store.setFilters({ symbol: 'OLD' })
    const old = store.fetchTrades()
    store.setFilters({ symbol: 'NEW' })
    await store.fetchTrades()
    oldRows.resolve({ data: { trades: [{ id: 'old' }], total: 99 } })
    oldSummary.resolve({ data: { summary: { totalPnL: 999 } } })
    oldCount.resolve({ data: { total: 99, totalPages: 2 } })
    await old
    await flushPromises()
    expect(store.trades).toEqual([{ id: 'new' }])
    expect(store.pagination.total).toBe(2)
    expect(store.analytics).toBeNull()
    expect(store.analyticsLoading).toBe(true)
    newSummary.resolve({ data: { summary: { totalPnL: 12 } } })
    await flushPromises()
    expect(store.analytics.summary.totalPnL).toBe(12)
    expect(store.analyticsLoading).toBe(false)
  })

  it('keeps analytics and rows usable when the count request fails', async () => {
    const store = await loadStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    api.get.mockImplementation(url => {
      if (url === '/trades/count') return Promise.reject(new Error('count unavailable'))
      return Promise.resolve({ data: url === '/trades/analytics'
        ? { summary: { totalPnL: 12 } }
        : { trades: [{ id: 'current' }], total: null } })
    })
    try {
      await store.fetchTrades()
      await flushPromises()
      expect(store.analytics.summary.totalPnL).toBe(12)
      expect(store.analyticsLoading).toBe(false)
      expect(store.trades).toEqual([{ id: 'current' }])
      expect(store.error).toBeNull()
      expect(warn).toHaveBeenCalledWith('Failed to fetch trade count:', expect.any(Error))
    } finally {
      warn.mockRestore()
    }
  })

  it('finishes aggregate work after row errors and clears the analytics indicator on failure', async () => {
    const store = await loadStore()
    const summary = deferred(), count = deferred()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    api.get.mockImplementation(url => {
      if (url === '/trades/analytics') return summary.promise
      if (url === '/trades/count') return count.promise
      return Promise.reject(new Error('rows unavailable'))
    })
    try {
      await expect(store.fetchTrades()).rejects.toThrow('rows unavailable')
      expect(store.error).toBe('Failed to fetch trades')
      expect(store.loading).toBe(false)
      expect(store.analyticsLoading).toBe(true)
      count.resolve({ data: { total: 8, totalPages: 1 } })
      summary.reject(new Error('analytics unavailable'))
      await flushPromises()
      expect(store.pagination.total).toBe(8)
      expect(store.analyticsLoading).toBe(false)
      expect(warn).toHaveBeenCalledWith('Failed to fetch analytics:', expect.any(Error))
    } finally {
      warn.mockRestore()
    }
  })
})
