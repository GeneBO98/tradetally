import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/400-italic.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import '@fontsource/ibm-plex-sans/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import App from './App.vue'
import router, { prefetchCoreRoutes } from './router'
import './assets/main.css'
import { useAuthStore } from './stores/auth'
import { useAnalytics } from './composables/useAnalytics'
import { initPwaInstall } from './composables/usePwaInstall'
import { initializeGrowthBook, updateGrowthBookContext } from './services/growthbook'
import { createChunkLoadRecovery } from './utils/chunkLoadRecovery'
import { installDialogBehavior } from './lib/dialogBehavior'

const app = createApp(App)
initPwaInstall()
const AUTH_BOOTSTRAP_TIMEOUT_MS = 4000
const GROWTHBOOK_BOOTSTRAP_TIMEOUT_MS = 1500
const recoverChunkLoad = createChunkLoadRecovery()

// Register before app.use(router), which starts the initial navigation. The
// address bar still points at the old page when an async route import fails.
router.onError((error, to) => {
  if (recoverChunkLoad(error, router.resolve(to).href)) return
  console.error('Router navigation error:', error)
  window.dispatchEvent(new CustomEvent('app-runtime-error', {
    detail: { message: error?.message || 'Navigation failed', stack: error?.stack || '' }
  }))
})

app.use(createPinia())
// router is installed inside bootstrap() after checkAuth() so the initial
// navigation fires with the correct auth state. Installing it here would let
// the router guard fire before the /auth/me response arrives, causing users
// with a valid token cookie but a missing csrf_token to be sent to /login.
app.config.errorHandler = (error, _instance, info) => {
  if (recoverChunkLoad(error)) return
  const message = error?.message || String(error || 'Unexpected application error')
  const stack = error?.stack || ''

  console.error('Vue runtime error:', message, info, stack)
  window.dispatchEvent(new CustomEvent('app-runtime-error', {
    detail: {
      message,
      info,
      stack
    }
  }))
}

const EXTENSION_FRAME = /(?:chrome|moz|safari-web|safari)-extension:\/\/|webkit-masked-url/i

function isExtensionError(error) {
  return EXTENSION_FRAME.test(error?.stack || '')
}

window.addEventListener('error', (event) => {
  if (recoverChunkLoad(event.error)) {
    event.preventDefault()
    return
  }
  console.error('Unhandled window error:', event.error || event.message)
  window.dispatchEvent(new CustomEvent('app-runtime-error', {
    detail: {
      message: event.error?.message || event.message || 'Unexpected window error',
      stack: event.error?.stack || '',
      // An extension's crash is not ours to display; record it only.
      fatal: !isExtensionError(event.error)
    }
  }))
})

// A rejected promise nobody awaited does not mean the view stopped rendering:
// Vue's errorHandler above already covers async failures inside components, so
// what reaches here is background work, third-party scripts and extensions.
// Log it, but leave the page alone so extensions cannot crash the view.
window.addEventListener('unhandledrejection', (event) => {
  if (recoverChunkLoad(event.reason)) {
    event.preventDefault()
    return
  }
  console.error('Unhandled promise rejection:', event.reason)
  window.dispatchEvent(new CustomEvent('app-runtime-error', {
    detail: {
      message: event.reason?.message || 'Unhandled promise rejection',
      stack: event.reason?.stack || '',
      fatal: false
    }
  }))
})

function withTimeout(promise, timeoutMs) {
  let timeoutId

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  return Promise.race([promise, timeoutPromise]).finally(() => {
    window.clearTimeout(timeoutId)
  })
}

async function bootstrap() {
  const authStore = useAuthStore()
  const runWhenIdle = window.requestIdleCallback
    ? (callback) => window.requestIdleCallback(callback)
    : (callback) => setTimeout(callback, 1)
  const syncGrowthBookContext = () => updateGrowthBookContext({
    user: authStore.user,
    route: router.currentRoute.value
  }).catch((error) => {
    console.error('GrowthBook context update failed:', error)
  })

  // Kick off the /auth/me probe immediately but DO NOT block first paint on it.
  // Gating app.mount() on this round-trip (plus GrowthBook below) was adding the
  // full request latency to LCP on every public landing (login/register/public,
  // shared trade links) — the bulk of organic-search traffic, none of which needs
  // auth to render. The router guard awaits this promise only for auth-dependent
  // routes when a session-hint cookie is present, so the no-flash guarantee for
  // logged-in users is preserved while anonymous visitors paint at bundle speed.
  const authReady = withTimeout(authStore.checkAuth(), AUTH_BOOTSTRAP_TIMEOUT_MS)
    .catch((error) => {
      console.error('Auth bootstrap failed:', error)
    })
  // Expose readiness to the router guard (see router/index.js beforeEach).
  router.authReady = authReady

  app.use(router)

  // router.isReady() settles after the initial navigation + its async route
  // chunk load. For anonymous visitors the guard returns synchronously, so this
  // resolves as soon as the view chunk loads (no auth wait); for cookie-bearing
  // visitors the guard awaits authReady first, keeping refresh free of flicker.
  try {
    await router.isReady()
  } catch (error) {
    if (recoverChunkLoad(error)) return
    // Initial navigation failures happen before App's error listener exists.
    // Mount the shell so a persistent failure offers Reload.
    app.mount('#app')
    window.dispatchEvent(new CustomEvent('app-runtime-error', {
      detail: { message: error?.message || 'Navigation failed', stack: error?.stack || '' }
    }))
    return
  }

  app.mount('#app')
  // Escape, focus trap, scroll lock and focus restore for every dialog
  // (BaseModal opts out via data-dialog-managed and handles its own).
  installDialogBehavior(document.body)

  // Rare csrf-hint desync: a valid HttpOnly auth cookie with no JS-readable
  // csrf_token hint boots as "anonymous", so a guest route may have rendered.
  // Once the probe confirms a real session, correct the landing.
  authReady.then(() => {
    const current = router.currentRoute.value
    if (authStore.isAuthenticated && current.meta?.guest) {
      router.replace({ name: 'dashboard' }).catch(() => {})
    }
  })

  runWhenIdle(() => {
    // GrowthBook is not needed to paint — initialize it (and its context
    // watchers) after the app is interactive so flag fetches stay off the
    // critical path.
    withTimeout(initializeGrowthBook({
      user: authStore.user,
      route: router.currentRoute.value
    }), GROWTHBOOK_BOOTSTRAP_TIMEOUT_MS)
      .catch((error) => {
        console.error('GrowthBook bootstrap failed:', error)
      })
      .finally(() => {
        watch(
          () => [
            authStore.user?.id ?? null,
            authStore.user?.email ?? null,
            authStore.user?.tier ?? null,
            authStore.user?.role ?? null
          ],
          syncGrowthBookContext
        )

        watch(
          () => router.currentRoute.value.fullPath,
          syncGrowthBookContext
        )
      })

    // Initialize analytics after the app has painted.
    const analytics = useAnalytics()
    analytics.initialize()

    // Warm primary authenticated route chunks while idle so tab switches don't
    // pay a lazy-chunk download/parse waterfall on first click.
    if (authStore.isAuthenticated) {
      prefetchCoreRoutes()
    }

    // Register service worker for PWA installability and static shell caching
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => {
        console.warn('[PWA] Service worker registration failed:', error)
      })
    }

    // Load PromoteKit affiliate tracking only after the main app is interactive.
    const promoteKitId = import.meta.env.VITE_PROMOTEKIT_ID
    if (promoteKitId) {
      const script = document.createElement('script')
      script.src = 'https://cdn.promotekit.com/promotekit.js'
      script.async = true
      script.setAttribute('data-promotekit', promoteKitId)
      document.head.appendChild(script)
    }
  })
}

bootstrap()
