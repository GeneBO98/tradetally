import axios from 'axios'

let sessionAuthToken = null
// Set while the user is logging out or logged out. A 401 then is expected
// (the session was just ended, or the account deleted) and must not
// hard-navigate to /login: that aborts the router's navigation to home and
// surfaced as "Unable to preload CSS for HomeView" (Nov 20 and 27 2026).
let loggedOut = false

export function setLoggedOut(value) {
  loggedOut = value
}

function getCookie(name) {
  const cookieEntry = document.cookie
    .split('; ')
    .find((entry) => entry.startsWith(`${name}=`))

  return cookieEntry ? decodeURIComponent(cookieEntry.split('=').slice(1).join('=')) : null
}

function cloneHeadersWithoutCsrf(headers = {}) {
  const source = typeof headers.toJSON === 'function' ? headers.toJSON() : headers

  return Object.entries(source).reduce((cleanHeaders, [name, value]) => {
    if (name.toLowerCase() !== 'x-csrf-token') {
      cleanHeaders[name] = value
    }
    return cleanHeaders
  }, {})
}

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  withCredentials: true, // Enable sending cookies with requests
  // Fail ordinary reads promptly so a stalled upstream cannot leave a page
  // spinner indefinitely. Upload and AI requests can override this per call.
  timeout: 30000
  // Don't set default Content-Type - let each request set its own
})

// Discard the old document when another tab signs out or switches accounts.
// Read the current owner because several storage events can arrive together.
function checkAccount() {
  const expected = api.defaults.headers.common['X-Expected-User-Id']
  if (expected && localStorage.getItem('ui_preferences_owner') !== expected) {
    window.location.replace('/')
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (!event.key || event.key === 'ui_preferences_owner') checkAccount()
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) checkAccount()
  })
}

function staleResponse(config) {
  const expected = config?.headers?.['X-Expected-User-Id']
  return expected && expected !== api.defaults.headers.common['X-Expected-User-Id']
}

api.interceptors.request.use(
  config => {
    const method = (config.method || 'get').toUpperCase()
    const csrfToken = getCookie('csrf_token')

    if (sessionAuthToken) {
      config.headers.Authorization = `Bearer ${sessionAuthToken}`
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
      config.headers['X-CSRF-Token'] = csrfToken
    }
    
    // Only set JSON content type if it's not FormData
    if (!(config.data instanceof FormData) && !config.headers['Content-Type']) {
      config.headers['Content-Type'] = 'application/json'
    }
    
    return config
  },
  error => {
    return Promise.reject(error)
  }
)

// Track rate limit state to prevent cascading failures
let rateLimitState = {
  isLimited: false,
  retryAfter: 0,
  lastLimitTime: 0
}

api.interceptors.response.use(
  response => {
    if (staleResponse(response.config)) throw new axios.CanceledError('Account changed')
    // Clear rate limit state on successful response
    rateLimitState.isLimited = false
    return response
  },
  async error => {
    if (staleResponse(error.config)) throw new axios.CanceledError('Account changed')
    if (error.response?.status === 409 && error.response.data?.code === 'ACCOUNT_CHANGED') {
      window.location.replace('/')
      throw error
    }
    // Handle 429 Too Many Requests
    if (error.response?.status === 429) {
      const retryAfter = parseInt(error.response.headers['retry-after']) || 60
      rateLimitState = {
        isLimited: true,
        retryAfter: retryAfter,
        lastLimitTime: Date.now()
      }

      // Log the rate limit for debugging
      console.warn(`[RATE LIMIT] Too many requests. Retry after ${retryAfter}s`)

      // Dispatch a custom event that components can listen to
      window.dispatchEvent(new CustomEvent('rate-limit-exceeded', {
        detail: { retryAfter, message: error.response?.data?.message || 'Too many requests, please try again later.' }
      }))

      // Return a more descriptive error
      error.isRateLimited = true
      error.retryAfter = retryAfter
    }

    if (error.response?.status === 401) {
      // Don't redirect to login if we're already on login/auth pages or if this is a login attempt
      const currentPath = window.location.pathname
      const isAuthPage = currentPath.includes('/login') || currentPath.includes('/register') || currentPath.includes('/forgot-password') || currentPath.includes('/reset-password')
      const isLoginRequest = error.config?.url?.includes('/auth/login')

      if (!isAuthPage && !isLoginRequest && !error.config?.skipAuthRedirect && !loggedOut) {
        // Clear the JS-readable csrf_token cookie so the synchronous "has session"
        // hint in the auth store doesn't bounce us back to /dashboard in a loop.
        document.cookie = 'csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
        document.cookie = `csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=${window.location.hostname}`
        sessionAuthToken = null
        // Return to this page after signing in again; an expired session on a
        // long-open tab otherwise lands the user on the dashboard.
        const returnTo = `${currentPath}${window.location.search}${window.location.hash}`
        window.location.href = currentPath === '/'
          ? '/login'
          : `/login?redirect=${encodeURIComponent(returnTo)}`
      }
    }

    if (
      error.response?.status === 403 &&
      error.response?.data?.code === 'INVALID_CSRF_TOKEN' &&
      !error.config?._csrfRetry
    ) {
      const retryConfig = {
        ...error.config,
        _csrfRetry: true,
        headers: cloneHeadersWithoutCsrf(error.config.headers)
      }

      document.cookie = 'csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
      document.cookie = `csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=${window.location.hostname}`

      await api.get('/auth/me', {
        skipAuthRedirect: true,
        _csrfRetry: true
      })

      const refreshedCsrfToken = getCookie('csrf_token')
      if (refreshedCsrfToken) {
        retryConfig.headers['X-CSRF-Token'] = refreshedCsrfToken
      }

      return api.request(retryConfig)
    }
    return Promise.reject(error)
  }
)

// Export rate limit state checker for components
export const isRateLimited = () => {
  if (!rateLimitState.isLimited) return false
  // Check if the rate limit window has passed
  const elapsed = (Date.now() - rateLimitState.lastLimitTime) / 1000
  if (elapsed > rateLimitState.retryAfter) {
    rateLimitState.isLimited = false
    return false
  }
  return true
}

// Add CUSIP resolution utility
api.resolveCusip = async (cusip) => {
  return api.post('/trades/cusip/resolve', { cusip })
}

export function setSessionAuthToken(token) {
  sessionAuthToken = token || null
}

export default api
