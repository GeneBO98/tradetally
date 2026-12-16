import { ref, watch } from 'vue'
import api from '@/services/api'

export const PASSKEY_PROMPT_DISMISSED_KEY = 'passkey_prompt_dismissed'

export function usePasskeyInvitation(authStore, uiPreferencesStore) {
  const passkeyPending = ref(false)
  // Only invite returning users after a fresh login. A completed import
  // log can have zero trades, so check for an actual position.
  let freshLogin = false
  watch(() => authStore.isAuthenticated, authenticated => {
    freshLogin = authenticated
    passkeyPending.value = false
  }, { flush: 'sync' })
  watch(() => authStore.user?.id, async (id, _, onCleanup) => {
    passkeyPending.value = false
    if (!id || !freshLogin) return
    freshLogin = false
    if (authStore.signupSession) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    try {
      if (!uiPreferencesStore.initialized) await uiPreferencesStore.init()
      if (cancelled || localStorage.getItem(PASSKEY_PROMPT_DISMISSED_KEY)) return
      const { data } = await api.get('/trades', { params: { limit: 1 } })
      if (cancelled || !data.trades?.length) return
      const res = await api.get('/auth/passkey')
      if (!cancelled && !res.data.passkeys?.length) passkeyPending.value = true
    } catch {
      // A failed optional check should never interrupt login.
    }
  })

  return passkeyPending
}
