import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { api, setSessionAuthToken, setLoggedOut, router } = vi.hoisted(() => ({
  api: {
    defaults: {
      headers: {
        common: {}
      }
    },
    get: vi.fn(),
    post: vi.fn()
  },
  setSessionAuthToken: vi.fn(),
  setLoggedOut: vi.fn(),
  router: {
    push: vi.fn()
  }
}))

vi.mock('@/services/api', () => ({
  default: api,
  setSessionAuthToken,
  setLoggedOut
}))

vi.mock('@/router', () => ({
  default: router
}))

describe('auth store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.defaults.headers.common = {}
    api.get.mockReset()
    api.post.mockReset()
    setSessionAuthToken.mockReset()
    setLoggedOut.mockReset()
    router.push.mockReset()
    localStorage.clear()
  })

  it('logs in, stores token, fetches the user, and navigates to the return URL', async () => {
    const { useAuthStore } = await import('./auth')
    api.post.mockResolvedValueOnce({
      data: {
        token: 'token-123',
        is_first_login: true
      }
    })
    api.get.mockResolvedValueOnce({
      data: {
        user: {
          id: 42,
          email: 'trader@example.com',
          onboarding_completed: false,
          onboarding_step: 2
        },
        settings: {
          public_profile: true,
          email_notifications: false
        }
      }
    })

    const store = useAuthStore()
    const result = await store.login({ email: 'trader@example.com', password: 'secret' }, '%2Fdashboard%3Ftab%3Dstats')

    expect(result.token).toBe('token-123')
    expect(store.token).toBe('token-123')
    expect(store.user.email).toBe('trader@example.com')
    expect(store.user.settings.publicProfile).toBe(true)
    expect(store.pendingOnboarding).toBe(true)
    expect(router.push).toHaveBeenCalledWith('/dashboard?tab=stats')
  })

  it('throws the 2FA flow error without setting a generic login error', async () => {
    const { useAuthStore } = await import('./auth')
    api.post.mockResolvedValueOnce({
      data: {
        requires2FA: true,
        tempToken: 'temp-token',
        message: 'Enter your code'
      }
    })

    const store = useAuthStore()
    await expect(store.login({ email: 'trader@example.com', password: 'secret' })).rejects.toMatchObject({
      requires2FA: true,
      tempToken: 'temp-token'
    })

    expect(store.error).toBe(null)
    expect(localStorage.getItem('token')).toBe(null)
  })

  it('throws the approval flow error and exposes the server message', async () => {
    const { useAuthStore } = await import('./auth')
    api.post.mockResolvedValueOnce({
      data: {
        requiresApproval: true,
        email: 'pending@example.com',
        error: 'Admin approval required'
      }
    })

    const store = useAuthStore()
    await expect(store.login({ email: 'pending@example.com', password: 'secret' })).rejects.toMatchObject({
      requiresApproval: true,
      email: 'pending@example.com'
    })

    expect(store.error).toBe('Admin approval required')
    expect(localStorage.getItem('token')).toBe(null)
  })

  it('checkAuth probes /auth/me and restores the session when the csrf hint is absent', async () => {
    // No csrf_token cookie in jsdom → store.token starts null. The HttpOnly
    // session cookie may still be valid, so checkAuth must still hit /auth/me.
    const { useAuthStore } = await import('./auth')
    api.get.mockResolvedValueOnce({
      data: {
        user: { id: 7, email: 'restored@example.com', onboarding_completed: true },
        settings: {}
      }
    })

    const store = useAuthStore()
    expect(store.isAuthenticated).toBe(false)

    await store.checkAuth()

    expect(api.get).toHaveBeenCalledWith('/auth/me', expect.objectContaining({ skipAuthRedirect: true }))
    expect(store.isAuthenticated).toBe(true)
    expect(store.user.email).toBe('restored@example.com')
  })

  it('checkAuth stays logged out when /auth/me returns 401', async () => {
    const { useAuthStore } = await import('./auth')
    api.get.mockRejectedValueOnce({ response: { status: 401 } })

    const store = useAuthStore()
    await store.checkAuth()

    expect(api.get).toHaveBeenCalled()
    expect(store.isAuthenticated).toBe(false)
    expect(store.user).toBe(null)
  })
  it('marks the session ended before calling logout so its 401 cannot hard-redirect', async () => {
    // Deleting an account ends the session first, so /auth/logout answers 401.
    api.post.mockImplementationOnce(() => {
      expect(setLoggedOut).toHaveBeenLastCalledWith(true)
      return Promise.reject({ response: { status: 401 } })
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { useAuthStore } = await import('./auth')
    const store = useAuthStore()

    await store.logout()

    expect(api.post).toHaveBeenCalledWith('/auth/logout')
    expect(router.push).toHaveBeenCalledWith({ name: 'login' })
  })

  it('clears the logged-out mark when a session starts again', async () => {
    api.post.mockResolvedValueOnce({ data: { token: 'jwt-token' } })
    api.get.mockResolvedValueOnce({ data: { user: { id: 'user-1' } } })
    api.get.mockResolvedValue({ data: {} })
    const { useAuthStore } = await import('./auth')
    const store = useAuthStore()

    await store.login({ email: 'a@b.c', password: 'pw' })

    expect(setLoggedOut).toHaveBeenCalledWith(false)
  })
})
