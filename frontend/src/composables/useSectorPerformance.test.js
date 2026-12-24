import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { useSectorPerformance } from './useSectorPerformance'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
const pending = { data: { totalSymbols: 2, uncategorizedSymbols: 1, processedSymbols: 1 } }
let scope
beforeEach(() => {
  scope = effectScope()
  vi.useFakeTimers()
  api.get.mockReset().mockResolvedValue(pending)
})
afterEach(() => {
  scope.stop()
  vi.useRealTimers()
})

it('preserves filters on refresh and discards late results after an account switch', async () => {
  const params = ref({ accounts: 'A', tags: 'breakout', symbol: 'ABC' })
  const view = scope.run(() => useSectorPerformance(params))
  await vi.advanceTimersByTimeAsync(0)
  let finish
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await vi.advanceTimersByTimeAsync(45000)
  expect(api.get).toHaveBeenCalledTimes(2)
  const [url, options] = api.get.mock.calls[1]
  expect(url).toBe('/analytics/sectors/refresh')
  expect(options.params).toEqual(params.value)
  params.value = { accounts: 'B' }
  await nextTick()
  expect(options.signal.aborted).toBe(true)
  finish({ data: { sectors: ['old account'] } })
  await vi.advanceTimersByTimeAsync(0)
  expect(view.allSectorData.value).toEqual([])
  expect(view.categorizationProgress.value.percentage).toBe(50)
})

it('pauses on a rate limit and stops polling after a successful manual refresh', async () => {
  const view = scope.run(() => useSectorPerformance(ref({})))
  api.get.mockRejectedValueOnce({ response: { status: 429 } })
  await vi.advanceTimersByTimeAsync(60000)
  expect(view.paused.value).toBe(true)
  expect(api.get).toHaveBeenCalledTimes(2)
  api.get.mockResolvedValueOnce({ data: { totalSymbols: 2, processedSymbols: 2, uncategorizedSymbols: 0 } })
  await view.refreshSectorData()
  expect(view.showCompletionMessage.value).toBe(true)
  await vi.advanceTimersByTimeAsync(60000)
  expect(view.showCompletionMessage.value).toBe(false)
  expect(api.get).toHaveBeenCalledTimes(3)
})
