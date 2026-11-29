import { ref, computed, readonly } from 'vue'

const deferredPrompt = ref(null)
const isInstalled = ref(false)
let initialized = false

function detectStandalone() {
  if (typeof window === 'undefined') return false
  const matchesStandalone = typeof window.matchMedia === 'function'
    && window.matchMedia('(display-mode: standalone)').matches
  const iosStandalone = window.navigator?.standalone === true
  return Boolean(matchesStandalone || iosStandalone)
}

function handleBeforeInstallPrompt(event) {
  event.preventDefault()
  deferredPrompt.value = event
}

function handleAppInstalled() {
  deferredPrompt.value = null
  isInstalled.value = true
}

export function initPwaInstall() {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  isInstalled.value = detectStandalone()
  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
  window.addEventListener('appinstalled', handleAppInstalled)
}

export function usePwaInstall() {
  initPwaInstall()

  const canInstall = computed(() => !isInstalled.value && deferredPrompt.value !== null)

  async function promptInstall() {
    const promptEvent = deferredPrompt.value
    if (!promptEvent) {
      return { outcome: 'unavailable' }
    }

    deferredPrompt.value = null
    try {
      await promptEvent.prompt()
      const choice = await promptEvent.userChoice
      if (choice?.outcome === 'accepted') {
        isInstalled.value = true
      }
      return choice || { outcome: 'dismissed' }
    } catch (error) {
      console.warn('[PWA] Install prompt failed:', error)
      return { outcome: 'dismissed' }
    }
  }

  return {
    canInstall,
    isInstalled: readonly(isInstalled),
    promptInstall
  }
}

export function _resetPwaInstallForTests() {
  if (typeof window !== 'undefined' && initialized) {
    window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
    window.removeEventListener('appinstalled', handleAppInstalled)
  }
  initialized = false
  deferredPrompt.value = null
  isInstalled.value = false
}
