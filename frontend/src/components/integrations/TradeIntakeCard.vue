<template>
  <section
    v-if="status && status.enabled"
    class="card"
    data-tour="integration-trade-intake"
    aria-labelledby="trade-intake-heading"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 id="trade-intake-heading" class="heading-section">Trade intake webhook</h3>
          <p class="mt-2 max-w-3xl text-sm leading-6 text-gray-600 dark:text-gray-400">
            A private URL that accepts fills or whole trades as JSON. Point TradingView strategy alerts, NinjaTrader or MetaTrader scripts, Zapier, Make or n8n at it. Fills are grouped into round-trip trades as they arrive.
          </p>
        </div>
        <CollapseToggle :open="open" label="Trade intake webhook" controls="integrations-trade-intake-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-trade-intake-body">

      <p
        v-if="!status.tier_allowed && !endpoint"
        class="mt-4 text-sm text-gray-600 dark:text-gray-400"
        data-testid="trade-intake-pro"
      >
        Trade intake is part of Pro.
      </p>

      <!-- URL state -->
      <div v-else class="mt-5">
        <div v-if="!endpoint">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy"
            data-testid="trade-intake-create"
            @click="createUrl"
          >
            Create intake URL
          </button>
        </div>

        <div v-else-if="intakeUrl" data-testid="trade-intake-new-url">
          <label for="trade-intake-url" class="label">Your intake URL</label>
          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              id="trade-intake-url"
              type="text"
              readonly
              class="input w-full font-mono text-xs"
              :value="intakeUrl"
              @focus="$event.target.select()"
            />
            <button type="button" class="btn-secondary shrink-0" data-testid="trade-intake-copy-url" @click="copy('url', intakeUrl)">
              {{ copiedKey === 'url' ? 'Copied' : 'Copy URL' }}
            </button>
          </div>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            Copy it now: for security the URL is shown only once. Anyone with the URL can add trades to your journal.
          </p>
        </div>

        <div v-else data-testid="trade-intake-active">
          <p class="text-sm text-gray-900 dark:text-gray-100">
            Your intake URL is active <span class="font-mono text-xs text-gray-500 dark:text-gray-400">({{ endpoint.token_prefix }}…)</span>.
          </p>
          <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {{ endpoint.last_used_at ? `Last received ${formatDate(endpoint.last_used_at)}.` : 'Nothing received yet.' }}
            The full URL is only shown when it is created. To use it somewhere new, get a new URL.
          </p>
        </div>

        <div v-if="endpoint" class="mt-4 flex flex-wrap items-center gap-4">
          <button
            v-if="status.tier_allowed"
            type="button"
            class="btn-link"
            :disabled="busy"
            data-testid="trade-intake-rotate"
            @click="confirmRotate"
          >
            Get a new URL
          </button>
          <button
            type="button"
            class="text-sm font-medium text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
            :disabled="busy"
            data-testid="trade-intake-revoke"
            @click="confirmRevoke"
          >
            Turn off URL
          </button>
        </div>
      </div>

      <!-- Signing -->
      <div v-if="endpoint && status.tier_allowed" class="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700">
        <h4 class="heading-card">Request signing (optional)</h4>
        <p class="mt-1 max-w-3xl text-xs leading-5 text-gray-500 dark:text-gray-400">
          For scripts that can set headers. With a signing secret, every request must carry
          <code class="text-gray-600 dark:text-gray-300">X-TradeTally-Timestamp</code> (Unix seconds) and
          <code class="text-gray-600 dark:text-gray-300">X-TradeTally-Signature: sha256=&lt;hex HMAC-SHA256 of "timestamp.body"&gt;</code>.
          TradingView cannot sign requests, so leave this off for TradingView alerts.
        </p>
        <div v-if="signingSecret" class="mt-3" data-testid="trade-intake-secret">
          <label for="trade-intake-secret" class="label">Signing secret</label>
          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              id="trade-intake-secret"
              type="text"
              readonly
              class="input w-full font-mono text-xs"
              :value="signingSecret"
              @focus="$event.target.select()"
            />
            <button type="button" class="btn-secondary shrink-0" @click="copy('secret', signingSecret)">
              {{ copiedKey === 'secret' ? 'Copied' : 'Copy secret' }}
            </button>
          </div>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Shown only once.</p>
        </div>
        <div class="mt-3 flex flex-wrap items-center gap-4">
          <template v-if="endpoint.signing_enabled">
            <span class="text-sm text-gray-900 dark:text-gray-100">Unsigned requests are rejected.</span>
            <button type="button" class="btn-link" :disabled="busy" data-testid="trade-intake-secret-rotate" @click="createSecret">
              Replace secret
            </button>
            <button
              type="button"
              class="text-sm font-medium text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
              :disabled="busy"
              data-testid="trade-intake-secret-remove"
              @click="removeSecret"
            >
              Stop requiring signatures
            </button>
          </template>
          <button
            v-else
            type="button"
            class="btn-secondary"
            :disabled="busy"
            data-testid="trade-intake-secret-create"
            @click="createSecret"
          >
            Create signing secret
          </button>
        </div>
      </div>

      <!-- Payload docs -->
      <div class="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700">
        <h4 class="heading-card">Sending trades</h4>
        <p class="mt-1 max-w-3xl text-xs leading-5 text-gray-500 dark:text-gray-400">
          POST JSON: one object, an array, or <code class="text-gray-600 dark:text-gray-300">{"items": [...]}</code>, up to {{ limits.max_items }} items and {{ Math.round(limits.max_body_bytes / 1024) }} KB per request, {{ limits.requests_per_minute }} requests a minute.
          Send <code class="text-gray-600 dark:text-gray-300">"type": "execution"</code> fills (buy/sell) or <code class="text-gray-600 dark:text-gray-300">"type": "trade"</code> round trips (long/short with entry and exit).
          Numbers may be strings, and times may be ISO 8601 or epoch seconds or milliseconds; times without a zone are UTC.
          Include an <code class="text-gray-600 dark:text-gray-300">id</code> per fill so retries are ignored as duplicates.
        </p>

        <div class="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Payload examples">
          <button
            v-for="example in examples"
            :key="example.key"
            type="button"
            role="tab"
            :aria-selected="activeExample === example.key"
            :class="activeExample === example.key ? 'btn-primary' : 'btn-secondary'"
            :data-testid="`trade-intake-example-${example.key}`"
            @click="activeExample = example.key"
          >
            {{ example.label }}
          </button>
        </div>
        <div class="mt-3" role="tabpanel">
          <p class="text-xs text-gray-500 dark:text-gray-400">{{ currentExample.hint }}</p>
          <pre
            class="mt-2 max-h-80 overflow-auto rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs leading-5 text-gray-800 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-200"
            data-testid="trade-intake-example-code"
          ><code>{{ currentExample.code }}</code></pre>
          <button
            type="button"
            class="btn-secondary mt-2"
            data-testid="trade-intake-copy-example"
            @click="copy(`example-${currentExample.key}`, currentExample.code)"
          >
            {{ copiedKey === `example-${currentExample.key}` ? 'Copied' : 'Copy' }}
          </button>
        </div>
      </div>

      <!-- Deliveries -->
      <div v-if="endpoint" class="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700">
        <div class="flex items-center justify-between gap-4">
          <h4 class="heading-card">Recent deliveries</h4>
          <button type="button" class="btn-secondary btn-sm" :disabled="loadingDeliveries" data-testid="trade-intake-refresh" @click="loadDeliveries">
            Refresh
          </button>
        </div>
        <p v-if="!deliveries.length" class="mt-2 text-sm text-gray-500 dark:text-gray-400" data-testid="trade-intake-no-deliveries">
          No requests received yet.
        </p>
        <ul v-else class="mt-3 divide-y divide-gray-200 dark:divide-gray-700" data-testid="trade-intake-deliveries">
          <li v-for="delivery in deliveries" :key="delivery.id" class="py-2 text-sm">
            <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <span class="text-gray-900 dark:text-gray-100">{{ formatDate(delivery.received_at) }}</span>
              <span :class="delivery.status_code < 300 ? 'text-gray-600 dark:text-gray-400' : 'text-red-600 dark:text-red-400'">
                {{ delivery.status_code }} · {{ deliverySummary(delivery) }}
              </span>
            </div>
            <p v-if="delivery.error_message" class="mt-1 text-xs text-red-600 dark:text-red-400">{{ delivery.error_message }}</p>
            <ul v-if="itemErrors(delivery).length" class="mt-1 space-y-0.5 text-xs text-red-600 dark:text-red-400">
              <li v-for="item in itemErrors(delivery)" :key="item.index">Item {{ item.index }}{{ item.symbol ? ` (${item.symbol})` : '' }}: {{ item.error }}</li>
            </ul>
          </li>
        </ul>
      </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onMounted, ref } from 'vue'
import api from '@/services/api'
import { getApiBasePath, getApiOrigin } from '@/config/apiBaseUrl'
import { useNotification } from '@/composables/useNotification'

const { open, toggle } = useCollapsibleSection('integrations.trade-intake')

const { showConfirmation, showError, showSuccess } = useNotification()

const URL_PLACEHOLDER = '<your intake URL>'
const DEFAULT_LIMITS = { max_items: 50, max_body_bytes: 65536, requests_per_minute: 60 }

const status = ref(null)
// The plain URL and secret exist only in the create responses; the server keeps a hash / ciphertext.
const intakeUrl = ref('')
const signingSecret = ref('')
const deliveries = ref([])
const busy = ref(false)
const loadingDeliveries = ref(false)
const copiedKey = ref('')
const activeExample = ref('tradingview')

const endpoint = computed(() => status.value?.endpoint || null)
const limits = computed(() => ({ ...DEFAULT_LIMITS, ...(status.value?.limits || {}) }))

/** Full public URL for an ingest path ("/trade-intake/in/<token>"), on the API's own origin. */
function buildIntakeUrl(path) {
  return `${getApiOrigin()}${getApiBasePath()}${path}`
}

// TradingView placeholders: https://www.tradingview.com/support/solutions/43000531021
const TRADINGVIEW_TEMPLATE = JSON.stringify({
  symbol: '{{ticker}}',
  exchange: '{{exchange}}',
  action: '{{strategy.order.action}}',
  quantity: '{{strategy.order.contracts}}',
  price: '{{strategy.order.price}}',
  time: '{{timenow}}',
  orderId: '{{strategy.order.id}}',
  prevMarketPosition: '{{strategy.prev_market_position}}',
  marketPosition: '{{strategy.market_position}}',
  tags: ['tradingview']
}, null, 2)

const examples = computed(() => {
  const url = intakeUrl.value || URL_PLACEHOLDER
  const fill = JSON.stringify({
    type: 'execution',
    symbol: 'AAPL',
    action: 'buy',
    quantity: 100,
    price: 189.25,
    time: '2026-03-02T14:30:00Z',
    id: 'fill-1001',
    account: 'Main',
    commission: 1
  })
  return [
    {
      key: 'tradingview',
      label: 'TradingView',
      hint: 'Create the alert on your strategy (not an indicator), turn on Webhook URL and paste your intake URL, then paste this as the alert message. TradingView fills each placeholder when an order fills.',
      code: TRADINGVIEW_TEMPLATE
    },
    {
      key: 'curl',
      label: 'curl',
      hint: 'One fill. Send the matching sell later and the two become one closed trade.',
      code: `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '${fill}'`
    },
    {
      key: 'trade',
      label: 'Whole trade',
      hint: 'A finished round trip. Omit exitPrice and exitTime for an open trade.',
      code: JSON.stringify({
        type: 'trade',
        symbol: 'ES1!',
        instrumentType: 'future',
        side: 'long',
        quantity: 2,
        entryPrice: 5012.25,
        exitPrice: 5020.5,
        entryTime: '2026-03-02T14:30:00Z',
        exitTime: '2026-03-02T15:05:00Z',
        commission: 4.5,
        id: 'nt8-7731',
        strategy: 'Opening range',
        tags: ['ninjatrader'],
        notes: 'Took profit at the prior day high'
      }, null, 2)
    },
    {
      key: 'batch',
      label: 'Batch',
      hint: `Up to ${limits.value.max_items} items per request. Fills are grouped in time order.`,
      code: JSON.stringify([
        { symbol: 'MSFT', action: 'sell', quantity: 10, price: 402.1, time: 1772461800, id: 'f-1' },
        { symbol: 'MSFT', action: 'buy', quantity: 10, price: 399.8, time: 1772463600, id: 'f-2' }
      ], null, 2)
    }
  ]
})

const currentExample = computed(() => examples.value.find(example => example.key === activeExample.value) || examples.value[0])

function formatDate(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function errorMessage(error, fallback) {
  const data = error?.response?.data
  return data?.details && typeof data.details === 'string' ? data.details : (data?.message || data?.error || fallback)
}

function deliverySummary(delivery) {
  if (!delivery.item_count) return delivery.status_code < 300 ? 'No items' : 'Rejected'
  const parts = []
  if (delivery.created_count) parts.push(`${delivery.created_count} created`)
  if (delivery.updated_count) parts.push(`${delivery.updated_count} updated`)
  if (delivery.duplicate_count) parts.push(`${delivery.duplicate_count} duplicate${delivery.duplicate_count === 1 ? '' : 's'}`)
  if (delivery.failed_count) parts.push(`${delivery.failed_count} failed`)
  return parts.join(', ') || `${delivery.item_count} item${delivery.item_count === 1 ? '' : 's'}`
}

function itemErrors(delivery) {
  return (delivery.results || []).filter(item => item.error)
}

async function loadStatus() {
  try {
    const response = await api.get('/trade-intake/status')
    status.value = response.data
    if (response.data?.endpoint) await loadDeliveries()
  } catch {
    // Not available on this server: render nothing.
    status.value = null
  }
}

async function loadDeliveries() {
  loadingDeliveries.value = true
  try {
    const response = await api.get('/trade-intake/deliveries')
    deliveries.value = response.data?.deliveries || []
  } catch {
    deliveries.value = []
  } finally {
    loadingDeliveries.value = false
  }
}

async function createUrl() {
  busy.value = true
  try {
    const response = await api.post('/trade-intake/endpoint')
    status.value = { ...status.value, endpoint: response.data.endpoint }
    intakeUrl.value = buildIntakeUrl(response.data.path)
    copiedKey.value = ''
  } catch (error) {
    showError('Trade intake', errorMessage(error, 'Could not create the intake URL.'))
  } finally {
    busy.value = false
  }
}

function confirmRotate() {
  showConfirmation(
    'Get a new intake URL',
    'The current URL stops working right away. Update every alert, script or automation that uses it.',
    () => createUrl()
  )
}

function confirmRevoke() {
  showConfirmation(
    'Turn off intake URL',
    'The URL stops working right away. Trades already received stay in your journal.',
    async () => {
      busy.value = true
      try {
        await api.delete('/trade-intake/endpoint')
        status.value = { ...status.value, endpoint: null }
        intakeUrl.value = ''
        signingSecret.value = ''
        deliveries.value = []
        showSuccess('Trade intake', 'Intake URL turned off.')
      } catch (error) {
        showError('Trade intake', errorMessage(error, 'Could not turn off the intake URL.'))
      } finally {
        busy.value = false
      }
    }
  )
}

async function createSecret() {
  busy.value = true
  try {
    const response = await api.post('/trade-intake/signing-secret')
    signingSecret.value = response.data.secret
    status.value = { ...status.value, endpoint: { ...endpoint.value, signing_enabled: true } }
  } catch (error) {
    showError('Trade intake', errorMessage(error, 'Could not create a signing secret.'))
  } finally {
    busy.value = false
  }
}

async function removeSecret() {
  busy.value = true
  try {
    await api.delete('/trade-intake/signing-secret')
    signingSecret.value = ''
    status.value = { ...status.value, endpoint: { ...endpoint.value, signing_enabled: false } }
  } catch (error) {
    showError('Trade intake', errorMessage(error, 'Could not remove the signing secret.'))
  } finally {
    busy.value = false
  }
}

async function copy(key, text) {
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = key
  } catch {
    showError('Trade intake', 'Could not copy. Select the text and copy it manually.')
  }
}

onMounted(loadStatus)

defineExpose({ buildIntakeUrl, TRADINGVIEW_TEMPLATE })
</script>
