import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/api', () => ({ default: api }))

import { useInvestmentsStore } from './investments'

const thesis = fields => ({ symbol: 'NOW', is_contract: false, reason: 'AI', status: null, checked_at: null, checking: false, ...fields })
const list = item => ({ data: { theses: [item], ai: {} } })

describe('reason checks that outlast the request', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    api.get.mockReset()
    api.post.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('keeps waiting after the browser gives up, then shows the result', async () => {
    const store = useInvestmentsStore()
    api.post.mockRejectedValue({ code: 'ECONNABORTED' })
    api.get.mockResolvedValueOnce(list(thesis({ checking: true })))
      .mockResolvedValueOnce(list(thesis({ status: 'against', checked_at: '2026-12-24' })))
    const check = store.checkPositionThesis({ symbol: 'NOW' })
    await vi.advanceTimersByTimeAsync(3500)
    expect(store.isThesisChecking('NOW')).toBe(true)
    expect(store.getThesisError('NOW')).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    await check
    expect(store.isThesisChecking('NOW')).toBe(false)
    expect(store.getPositionThesis('NOW').status).toBe('against')
    expect(store.getThesisError('NOW')).toBeNull()
  })

  it('says so when the check ended without a result', async () => {
    const store = useInvestmentsStore()
    api.post.mockRejectedValue({ code: 'ERR_NETWORK' })
    api.get.mockResolvedValue(list(thesis()))
    const check = store.checkPositionThesis({ symbol: 'NOW' })
    await vi.advanceTimersByTimeAsync(3500)
    await check
    expect(store.getThesisError('NOW')).toContain('did not finish')
  })

  it('shows the app\'s own answer at once', async () => {
    const store = useInvestmentsStore()
    api.post.mockRejectedValue({ response: { data: { code: 'INSUFFICIENT_CREDITS', error: 'Insufficient AI credits' } } })
    await store.checkPositionThesis({ symbol: 'NOW' })
    expect(store.getThesisError('NOW')).toBe('Insufficient AI credits')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('picks up a running check after a reload', async () => {
    const store = useInvestmentsStore()
    api.get.mockResolvedValueOnce(list(thesis({ checking: true })))
      .mockResolvedValueOnce(list(thesis({ status: 'no_conflict', checked_at: '2026-12-24' })))
    await store.fetchPositionTheses()
    expect(store.isThesisChecking('NOW')).toBe(true)
    await vi.advanceTimersByTimeAsync(3500)
    expect(store.isThesisChecking('NOW')).toBe(false)
    expect(store.getPositionThesis('NOW').status).toBe('no_conflict')
  })
})
