const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^\[?::1\]?$/i
]

function hostnameIsPrivate(hostname = '') {
  return PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(hostname))
}

function isPublicPageHost() {
  if (typeof window === 'undefined') return false
  return !hostnameIsPrivate(window.location.hostname)
}

export function getApiBaseUrl() {
  const configuredUrl = import.meta.env.VITE_API_URL || '/api'

  if (!configuredUrl.startsWith('http')) {
    return configuredUrl || '/api'
  }

  try {
    const parsed = new URL(configuredUrl)
    if (isPublicPageHost() && hostnameIsPrivate(parsed.hostname)) {
      console.warn('[API] Ignoring private-network VITE_API_URL on public host:', configuredUrl)
      return '/api'
    }
    return configuredUrl
  } catch {
    return '/api'
  }
}

export function getApiBasePath() {
  const baseUrl = getApiBaseUrl()
  try {
    return new URL(baseUrl, window.location.origin).pathname.replace(/\/$/, '') || '/api'
  } catch {
    return baseUrl.replace(/\/$/, '') || '/api'
  }
}

export function getApiOrigin() {
  const baseUrl = getApiBaseUrl()

  if (!baseUrl.startsWith('http')) {
    return typeof window !== 'undefined' ? window.location.origin : ''
  }

  try {
    return new URL(baseUrl).origin
  } catch {
    return typeof window !== 'undefined' ? window.location.origin : ''
  }
}
