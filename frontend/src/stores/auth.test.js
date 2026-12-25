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

  it('isolates synced preferences across an expired session and signup', async () => {
    const { useAuthStore } = await import('./auth')
    const store = useAuthStore()
    api.get.mockResolvedValueOnce({ data: { user: { id: 1 }, settings: { ui_preferences: {
      diaryView: 'templates', strategyOrder: ['private'], passkey_prompt_dismissed: true
    } } } })
    await store.checkAuth()
    expect(localStorage.getItem('diaryView')).toBe('templates')
    api.get.mockRejectedValueOnce({ response: { status: 401 } })
    await store.checkAuth()
    api.post.mockResolvedValueOnce({ data: { token: 'new' } })
    api.get.mockResolvedValueOnce({ data: { user: { id: 2 }, settings: { ui_preferences: { diaryView: 'list' } } } })
    await store.register({})
    expect(store.signupSession).toBe(true)
    expect(localStorage.getItem('strategyOrder')).toBeNull()
    expect(localStorage.getItem('passkey_prompt_dismissed')).toBeNull()
    expect(localStorage.getItem('diaryView')).toBe('list')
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

  it.each([
    [{ status: 400, data: { error: 'Validation Error', fields: [{ field: 'password', type: 'string.min' }] } }, 'Your password must contain at least 8 characters.'],
    [{ status: 400, data: { error: 'Validation Error', fields: [{ field: 'email', type: 'string.email' }] } }, 'Enter a valid email address, such as name@example.com.'],
    [{ status: 400, data: { error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details: [{ field: 'password', type: 'string.min' }] } } }, 'Your password must contain at least 8 characters.'],
    [{ status: 400, data: { error: 'Validation Error', details: 'Choose a valid username.' } }, 'Choose a valid username.'],
    [{ status: 409, data: { error: 'Email already registered' } }, 'An account with this email already exists. Sign in or reset your password.'],
    [{ status: 409, data: { error: 'Username already taken' } }, 'This username is already taken. Choose a different username.'],
    [{ status: 403, data: { error: 'User registration is currently disabled. Please contact an administrator.' } }, 'User registration is currently disabled. Please contact an administrator.'],
    [{ status: 429, headers: { 'retry-after': '61' }, data: { error: 'Too many requests' } }, 'Too many sign-in or signup attempts. Please try again in 2 minutes.'],
    [{ status: 429, data: { retryAfter: 900 } }, 'Too many sign-in or signup attempts. Please try again in 15 minutes.'],
    [{ status: 429, data: { retryAfter: 30 } }, 'Too many sign-in or signup attempts. Please try again in 1 minute.'],
    [{ status: 429, data: { error: 'Too many requests' } }, 'Too many sign-in or signup attempts. Please wait a few minutes before trying again.'],
    [{ status: 500, data: { error: 'Internal Server Error', message: 'private database details' } }, 'TradeTally couldn’t complete your signup right now. Please try again in a few minutes.'],
    [undefined, 'We couldn’t reach TradeTally. Check your internet connection and try again.']
  ])('explains signup failure %j and gives the user a next step', async (response, expectedMessage) => {
    const { useAuthStore } = await import('./auth')
    const failure = { response }
    api.post.mockRejectedValueOnce(failure)
    const store = useAuthStore()

    await expect(store.register({ email: 'trader@example.com', password: 'short' })).rejects.toBe(failure)

    expect(store.error).toBe(expectedMessage)
    expect(store.loading).toBe(false)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('explains that the account exists if signing in fails after successful signup', async () => {
    const { useAuthStore } = await import('./auth')
    api.post.mockResolvedValueOnce({ data: { token: 'signup-token' } })
    const failure = { response: { status: 503 } }
    api.get.mockRejectedValueOnce(failure)
    const store = useAuthStore()

    await expect(store.register({ email: 'trader@example.com', password: 'password123' })).rejects.toBe(failure)

    expect(store.error).toBe('Your account was created, but we couldn’t finish signing you in. Please go to sign in to continue.')
    expect(store.loading).toBe(false)
  })

  it('signs in and navigates to the dashboard after successful signup', async () => {
    const { useAuthStore } = await import('./auth')
    api.post.mockResolvedValueOnce({ data: { token: 'signup-token', is_first_login: true } })
    api.get.mockResolvedValueOnce({ data: { user: { id: 42, email: 'trader@example.com' }, settings: { ui_preferences: {} } } })
    const store = useAuthStore()

    await store.register({ email: 'trader@example.com', password: 'password123' })

    expect(store.isAuthenticated).toBe(true)
    expect(store.pendingOnboarding).toBe(true)
    expect(store.error).toBe(null)
    expect(router.push).toHaveBeenCalledWith({ name: 'dashboard' })
  })

  it('sends the browser timezone with registration', async () => {
    const { useAuthStore } = await import('./auth')
    const resolvedOptions = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'America/Chicago' })
    api.post.mockResolvedValueOnce({ data: { requiresApproval: true } })
    const store = useAuthStore()

    await store.register({ email: 'trader@example.com', password: 'password123' })
    resolvedOptions.mockRestore()

    expect(api.post).toHaveBeenCalledWith('/auth/register', {
      email: 'trader@example.com',
      password: 'password123',
      timezone: 'America/Chicago'
    })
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
  it('warns instead of claiming sign-out when the server is unreachable', async () => {
    const { useAuthStore } = await import('./auth')
    const store = useAuthStore()
    store.user = { id: 'first' }
    api.post.mockRejectedValueOnce(new Error('offline'))
    const { useNotification } = await import('@/composables/useNotification')
    const { modalAlert, clearModalAlert } = useNotification()
    try {
      await store.logout()
      expect(modalAlert.value.title).toContain('Sign-out')
      expect(store.user.id).toBe('first')
      expect(setLoggedOut).toHaveBeenLastCalledWith(false)
    } finally {
      clearModalAlert()
    }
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

    const replace = vi.fn()
    vi.stubGlobal('location', { replace })
    try {
      await store.logout()
    } finally {
      vi.unstubAllGlobals()
    }

    expect(api.post).toHaveBeenCalledWith('/auth/logout')
    expect(replace).toHaveBeenCalledWith('/login')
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
