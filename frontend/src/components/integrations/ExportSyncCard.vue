<template>
  <section
    v-if="enabled"
    class="card"
    data-tour="integration-export-sync"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 class="heading-card">Spreadsheet and Notion sync</h3>
          <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Keep a Google Sheet or Notion database of your closed trades up to date. TradeTally adds new trades,
            updates edited ones and removes deleted ones about every hour, and shortly after you change a trade.
          </p>
        </div>
        <CollapseToggle :open="open" label="Spreadsheet and Notion sync" controls="integrations-export-sync-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-export-sync-body">

      <div
        v-if="banner"
        :class="banner.type === 'error' ? 'callout-danger' : 'callout-success'"
        class="mt-4"
        role="status"
      >
        <p
          class="text-sm"
          :class="banner.type === 'error' ? 'text-red-700 dark:text-red-300' : 'text-green-700 dark:text-green-300'"
        >
          {{ banner.message }}
        </p>
      </div>

      <ul class="mt-4 divide-y divide-gray-200 dark:divide-gray-700">
        <li
          v-for="provider in visibleProviders"
          :key="provider.id"
          class="py-4 first:pt-0 last:pb-0"
          :data-provider="provider.id"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="min-w-0">
              <p class="text-sm font-medium text-gray-900 dark:text-gray-100">{{ provider.name }}</p>
              <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                {{ statusLine(provider) }}
              </p>
              <p
                v-if="problem(provider)"
                class="mt-1 text-xs text-red-600 dark:text-red-400"
              >
                {{ problem(provider) }}
              </p>
            </div>

            <div class="flex flex-wrap items-center gap-2 sm:flex-shrink-0">
              <template v-if="!provider.state.connected">
                <button
                  type="button"
                  class="btn-primary"
                  :disabled="busy[provider.id]"
                  @click="connect(provider.id)"
                >
                  Connect {{ provider.name }}
                </button>
              </template>
              <template v-else>
                <a
                  v-if="provider.state.targetUrl && provider.state.status === 'active'"
                  :href="provider.state.targetUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn-secondary"
                >
                  {{ provider.id === 'google_sheets' ? 'Open sheet' : 'Open database' }}
                </a>
                <button
                  v-if="provider.state.status === 'active'"
                  type="button"
                  class="btn-secondary"
                  :disabled="busy[provider.id] || provider.state.syncing"
                  @click="syncNow(provider.id)"
                >
                  {{ provider.state.syncing ? 'Syncing…' : 'Sync now' }}
                </button>
                <button
                  v-if="needsReconnect(provider)"
                  type="button"
                  class="btn-primary"
                  :disabled="busy[provider.id]"
                  @click="connect(provider.id)"
                >
                  Reconnect
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="busy[provider.id]"
                  @click="disconnect(provider.id)"
                >
                  {{ confirmingDisconnect === provider.id ? 'Confirm disconnect' : 'Disconnect' }}
                </button>
              </template>
            </div>
          </div>

          <div
            v-if="provider.id === 'notion' && provider.state.connected && provider.state.status === 'needs_setup'"
            class="mt-3"
          >
            <label
              for="export-sync-notion-page"
              class="label"
            >Page to hold the TradeTally trades database</label>
            <div class="mt-1 flex flex-col gap-2 sm:flex-row">
              <select
                id="export-sync-notion-page"
                v-model="selectedNotionPage"
                class="input"
                :disabled="notionPagesLoading"
              >
                <option value="" disabled>
                  {{ notionPagesLoading ? 'Loading pages…' : (notionPages.length ? 'Choose a page' : 'No shared pages found') }}
                </option>
                <option
                  v-for="page in notionPages"
                  :key="page.id"
                  :value="page.id"
                >
                  {{ page.title }}
                </option>
              </select>
              <button
                type="button"
                class="btn-primary"
                :disabled="!selectedNotionPage || busy.notion"
                @click="setupNotion"
              >
                Create database
              </button>
            </div>
            <p
              v-if="!notionPagesLoading && !notionPages.length"
              class="mt-1 text-xs text-gray-500 dark:text-gray-400"
            >
              Reconnect Notion and select at least one page to share with TradeTally.
            </p>
          </div>
        </li>
      </ul>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import api from '@/services/api'

const { open, toggle } = useCollapsibleSection('integrations.export-sync')

const PROVIDERS = [
  { id: 'google_sheets', name: 'Google Sheets' },
  { id: 'notion', name: 'Notion' }
]

const CALLBACK_ERRORS = {
  access_denied: 'Access was not granted.',
  scope_denied: 'Google Drive file access was not granted. Connect again and allow it.',
  invalid_state: 'The connection link expired. Try connecting again.',
  pro_required: 'Spreadsheet and Notion sync requires a Pro subscription.',
  setup_failed: 'Connected, but the spreadsheet or database could not be created. Try reconnecting.',
  not_configured: 'This integration is not available.',
  missing_params: 'The connection was not completed. Try again.',
  oauth_failed: 'The connection was not completed. Try again.'
}

const enabled = ref(false)
const providers = ref({})
const busy = reactive({ google_sheets: false, notion: false })
const banner = ref(null)
const confirmingDisconnect = ref(null)
const notionPages = ref([])
const notionPagesLoading = ref(false)
const selectedNotionPage = ref('')
let pollTimer = null
let pollsLeft = 0

const visibleProviders = computed(() => PROVIDERS
  .filter(provider => providers.value[provider.id]?.enabled)
  .map(provider => ({ ...provider, state: providers.value[provider.id] })))

function providerName(id) {
  return PROVIDERS.find(provider => provider.id === id)?.name || 'Integration'
}

function errorMessage(err, fallback) {
  if (err?.response?.status === 403) return 'Spreadsheet and Notion sync requires a Pro subscription.'
  return err?.response?.data?.error || fallback
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
}

function statusLine(provider) {
  const state = provider.state
  if (!state.connected) {
    return provider.id === 'google_sheets'
      ? 'Creates a spreadsheet called "TradeTally trades" in your Google Drive.'
      : 'Creates a "TradeTally trades" database under a page you share.'
  }
  if (state.status === 'needs_setup') {
    return provider.id === 'google_sheets'
      ? 'Setup did not finish. Reconnect to create the spreadsheet.'
      : 'Connected. Choose where to create the database.'
  }
  if (state.syncing) return 'Sync in progress…'
  if (!state.lastSyncAt) return 'Connected. First sync pending.'
  const when = formatTime(state.lastSyncAt)
  if (state.lastSyncStatus === 'error') return `Last attempt ${when} failed.`
  const count = state.lastSyncCount || 0
  return `Last synced ${when}${count ? ` (${count} change${count === 1 ? '' : 's'})` : ''}.`
}

function needsReconnect(provider) {
  // needs_setup: reconnecting is how the user shares a different Notion page.
  return ['reauth_required', 'broken', 'needs_setup'].includes(provider.state.status)
}

function problem(provider) {
  const state = provider.state
  if (!state.connected) return ''
  if (state.status === 'reauth_required') return `${provider.name} access expired or was revoked. Reconnect to keep syncing.`
  if (state.status === 'broken') return state.lastSyncError || 'The export target is missing. Reconnect to create a new one.'
  if (state.lastSyncStatus === 'error') return state.lastSyncError || 'The last sync failed. It will retry automatically.'
  // A successful run can still report trades the provider rejected.
  return state.lastSyncError || ''
}

async function loadStatus() {
  try {
    const { data } = await api.get('/export-sync/status')
    enabled.value = Boolean(data?.enabled)
    providers.value = data?.providers || {}
    if (providers.value.notion?.status === 'needs_setup' && !notionPages.value.length && !notionPagesLoading.value) {
      loadNotionPages()
    }
  } catch (err) {
    enabled.value = false
  }
}

function readCallbackParams() {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const provider = params.get('provider') || params.get('connected')
  if (!PROVIDERS.some(entry => entry.id === provider)) return
  if (params.get('error')) {
    banner.value = { type: 'error', message: `${providerName(provider)}: ${CALLBACK_ERRORS[params.get('error')] || CALLBACK_ERRORS.oauth_failed}` }
  } else if (params.get('connected') === provider) {
    banner.value = {
      type: 'success',
      message: params.get('setup') === 'choose_page'
        ? 'Notion connected. Choose the page for the trades database below.'
        : `${providerName(provider)} connected. Your first sync is running.`
    }
    startPolling()
  }
}

async function connect(id) {
  busy[id] = true
  banner.value = null
  try {
    const { data } = await api.post(`/export-sync/${id}/connect`)
    if (data?.authUrl) window.location.assign(data.authUrl)
  } catch (err) {
    banner.value = { type: 'error', message: errorMessage(err, `Could not connect ${providerName(id)}.`) }
  } finally {
    busy[id] = false
  }
}

async function syncNow(id) {
  busy[id] = true
  banner.value = null
  try {
    await api.post(`/export-sync/${id}/sync`)
    providers.value = { ...providers.value, [id]: { ...providers.value[id], syncing: true } }
    startPolling()
  } catch (err) {
    banner.value = { type: 'error', message: errorMessage(err, 'Could not start the sync.') }
  } finally {
    busy[id] = false
  }
}

async function disconnect(id) {
  if (confirmingDisconnect.value !== id) {
    confirmingDisconnect.value = id
    return
  }
  confirmingDisconnect.value = null
  busy[id] = true
  banner.value = null
  try {
    await api.delete(`/export-sync/${id}`)
    banner.value = {
      type: 'success',
      message: `${providerName(id)} disconnected. Your existing ${id === 'google_sheets' ? 'spreadsheet' : 'database'} was left in place.`
    }
    await loadStatus()
  } catch (err) {
    banner.value = { type: 'error', message: errorMessage(err, 'Could not disconnect.') }
  } finally {
    busy[id] = false
  }
}

async function loadNotionPages() {
  notionPagesLoading.value = true
  try {
    const { data } = await api.get('/export-sync/notion/pages')
    notionPages.value = data?.pages || []
    if (notionPages.value.length === 1) selectedNotionPage.value = notionPages.value[0].id
  } catch (err) {
    notionPages.value = []
  } finally {
    notionPagesLoading.value = false
  }
}

async function setupNotion() {
  busy.notion = true
  banner.value = null
  try {
    await api.post('/export-sync/notion/setup', { pageId: selectedNotionPage.value })
    banner.value = { type: 'success', message: 'Notion database created. Your first sync is running.' }
    await loadStatus()
    startPolling()
  } catch (err) {
    banner.value = { type: 'error', message: errorMessage(err, 'Could not create the Notion database.') }
  } finally {
    busy.notion = false
  }
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
}

function startPolling() {
  stopPolling()
  pollsLeft = 20
  pollTimer = setInterval(async () => {
    pollsLeft -= 1
    await loadStatus()
    const anySyncing = Object.values(providers.value).some(state => state?.syncing)
    if (pollsLeft <= 0 || !anySyncing) stopPolling()
  }, 3000)
}

onMounted(async () => {
  await loadStatus()
  if (enabled.value) readCallbackParams()
})

onBeforeUnmount(stopPolling)
</script>
