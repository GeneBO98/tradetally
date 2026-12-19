<template>
  <div v-if="visible" class="content-wrapper pt-4">
    <section
      class="callout-info flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      role="status"
      aria-live="polite"
      data-testid="timezone-switch-prompt"
    >
      <div class="flex min-w-0 items-start gap-3">
        <ClockIcon class="mt-0.5 h-5 w-5 flex-shrink-0" aria-hidden="true" />
        <p>
          Times are shown in UTC. Switch to <span class="font-medium">{{ browserTimezone }}</span>?
        </p>
      </div>
      <div class="flex flex-shrink-0 gap-2">
        <button
          type="button"
          class="btn-primary btn-sm"
          :disabled="saving"
          @click="switchTimezone"
        >
          {{ saving ? 'Switching...' : 'Switch' }}
        </button>
        <button
          type="button"
          class="btn-secondary btn-sm"
          :disabled="saving"
          @click="keepUtc"
        >
          Keep UTC
        </button>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ClockIcon } from '@heroicons/vue/24/outline'
import { useAuthStore } from '@/stores/auth'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { useNotification } from '@/composables/useNotification'
import { getBrowserTimezone, isUtcTimezone, TIMEZONE_PROMPT_DISMISSED_KEY } from '@/utils/browserTimezone'
import api from '@/services/api'

const route = useRoute()
const authStore = useAuthStore()
const uiPreferencesStore = useUiPreferencesStore()
const { showSuccess, showError } = useNotification()

const browserTimezone = getBrowserTimezone()
const saving = ref(false)
const dismissed = ref(false)

// Re-read after login and after server preferences hydrate localStorage, so a
// choice made on another device is honoured.
watch(
  () => [authStore.user?.id, uiPreferencesStore.initialized],
  () => {
    dismissed.value = !!localStorage.getItem(TIMEZONE_PROMPT_DISMISSED_KEY)
  },
  { immediate: true }
)

const visible = computed(() =>
  !!authStore.user &&
  route.meta?.requiresAuth === true &&
  uiPreferencesStore.initialized &&
  !dismissed.value &&
  !!browserTimezone &&
  !isUtcTimezone(browserTimezone) &&
  isUtcTimezone(authStore.user.timezone)
)

function rememberChoice() {
  dismissed.value = true
  localStorage.setItem(TIMEZONE_PROMPT_DISMISSED_KEY, 'true')
  uiPreferencesStore.notifyChanged(TIMEZONE_PROMPT_DISMISSED_KEY, true)
  return uiPreferencesStore.flush()
}

async function switchTimezone() {
  if (saving.value) return
  saving.value = true
  try {
    const { data } = await api.put('/users/profile', { timezone: browserTimezone })
    const timezone = data?.user?.timezone || browserTimezone
    if (authStore.user) authStore.user.timezone = timezone
    await rememberChoice()
    showSuccess('Timezone updated', `Times now show in ${timezone}. You can change this in Profile.`)
  } catch (error) {
    showError('Timezone not changed', error.response?.data?.error || 'Try again, or set your timezone in Profile.')
  } finally {
    saving.value = false
  }
}

async function keepUtc() {
  await rememberChoice()
}
</script>
