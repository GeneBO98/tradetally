import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createChunkLoadRecovery } from './chunkLoadRecovery'

const chunkError = () => new TypeError('Failed to fetch dynamically imported module: https://tradetally.io/assets/DashboardView-old.js')

describe('chunk load recovery', () => {
  let browser

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-22T10:17:30Z'))
    browser = {
      location: {
        href: 'https://tradetally.io/register',
        origin: 'https://tradetally.io',
        reload: vi.fn(),
        assign: vi.fn()
      },
      navigator: { onLine: true },
      sessionStorage
    }
  })

  it('reloads the current page for a failed async component', () => {
    expect(createChunkLoadRecovery(browser)(chunkError())).toBe(true)
    expect(browser.location.reload).toHaveBeenCalledOnce()
    expect(browser.location.assign).not.toHaveBeenCalled()
  })

  it('keeps the failed destination, query, and hash when leaving registration', () => {
    expect(createChunkLoadRecovery(browser)(chunkError(), '/dashboard?account=1#positions')).toBe(true)
    expect(browser.location.assign).toHaveBeenCalledWith('https://tradetally.io/dashboard?account=1#positions')
  })

  it('handles duplicate router and unhandled rejection reports with one navigation', () => {
    const recover = createChunkLoadRecovery(browser)
    expect(recover(chunkError(), '/dashboard')).toBe(true)
    expect(recover(chunkError())).toBe(true)
    expect(browser.location.assign).toHaveBeenCalledOnce()
    expect(browser.location.reload).not.toHaveBeenCalled()
  })

  it('persists the retry guard across reloads and across different failing routes', () => {
    createChunkLoadRecovery(browser)(chunkError(), '/dashboard')
    const afterReload = createChunkLoadRecovery(browser)
    expect(afterReload(chunkError(), '/trades')).toBe(false)
    expect(browser.location.assign).toHaveBeenCalledOnce()
    expect(browser.location.reload).not.toHaveBeenCalled()
  })

  it('allows recovery for a later deployment after the cooldown', () => {
    createChunkLoadRecovery(browser)(chunkError())
    vi.advanceTimersByTime(60_000)
    expect(createChunkLoadRecovery(browser)(chunkError())).toBe(true)
    expect(browser.location.reload).toHaveBeenCalledTimes(2)
  })

  it.each([
    'error loading dynamically imported module: https://tradetally.io/assets/view.js',
    'Importing a module script failed.',
    'Unable to preload CSS for /assets/DashboardView-old.css'
  ])('recovers from browser or CSS load error: %s', (message) => {
    expect(createChunkLoadRecovery(browser)(new Error(message))).toBe(true)
    expect(browser.location.reload).toHaveBeenCalledOnce()
  })

  it.each([new Error('Failed to fetch'), new TypeError('Cannot read properties of undefined'), new SyntaxError('Unexpected token'), null])('leaves other failures to normal error handling: %s', (error) => {
    expect(createChunkLoadRecovery(browser)(error)).toBe(false)
    expect(browser.location.reload).not.toHaveBeenCalled()
    expect(browser.location.assign).not.toHaveBeenCalled()
  })

  it('does not reload while offline or consume the retry', () => {
    browser.navigator.onLine = false
    const recover = createChunkLoadRecovery(browser)
    expect(recover(chunkError())).toBe(false)
    expect(sessionStorage.length).toBe(0)
    browser.navigator.onLine = true
    expect(recover(chunkError())).toBe(true)
  })

  it.each(['getItem', 'setItem'])('does not risk a reload loop when storage %s is blocked', (method) => {
    vi.spyOn(sessionStorage, method).mockImplementation(() => { throw new Error('Storage blocked') })
    expect(createChunkLoadRecovery(browser)(chunkError())).toBe(false)
    expect(browser.location.reload).not.toHaveBeenCalled()
  })

  it('leaves a navigation failure visible if the browser rejects the reload', () => {
    browser.location.reload.mockImplementation(() => { throw new Error('Navigation blocked') })
    expect(createChunkLoadRecovery(browser)(chunkError())).toBe(false)
  })

  it('rejects external destinations', () => {
    expect(createChunkLoadRecovery(browser)(chunkError(), '//example.com/dashboard')).toBe(false)
    expect(browser.location.assign).not.toHaveBeenCalled()
    expect(sessionStorage.length).toBe(0)
  })

  it('uses the failed router target before the address bar has changed', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/register', component: { template: '<div />' } },
        { path: '/dashboard', component: () => Promise.reject(chunkError()) }
      ]
    })
    const recover = createChunkLoadRecovery(browser)
    router.onError((error, to) => recover(error, router.resolve(to).href))
    await router.push('/register')
    await expect(router.push('/dashboard?account=1#positions')).rejects.toThrow('Failed to fetch dynamically imported module')
    expect(router.currentRoute.value.fullPath).toBe('/register')
    expect(browser.location.assign).toHaveBeenCalledWith('https://tradetally.io/dashboard?account=1#positions')
  })
})
