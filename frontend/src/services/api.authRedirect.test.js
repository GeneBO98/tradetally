import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import api, { setLoggedOut } from './api'

const rejected = api.interceptors.response.handlers.find(Boolean).rejected
const originalLocation = window.location

function visit(url) {
  const parsed = new URL(url)
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      href: parsed.href,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      hostname: parsed.hostname
    }
  })
}

const unauthorized = (url = '/trades') => ({ config: { url }, response: { status: 401, data: {} } })

describe('api 401 redirect', () => {
  beforeEach(() => visit('https://tradetally.io/trades?status=open#row-4'))

  afterEach(() => {
    setLoggedOut(false)
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  })

  it('sends an expired session back to the page it was on after login', async () => {
    await expect(rejected(unauthorized())).rejects.toBeTruthy()
    expect(window.location.href).toBe(`/login?redirect=${encodeURIComponent('/trades?status=open#row-4')}`)
  })

  it('uses plain /login from the home page', async () => {
    visit('https://tradetally.io/')
    await expect(rejected(unauthorized())).rejects.toBeTruthy()
    expect(window.location.href).toBe('/login')
  })

  it('does not redirect from the login page', async () => {
    visit('https://tradetally.io/login')
    await expect(rejected(unauthorized('/auth/login'))).rejects.toBeTruthy()
    expect(window.location.href).toBe('https://tradetally.io/login')
  })
  it('stays put while logging out, so the router can finish navigating home', async () => {
    visit('https://tradetally.io/profile')
    setLoggedOut(true)
    await expect(rejected(unauthorized('/auth/logout'))).rejects.toBeTruthy()
    expect(window.location.href).toBe('https://tradetally.io/profile')
  })
})
