import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { useBackgroundTask } from './useBackgroundTask'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))

const onDone = vi.fn(), onFailed = vi.fn()
function page(options = {}) {
  let task
  const wrapper = mount({ setup() { task = useBackgroundTask('edge_report', { onDone, onFailed, ...options }); return () => null } })
  return { ...task, leave: () => wrapper.unmount() }
}
const row = fields => ({ data: { task: { run_id: 'r1', status: 'running', input: null, response_status: null, response_body: null, ...fields } } })
const done = body => row({ status: 'done', response_status: 200, response_body: body })
const accepted = { data: { background: true, run_id: 'r1', already_running: false } }
const later = ms => vi.advanceTimersByTimeAsync(ms)

describe('useBackgroundTask', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    api.delete.mockResolvedValue({})
  })
  afterEach(() => vi.useRealTimers())

  it('starts the work and waits for as long as the server says it is running', async () => {
    api.post.mockResolvedValue(accepted)
    api.get.mockResolvedValue(row())
    const task = page()
    task.start('/edge-reports/generate', { a: 1 }, { subject: 's' })
    expect(task.running.value).toBe(true)
    await later(20 * 60 * 1000)
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/edge-reports/generate', { a: 1 }, { params: { background: true, subject: 's' } })
    expect(task.running.value).toBe(true)
    // The API allows 1000 requests in 15 minutes for the whole app.
    expect(api.get.mock.calls.length).toBeLessThan(100)

    api.get.mockResolvedValue(done({ report: 1 }))
    await later(15000)
    expect(onDone).toHaveBeenCalledExactlyOnceWith({ report: 1 }, { resumed: false, input: null })
    expect(task.running.value).toBe(false)
    expect(api.delete).toHaveBeenCalledWith('/background-tasks/r1')
  })

  it('leaves the outcome for the next visit when the page is closed', async () => {
    api.post.mockResolvedValue(accepted)
    api.get.mockResolvedValue(row())
    const first = page()
    first.start('/x')
    await later(2000)
    first.leave()
    api.get.mockClear()
    await later(60000)
    expect(api.get).not.toHaveBeenCalled()

    api.get.mockResolvedValueOnce(row({ input: 'Typed' })).mockResolvedValue(done({ report: 1 }))
    const second = page()
    second.resume()
    await flushPromises()
    expect(second.running.value).toBe(true)
    expect(second.input.value).toBe('Typed')
    await later(1000)
    expect(onDone).toHaveBeenCalledExactlyOnceWith({ report: 1 }, { resumed: true, input: null })
  })

  it('shows a failure in the shape of an API error, once', async () => {
    api.get.mockResolvedValue(row({ status: 'failed', response_status: 402, response_body: { code: 'INSUFFICIENT_CREDITS' } }))
    await page().resume()
    expect(onFailed.mock.calls[0][0].response).toEqual({ status: 402, data: { code: 'INSUFFICIENT_CREDITS' } })
    expect(api.delete).toHaveBeenCalledWith('/background-tasks/r1')
  })

  it('keeps a result that is stored nowhere else until it is used', async () => {
    api.get.mockResolvedValue(done({ rules: {} }))
    const task = page({ keep: true })
    await task.resume()
    expect(onDone).toHaveBeenCalledOnce()
    expect(api.delete).not.toHaveBeenCalled()
    task.clear()
    task.clear()
    expect(api.delete).toHaveBeenCalledExactlyOnceWith('/background-tasks/r1')
  })

  it('rides out a lost connection, both while asking and while starting', async () => {
    api.post.mockRejectedValue(new Error('Network Error'))
    api.get.mockResolvedValueOnce(row()).mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(done({ ok: 1 }))
    const task = page()
    task.start('/x')
    await later(5000)
    expect(onDone).toHaveBeenCalledOnce()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('reports a request the server refused', async () => {
    const refusal = { response: { status: 429, data: {} } }
    api.post.mockRejectedValue(refusal)
    const task = page()
    await task.start('/x')
    expect(onFailed).toHaveBeenCalledWith(refusal, { resumed: false, input: null })
    expect(task.running.value).toBe(false)
  })

  it('stops following one subject when the page moves to another', async () => {
    api.post.mockResolvedValue(accepted)
    api.get.mockResolvedValue(row())
    const task = page()
    task.start('/x', {}, { subject: 'a' })
    await flushPromises()
    api.get.mockResolvedValue({ data: { task: null } })
    await task.resume('b')
    expect(task.running.value).toBe(false)
    await later(60000)
    expect(onDone).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('takes the answer itself from a server without background work', async () => {
    api.post.mockResolvedValue({ data: { report: 1 } })
    await page().start('/x')
    expect(onDone).toHaveBeenCalledWith({ report: 1 }, { resumed: false, input: null })
  })
})
