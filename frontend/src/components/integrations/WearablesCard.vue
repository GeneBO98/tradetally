<template>
  <section
    v-if="status && status.enabled"
    class="card"
    data-tour="integration-wearables"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 class="heading-card">Wearables</h3>
          <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Sync sleep, resting heart rate and HRV each day so health analytics can compare them with your trading.
          </p>
        </div>
        <CollapseToggle :open="open" label="Wearables" controls="integrations-wearables-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-wearables-body">

      <p
        v-if="!status.allowed"
        class="mt-4 text-sm text-gray-600 dark:text-gray-300"
      >
        Wearable sync is part of Pro.
        <router-link to="/pricing" class="text-primary-700 hover:underline dark:text-primary-400">See plans</router-link>
      </p>

      <!-- Lapsed Pro: existing connections stay listed so they can be disconnected (and revoked). -->
      <template v-if="status.allowed || connectedProviders.length">
        <div v-if="notice" class="callout-success mt-4 text-sm" role="status">{{ notice }}</div>
        <div v-if="error" class="callout-danger mt-4 text-sm" role="alert">{{ error }}</div>

        <ul class="mt-4 divide-y divide-gray-200 dark:divide-gray-700">
          <li
            v-for="provider in visibleProviders"
            :key="provider.id"
            class="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
            :data-provider="provider.id"
          >
            <div class="min-w-0">
              <p class="text-sm font-medium text-gray-900 dark:text-gray-100">{{ provider.name }}</p>
              <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{{ describe(provider) }}</p>
            </div>

            <div class="flex flex-shrink-0 gap-2">
              <button
                v-if="!status.allowed"
                type="button"
                class="btn-secondary"
                :disabled="busy[provider.id]"
                @click="disconnect(provider)"
              >
                Disconnect
              </button>
              <template v-else-if="provider.connected && provider.status === 'active'">
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="busy[provider.id]"
                  @click="syncNow(provider)"
                >
                  {{ busy[provider.id] === 'sync' ? 'Syncing...' : 'Sync now' }}
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="busy[provider.id]"
                  @click="disconnect(provider)"
                >
                  Disconnect
                </button>
              </template>
              <template v-else-if="provider.connected">
                <button
                  type="button"
                  class="btn-primary"
                  :disabled="busy[provider.id]"
                  @click="connect(provider)"
                >
                  Reconnect
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="busy[provider.id]"
                  @click="disconnect(provider)"
                >
                  Disconnect
                </button>
              </template>
              <button
                v-else
                type="button"
                class="btn-primary"
                :disabled="busy[provider.id]"
                @click="connect(provider)"
              >
                {{ busy[provider.id] === 'connect' ? 'Opening...' : 'Connect' }}
              </button>
            </div>
          </li>
        </ul>

        <p v-if="status.allowed" class="mt-2 text-xs text-gray-500 dark:text-gray-400">
          Connecting imports the last 30 days. Disconnecting stops syncing and keeps data already imported.
        </p>
      </template>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onMounted, reactive, ref } from 'vue'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'

const { askConfirmation } = useNotification()

const { open, toggle } = useCollapsibleSection('integrations.wearables')

const status = ref(null)
const error = ref('')
const notice = ref('')
const busy = reactive({})

const connectedProviders = computed(() => (status.value?.providers || []).filter((p) => p.connected))
// Without Pro only existing connections are shown, for disconnecting.
const visibleProviders = computed(() => (status.value?.allowed ? status.value.providers : connectedProviders.value))

const CALLBACK_ERRORS = {
  access_denied: 'Access was not granted.',
  invalid_state: 'The connection link expired. Try connecting again.',
  pro_required: 'Wearable sync is part of Pro.',
  token_exchange_failed: 'The provider did not complete the connection. Try again.'
}

function formatDate(value) {
  try {
    return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  } catch {
    return String(value)
  }
}

function describe(provider) {
  if (!provider.connected) return 'Not connected'
  if (provider.status === 'reauth_required') return 'Access expired. Reconnect to resume syncing.'
  if (!provider.lastSyncAt) return 'Connected. First sync in progress.'
  if (provider.lastSyncStatus === 'error') return `Last sync failed ${formatDate(provider.lastSyncAt)}`
  return `Last synced ${formatDate(provider.lastSyncAt)}`
}

function providerName(id) {
  return status.value?.providers?.find((p) => p.id === id)?.name || 'Wearable'
}

function readCallbackResult() {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const connected = params.get('connected')
  const callbackError = params.get('wearable_error')
  if (connected && status.value?.providers?.some((p) => p.id === connected)) {
    notice.value = `${providerName(connected)} connected. Importing the last 30 days.`
  } else if (callbackError) {
    error.value = CALLBACK_ERRORS[callbackError] || 'The wearable could not be connected. Try again.'
  }
}

function errorMessage(err, fallback) {
  return err?.response?.data?.message || fallback
}

async function loadStatus() {
  try {
    const response = await api.get('/wearables/status')
    status.value = response.data
  } catch {
    // Unavailable (not configured, signed out, server error): render nothing.
    status.value = null
  }
}

async function connect(provider) {
  error.value = ''
  busy[provider.id] = 'connect'
  try {
    const response = await api.post(`/wearables/${provider.id}/connect`)
    window.location.assign(response.data.authUrl)
  } catch (err) {
    error.value = errorMessage(err, `Could not start the ${provider.name} connection.`)
    busy[provider.id] = null
  }
}

async function syncNow(provider) {
  error.value = ''
  notice.value = ''
  busy[provider.id] = 'sync'
  try {
    await api.post(`/wearables/${provider.id}/sync`)
    notice.value = `${provider.name} synced.`
  } catch (err) {
    error.value = errorMessage(err, `${provider.name} sync failed. Try again later.`)
  } finally {
    busy[provider.id] = null
    await loadStatus()
  }
}

async function disconnect(provider) {
  const confirmed = await askConfirmation(`Disconnect ${provider.name}?`, 'Data already imported stays in TradeTally.', { danger: true, confirmText: 'Disconnect' })
  if (!confirmed) return
  error.value = ''
  notice.value = ''
  busy[provider.id] = 'disconnect'
  try {
    await api.delete(`/wearables/${provider.id}`)
    notice.value = `${provider.name} disconnected.`
  } catch (err) {
    error.value = errorMessage(err, `Could not disconnect ${provider.name}.`)
  } finally {
    busy[provider.id] = null
    await loadStatus()
  }
}

onMounted(async () => {
  await loadStatus()
  readCallbackResult()
})
</script>
