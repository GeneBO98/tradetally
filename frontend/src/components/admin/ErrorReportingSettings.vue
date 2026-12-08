<template>
  <div class="card">
    <div class="card-body">
      <div class="flex items-start justify-between gap-6">
        <div>
          <h3 class="heading-card">Anonymous error reporting</h3>
          <p class="mt-1.5 max-w-2xl text-sm leading-relaxed text-gray-500 dark:text-gray-400">
            Send a daily count of unexpected server errors to the TradeTally project so bugs
            in self-hosted installs get found and fixed. Off by default. No trade data, error
            messages, URLs, or personal information is ever included.
          </p>
        </div>
        <button
          type="button"
          class="switch shrink-0"
          :class="status.enabled ? 'switch-on' : ''"
          role="switch"
          :aria-checked="status.enabled"
          aria-label="Anonymous error reporting"
          :disabled="initialLoading || saving || Boolean(status.locked_by_env)"
          @click="toggle"
        >
          <span
            class="pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow transition-transform"
            :class="status.enabled ? 'translate-x-5' : 'translate-x-0'"
          />
        </button>
      </div>

      <div v-if="status.locked_by_env" class="callout-warning mt-4 text-sm">
        Turned off by the <code>{{ status.locked_by_env }}</code> environment variable. Remove it
        to manage this setting here.
      </div>

      <div v-if="error" class="callout-danger mt-4 text-sm">{{ error }}</div>

      <div class="mt-6 grid gap-6 border-t border-gray-200 pt-6 dark:border-gray-700 md:grid-cols-2">
        <div>
          <h4 class="heading-sub">What is sent</h4>
          <ul class="mt-2 list-disc space-y-1 pl-5 text-sm text-gray-600 dark:text-gray-400">
            <li>Error type and code, for example <code>TypeError</code> or <code>23505</code></li>
            <li>Route template, for example <code>/api/trades/:id</code></li>
            <li>Up to 5 file and line locations in TradeTally's own code</li>
            <li>How many times each error happened that day</li>
            <li>TradeTally, Node.js and PostgreSQL versions, Docker or native</li>
            <li>A random install ID that changes every 30 days</li>
            <li>One report a day, even with zero errors, so we know how many installs report</li>
          </ul>
        </div>
        <div>
          <h4 class="heading-sub">Never sent</h4>
          <ul class="mt-2 list-disc space-y-1 pl-5 text-sm text-gray-600 dark:text-gray-400">
            <li>Error messages, real URLs, request bodies or headers</li>
            <li>Trades, symbols, accounts, brokers or P&amp;L</li>
            <li>Usernames, emails, user IDs or user counts</li>
            <li>Hostnames, IP addresses or file paths outside the app</li>
          </ul>
          <a
            href="https://github.com/GeneBO98/tradetally/blob/main/TELEMETRY.md"
            target="_blank"
            rel="noopener noreferrer"
            class="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300"
          >
            Full field list
            <ArrowTopRightOnSquareIcon class="h-4 w-4" />
          </a>
        </div>
      </div>

      <div
        v-if="!initialLoading && (status.enabled || status.last_payload)"
        class="mt-6 space-y-4 border-t border-gray-200 pt-6 dark:border-gray-700"
      >
        <dl class="grid gap-4 text-sm sm:grid-cols-3">
          <div>
            <dt class="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Last sent</dt>
            <dd class="mt-1 text-gray-900 dark:text-gray-100">{{ formatDate(status.last_sent_at) }}</dd>
          </div>
          <div v-if="status.enabled">
            <dt class="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Errors counted</dt>
            <dd class="mt-1 text-gray-900 dark:text-gray-100">{{ pendingSummary }}</dd>
          </div>
          <div v-if="status.enabled" class="min-w-0">
            <dt class="text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">Sent to</dt>
            <dd class="mt-1 truncate text-gray-900 dark:text-gray-100" :title="status.endpoint">{{ status.endpoint }}</dd>
          </div>
        </dl>

        <details v-if="status.pending_payload" class="rounded-lg border border-gray-200 dark:border-gray-700">
          <summary class="cursor-pointer px-4 py-3 text-sm font-medium text-gray-900 dark:text-gray-100">
            Next report (exactly what will be sent)
          </summary>
          <pre class="max-h-96 overflow-auto border-t border-gray-200 bg-gray-50 p-4 text-xs text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200">{{ pretty(status.pending_payload) }}</pre>
        </details>

        <details v-if="status.last_payload" class="rounded-lg border border-gray-200 dark:border-gray-700">
          <summary class="cursor-pointer px-4 py-3 text-sm font-medium text-gray-900 dark:text-gray-100">
            Last report sent
          </summary>
          <pre class="max-h-96 overflow-auto border-t border-gray-200 bg-gray-50 p-4 text-xs text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200">{{ pretty(status.last_payload) }}</pre>
        </details>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { ArrowTopRightOnSquareIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'

const { showSuccess } = useNotification()

const status = ref({
  enabled: false,
  locked_by_env: null,
  endpoint: '',
  install_id: null,
  last_sent_at: null,
  last_payload: null,
  pending_payload: null
})
const initialLoading = ref(true)
const saving = ref(false)
const error = ref('')

const pendingSummary = computed(() => {
  const errors = status.value.pending_payload?.errors || []
  const total = errors.reduce((sum, entry) => sum + (entry.count || 0), 0)
  if (total === 0) return 'None yet'
  return `${total} across ${errors.length} distinct ${errors.length === 1 ? 'error' : 'errors'}`
})

function pretty(value) {
  return JSON.stringify(value, null, 2)
}

function formatDate(value) {
  if (!value) return 'Never'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Never' : date.toLocaleString()
}

async function loadStatus() {
  error.value = ''
  try {
    const response = await api.get('/admin/telemetry')
    status.value = response.data
  } catch (err) {
    error.value = err.response?.data?.error || 'Could not load error reporting settings'
  } finally {
    initialLoading.value = false
  }
}

async function toggle() {
  saving.value = true
  error.value = ''
  const next = !status.value.enabled
  try {
    const response = await api.put('/admin/telemetry', { enabled: next })
    status.value = response.data
    showSuccess(
      next ? 'Error reporting on' : 'Error reporting off',
      next ? 'Thanks. The first report is sent in about a day.' : 'Unsent counts and the install ID were deleted.'
    )
  } catch (err) {
    error.value = err.response?.data?.error || 'Could not update error reporting'
  } finally {
    saving.value = false
  }
}

onMounted(loadStatus)
</script>
