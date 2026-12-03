const RETRY_KEY = 'tt_chunk_reload_at'
const RETRY_INTERVAL_MS = 60_000
const LOAD_ERROR = /^(Failed to fetch dynamically imported module(?::|$)|error loading dynamically imported module(?::|$)|Importing a module script failed\.?$|Unable to preload CSS for )/i

// A deployment can remove chunks still referenced by an open tab. Fetch a new
// HTML shell once, keeping the failed navigation's destination when available.
export function createChunkLoadRecovery(browser = window) {
  let recovering = false

  return function recoverChunkLoad(error, destination = browser.location.href) {
    if (!LOAD_ERROR.test(error?.message || '')) return false
    if (recovering) return true
    if (browser.navigator.onLine === false) return false

    try {
      const target = new URL(destination, browser.location.href)
      if (target.origin !== browser.location.origin) return false

      const now = Date.now()
      const previous = Number(browser.sessionStorage.getItem(RETRY_KEY))
      if (previous && now - previous < RETRY_INTERVAL_MS) return false

      // Persist before navigating so a missing chunk in the next page cannot
      // cause a reload loop. If storage is blocked, keep normal error handling.
      browser.sessionStorage.setItem(RETRY_KEY, String(now))
      recovering = true
      if (target.href === browser.location.href) {
        browser.location.reload()
      } else {
        browser.location.assign(target.href)
      }
      return true
    } catch {
      recovering = false
      return false
    }
  }
}
