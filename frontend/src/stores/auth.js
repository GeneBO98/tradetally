import { useNotification } from '@/composables/useNotification'
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '@/services/api'
import { setLoggedOut, setSessionAuthToken } from '@/services/api'
import router from '@/router'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { useAIStore } from '@/stores/ai'
import { useDiaryStore } from '@/stores/diary'
import { registrationErrorMessage } from '@/utils/registrationError'
import { getBrowserTimezone } from '@/utils/browserTimezone'

function hasSessionCookie() {
  if (typeof document === 'undefined') return false
  // Require a non-empty value. An empty csrf_token=' ' cookie can linger if
  // the backend's clearAuthCookies emitted a Set-Cookie without proper expiry,
  // and treating that as "session present" re-triggers the optimistic-auth
  // loop we're trying to avoid.
  return document.cookie.split('; ').some((entry) => {
    if (!entry.startsWith('csrf_token=')) return false
    const value = entry.slice('csrf_token='.length)
    return value.length > 0
  })
}

export const useAuthStore = defineStore('auth', () => {
  const user = ref(null)
  // Cookie-based session: the `token` cookie is HttpOnly so it can't be read here,
  // but the companion `csrf_token` cookie is JS-readable. Use it as a synchronous
  // hint that a session exists so router guards don't bounce us to /login before
  // checkAuth() can verify with /auth/me.
  const token = ref(hasSessionCookie() ? 'cookie-session' : null)
  const loading = ref(false)
  const error = ref(null)
  const registrationConfig = ref(null)
  const signupSession = ref(false)
  const pendingOnboarding = ref(false)
  let registrationConfigPromise = null

  const isAuthenticated = computed(() => !!token.value)
  const showOnboardingModal = computed(() => {
    if (!user.value) return false
    return pendingOnboarding.value || !user.value.onboarding_completed
  })

  // Step-based onboarding (0 = not started, 1-5 = in progress, 6 = completed)
  const onboardingStep = computed(() => {
    if (!user.value) return 0
    return user.value.onboarding_step || 0
  })

  const proOnboardingStep = computed(() => {
    if (!user.value) return 0
    return user.value.pro_onboarding_step || 0
  })

  function markAuthenticated(sessionToken = null) {
    const normalizedToken = sessionToken || 'cookie-session'
    token.value = normalizedToken
    setLoggedOut(false)
    setSessionAuthToken(normalizedToken === 'cookie-session' ? null : normalizedToken)
  }

  function clearAuthState() {
    signupSession.value = false
    pendingOnboarding.value = false
    delete api.defaults.headers.common['X-Expected-User-Id']
    user.value = null
    token.value = null
    setSessionAuthToken(null)
    // Clear the JS-readable csrf_token cookie so the synchronous session hint
    // doesn't keep us in an authenticated-looking state after the real session
    // has been invalidated. Try a few path/domain variants for safety.
    if (typeof document !== 'undefined') {
      const expired = 'csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
      document.cookie = expired
      document.cookie = `${expired}; domain=${window.location.hostname}`
    }
  }

  async function login(credentials, returnUrl = null) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/auth/login', credentials)

      // Check if admin approval is required
      if (response.data.requiresApproval) {
        error.value = response.data.error
        const approvalError = new Error('Admin approval required')
        approvalError.requiresApproval = true
        approvalError.email = response.data.email
        throw approvalError
      }

      // Check if 2FA is required
      if (response.data.requires2FA) {
        const twoFactorError = new Error('Two-factor authentication required')
        twoFactorError.requires2FA = true
        twoFactorError.tempToken = response.data.tempToken
        twoFactorError.message = response.data.message
        throw twoFactorError
      }

      markAuthenticated(response.data.token)

      if (response.data.is_first_login === true) {
        signupSession.value = true
        pendingOnboarding.value = true
      }

      await fetchUser()
      navigateAfterLogin(returnUrl)

      return response.data
    } catch (err) {
      // Don't set error for 2FA or approval - these are normal flows
      if (!err.requires2FA && !err.requiresApproval) {
        error.value = err.response?.data?.error || 'Login failed'
      }
      throw err
    } finally {
      loading.value = false
    }
  }

  function navigateAfterLogin(returnUrl = null) {
    if (returnUrl) {
      try {
        const decoded = decodeURIComponent(returnUrl)
        // Only accept absolute same-origin paths. Reject protocol-relative (//evil),
        // absolute URLs (http://...), and dangerous schemes (javascript:, data:).
        if (/^\/(?!\/)/.test(decoded)) {
          router.push(decoded)
          return
        }
      } catch (_) {
        // fall through to dashboard on malformed URL
      }
    }
    router.push({ name: 'dashboard' })
  }

  async function register(userData) {
    loading.value = true
    error.value = null
    let accountCreated = false

    try {
      // New accounts start in the browser's timezone. The server validates
      // it and falls back to UTC.
      const timezone = userData?.timezone || getBrowserTimezone()
      const payload = timezone ? { ...userData, timezone } : userData
      const response = await api.post('/auth/register', payload)
      accountCreated = true

      // Auto-login: if backend returned a token, sign in immediately
      const { token: authToken } = response.data
      if (authToken) {
        signupSession.value = true
        markAuthenticated(authToken)

        if (response.data.is_first_login) {
          pendingOnboarding.value = true
        }

        await fetchUser()
        navigateAfterLogin(null)
        return response.data
      }

      // No token means approval-pending — return for the view to handle
      return response.data
    } catch (err) {
      error.value = accountCreated
        ? 'Your account was created, but we couldn’t finish signing you in. Please go to sign in to continue.'
        : registrationErrorMessage(err)
      throw err
    } finally {
      loading.value = false
    }
  }

  async function logout() {
    setLoggedOut(true)
    try {
      await api.post('/auth/logout')
    } catch (err) {
      if (err.response?.status !== 401) {
        setLoggedOut(false)
        useNotification().showCriticalError('Sign-out could not be confirmed', 'Please retry before leaving this device.')
        return
      }
    }
    clearAuthState()
    localStorage.removeItem('calendar_year')
    localStorage.removeItem('calendar_expanded_month')
    localStorage.removeItem('calendar_expanded_year')
    // Drop synced UI preferences so the next user on this device starts clean
    // and re-hydrates from their own server values on login.
    try {
      useUiPreferencesStore().reset()
    } catch (_) {
      // store may not exist yet (e.g. logout before login) — ignore.
    }
    // Conversations stay in memory between pages, so they must not outlive the account.
    useAIStore().clearAll()
    useDiaryStore().clearJournalAnalysis()
    // Discard all account-specific stores, including pending requests.
    window.location.replace('/login')
  }

  async function fetchUser(options = {}) {
    const { redirectOnUnauthorized = true, force = false } = options
    if (!token.value && !force) return

    try {
      const response = await api.get('/auth/me', {
        skipAuthRedirect: options.skipAuthRedirect === true
      })
      // Merge settings into user object (convert snake_case to camelCase)
      const settings = response.data.settings || {}
      const u = response.data.user || {}
      // A session may expire without logout. Claim storage before any
      // component can read the previous account's synced keys.
      if (u.id != null) {
        api.defaults.headers.common['X-Expected-User-Id'] = String(u.id)
        useUiPreferencesStore().claimAccount(u.id)
      }
      user.value = {
        ...u,
        onboarding_completed: u.onboarding_completed ?? false,
        onboarding_step: u.onboarding_step ?? 0,
        pro_onboarding_step: u.pro_onboarding_step ?? 0,
        // /auth/me historically returns these as camelCase, but display
        // components (UserMenu, UserProfileView, ProfileView) follow
        // CLAUDE.md's snake_case-everywhere convention. Alias here so every
        // consumer reads one consistent key — falling back to the legacy
        // camelCase shape so we don't break anyone in transit.
        avatar_url: u.avatar_url ?? u.avatarUrl ?? null,
        full_name: u.full_name ?? u.fullName ?? null,
        is_verified: u.is_verified ?? u.isVerified ?? false,
        admin_approved: u.admin_approved ?? u.adminApproved ?? false,
        created_at: u.created_at ?? u.createdAt ?? null,
        settings: {
          publicProfile: settings.public_profile ?? false,
          emailNotifications: settings.email_notifications ?? true,
          defaultTags: settings.default_tags || [],
          accountEquity: settings.account_equity || 0,
          // Add other settings as needed
          ...settings
        }
      }
      markAuthenticated(token.value)

      // Hydrate cross-device UI preferences from the /auth/me settings payload
      // directly when present so app boot/login doesn't pay a second sequential
      // GET /settings round-trip. Falls back to GET /settings only if absent.
      try {
        const preloadedUiPrefs =
          settings.ui_preferences !== undefined
            ? settings.ui_preferences
            : settings.uiPreferences !== undefined
              ? settings.uiPreferences
              : undefined
        await useUiPreferencesStore().init(preloadedUiPrefs)
      } catch (prefsErr) {
        console.warn('[AUTH] UI preference hydration failed:', prefsErr?.message)
      }

      return user.value
    } catch (err) {
      if (err.response?.status === 401) {
        clearAuthState()
        if (redirectOnUnauthorized) {
          router.push({ name: 'login' })
        }
        return null
      }
      throw err
    }
  }

  async function resendVerification(email) {
    loading.value = true
    error.value = null
    
    try {
      const response = await api.post('/auth/resend-verification', { email })
      return response.data
    } catch (err) {
      error.value = err.response?.data?.error || 'Failed to resend verification email'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function forgotPassword(email) {
    loading.value = true
    error.value = null
    
    try {
      const response = await api.post('/auth/forgot-password', { email })
      return response.data
    } catch (err) {
      error.value = err.response?.data?.error || 'Failed to send password reset email'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function resetPassword(token, password) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/auth/reset-password', { token, password })
      return response.data
    } catch (err) {
      error.value = err.response?.data?.error || 'Failed to reset password'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function unlockAccount(token) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/auth/unlock-account', { token })
      return response.data
    } catch (err) {
      error.value = err.response?.data?.error || 'Failed to unlock account'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function checkAuth() {
    // Probe /auth/me to discover the session state. A 200 calls markAuthenticated
    // which sets token.value, so a logged-in user with a valid HttpOnly auth
    // cookie is restored even if the JS-readable csrf hint was missing. A 401
    // calls clearAuthState(), so anonymous users stay anonymous. `force: true`
    // bypasses fetchUser's null-token short-circuit; we don't pre-seed
    // token.value because that flips isAuthenticated true for one microtask
    // and bounces anonymous users from /login → /dashboard, where the 401
    // interceptor hard-redirects to /login and restarts the cycle.
    await fetchUser({
      skipAuthRedirect: true,
      redirectOnUnauthorized: false,
      force: true
    })
  }

  async function verify2FA(tempToken, twoFactorCode) {
    loading.value = true
    error.value = null
    
    try {
      const normalizedToken = typeof tempToken === 'string' ? tempToken.trim() : tempToken
      const normalizedCode = typeof twoFactorCode === 'string'
        ? twoFactorCode.replace(/[\s-]+/g, '').trim().toUpperCase()
        : twoFactorCode

      const response = await api.post('/auth/verify-2fa', { 
        tempToken: normalizedToken,
        twoFactorCode: normalizedCode
      })
      
      const { token: authToken } = response.data

      if (response.data.is_first_login === true) {
        signupSession.value = true
        pendingOnboarding.value = true
      }

      markAuthenticated(authToken)

      await fetchUser()

      router.push({ name: 'dashboard' })
      return response.data
    } catch (err) {
      error.value = err.response?.data?.error || '2FA verification failed'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function loginWithPasskey(returnUrl = null) {
    loading.value = true
    error.value = null

    try {
      const { startAuthentication } = await import('@simplewebauthn/browser')

      // Get authentication options from server
      const optionsRes = await api.post('/auth/passkey/login/options')
      const options = optionsRes.data
      const sessionToken = options.sessionToken

      // Prompt user's browser/device for passkey
      const authResponse = await startAuthentication({ optionsJSON: options })

      // Verify with server
      const verifyRes = await api.post('/auth/passkey/login/verify', {
        response: authResponse,
        sessionToken
      })

      // Check if 2FA is required
      if (verifyRes.data.requires2FA) {
        const twoFactorError = new Error('Two-factor authentication required')
        twoFactorError.requires2FA = true
        twoFactorError.tempToken = verifyRes.data.tempToken
        throw twoFactorError
      }

      markAuthenticated(verifyRes.data.token)

      if (verifyRes.data.is_first_login === true) {
        signupSession.value = true
        pendingOnboarding.value = true
      }

      await fetchUser()
      navigateAfterLogin(returnUrl)

      return verifyRes.data
    } catch (err) {
      if (!err.requires2FA) {
        if (err.name === 'NotAllowedError') {
          error.value = 'No passkey found for this device, or the request was cancelled. Register a passkey from your Profile first.'
        } else {
          error.value = err.response?.data?.error || err.message || 'Passkey login failed'
        }
      }
      throw err
    } finally {
      loading.value = false
    }
  }

  async function completeOnboarding() {
    try {
      await api.post('/users/onboarding-completed')
      pendingOnboarding.value = false
      if (user.value) {
        user.value = { ...user.value, onboarding_completed: true, onboarding_step: 6 }
      }
    } catch (err) {
      console.error('Failed to mark onboarding completed:', err)
      pendingOnboarding.value = false
    }
  }

  async function advanceOnboardingStep(step, type = 'free') {
    try {
      await api.post('/users/onboarding-step', { step, type })
      if (user.value) {
        if (type === 'pro') {
          user.value = { ...user.value, pro_onboarding_step: step }
        } else {
          user.value = {
            ...user.value,
            onboarding_step: step,
            onboarding_completed: step >= 6 ? true : user.value.onboarding_completed
          }
        }
      }
      if (type === 'free' && step >= 6) {
        pendingOnboarding.value = false
      }
    } catch (err) {
      console.error('Failed to advance onboarding step:', err)
    }
  }

  async function skipOnboarding(type = 'free') {
    if (type === 'pro') {
      await advanceOnboardingStep(4, 'pro')
    } else {
      await advanceOnboardingStep(6, 'free')
      await completeOnboarding()
    }
  }

  async function getRegistrationConfig() {
    if (registrationConfig.value) {
      return registrationConfig.value
    }

    if (!registrationConfigPromise) {
      registrationConfigPromise = api.get('/auth/config')
        .then((response) => {
          const config = response.data
          registrationConfig.value = {
            ...config,
            email_verification_available:
              config.email_verification_available ?? config.emailVerificationEnabled ?? false,
            email_verification_required: config.email_verification_required ?? false
          }
          return registrationConfig.value
        })
        .catch((err) => {
          console.error('Failed to fetch registration config:', err)
          // Return default values as fallback
          return {
            registrationMode: 'open',
            email_verification_available: false,
            email_verification_required: false,
            emailVerificationEnabled: false,
            allowRegistration: true,
            billingEnabled: true
          }
        })
        .finally(() => {
          registrationConfigPromise = null
        })
    }

    return registrationConfigPromise
  }

  return {
    user,
    token,
    loading,
    error,
    registrationConfig,
    signupSession,
    pendingOnboarding,
    showOnboardingModal,
    isAuthenticated,
    login,
    register,
    logout,
    fetchUser,
    checkAuth,
    resendVerification,
    forgotPassword,
    resetPassword,
    unlockAccount,
    verify2FA,
    loginWithPasskey,
    navigateAfterLogin,
    completeOnboarding,
    advanceOnboardingStep,
    skipOnboarding,
    onboardingStep,
    proOnboardingStep,
    getRegistrationConfig
  }
})
