<template>
  <div class="card">
    <div class="card-body">
      <div class="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 class="heading-card">Trade Visualization</h3>
          <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Review price action, execution timing, indicators, and your own annotations.
          </p>
        </div>
        <div v-if="chartData" class="flex flex-wrap items-center gap-2">
          <span class="text-xs text-gray-500 dark:text-gray-400">
            {{ intervalLabel }}<template v-if="chartData.interval !== 'daily'"> · {{ timezoneLabel }}</template>
          </span>
          <span
            v-if="chartData.trade?.instrumentType === 'option'"
            class="badge-primary"
          >
            Underlying price
          </span>
          <span
            v-if="chartData.source"
            class="badge-primary"
            :class="{ 'cursor-help': sourceTitle }" :title="sourceTitle" > {{ sourceLabel }}<template v-if="sourceTitle"> · fallback</template> </span> </div> </div> <ProUpgradePrompt v-if="requiresProUpgrade" variant="compact" description="Trade charts with high-precision candlestick data are available with a Pro subscription." /> <div v-else-if="!showChart && !loading" class="rounded-lg border border-dashed border-gray-300 px-6 py-12 text-center dark:border-gray-600"> <PresentationChartLineIcon class="mx-auto h-12 w-12 text-gray-400" /> <h4 class="heading-card mt-4">Open interactive chart</h4> <p class="mx-auto mt-2 max-w-lg text-sm text-gray-600 dark:text-gray-400"> Inspect the trade with editable trend lines, price levels, Fibonacci tools, moving averages, and execution markers. </p> <button type="button" class="btn-primary mt-5" @click="loadChart"> Load Chart </button> <p class="mt-3 text-xs text-gray-500 dark:text-gray-500"> <span v-if="isBillingEnabled">Uses the configured high-precision market data provider.</span> <span v-else>Uses configured providers first, with no-cost fallbacks when available.</span> </p> </div> <div v-if="initialLoading" class="flex justify-center py-16"> <div class="spinner spinner-lg"></div> </div> <div v-else-if="!isConfigured" class="rounded-lg border border-gray-200 py-14 text-center dark:border-gray-700"> <PresentationChartLineIcon class="mx-auto h-12 w-12 text-gray-400" /> <p class="mt-3 font-medium text-gray-900 dark:text-white">Chart service not configured</p> <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">Configure a supported market-data provider to enable trade charts.</p> </div> <div v-else-if="error" class="callout-danger py-10 text-center"> <p class="font-medium text-red-600 dark:text-red-300">{{ error }}</p> <button type="button" class="btn-secondary mt-4" :disabled="error.includes('limit') || error.includes('not configured')"
          @click="loadChart"
        >
          Try Again
        </button>
      </div>

      <div v-else-if="showChart && chartData">
        <div
          v-if="chartData.trade?.instrumentType === 'option'"
          class="callout-info mb-3"
        >
          This chart displays the underlying security. Execution markers show option fill timing; contract prices remain in the execution table.
        </div>

        <div
          v-if="chartData.futures_continuous"
          class="callout-info mb-3"
        >
          This chart displays continuous front-month data
          <template v-if="chartData.chart_symbol">({{ chartData.chart_symbol }})</template>.
          Contract rollover can create differences from the recorded fill price.
        </div>

        <div
          v-if="degradationNotice"
          class="callout-warning mb-3"
        >
          {{ degradationNotice }}
        </div>

        <KLineTradeChart
          :chart-data="price_chart_data"
          :timezone="userTimezone || 'UTC'"
          :selected-resolution="selectedResolution"
          :available-resolutions="availableResolutions"
          :resolution-loading="loading"
          :currency-code="candles_currency"
          @resolution-change="selectResolution"
        />

        <dl v-if="chartData.trade" class="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
          <div v-if="positionLabel" class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">Position</dt>
            <dd class="mt-0.5 font-semibold text-gray-900 dark:text-white">{{ positionLabel }}</dd>
          </div>
          <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">Entry</dt>
            <dd class="mt-0.5 font-semibold text-gray-900 dark:text-white">{{ formatTradePrice(chartData.trade, 'entry_price') }}</dd>
          </div>
          <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">Exit</dt>
            <dd class="mt-0.5 font-semibold text-gray-900 dark:text-white">{{ exitLabel }}</dd>
          </div>
          <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">P&amp;L</dt>
            <dd class="mt-0.5 font-semibold" :class="metricClass(chartData.trade.pnl)">{{ formatTradeCurrency(chartData.trade.pnl) }}</dd>
          </div>
          <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">Return</dt>
            <dd class="mt-0.5 font-semibold" :class="metricClass(chartData.trade.pnlPercent)">{{ formatPercent(chartData.trade.pnlPercent) }}</dd>
          </div>
          <div v-if="hasRValue" class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
            <dt class="text-gray-500 dark:text-gray-400">R-Multiple</dt>
            <dd class="mt-0.5 font-semibold" :class="metricClass(chartData.trade.r_value)">{{ formatR(chartData.trade.r_value) }}</dd>
          </div>
        </dl>
      </div>
    </div>
  </div>
</template>

<script setup>
import { pnlClass } from '@/utils/metricTone'
import { formatDecimal, formatQuantity } from '@/utils/formatters'
import { formatR } from '@/utils/rFormat'
import { computed, h, markRaw, onMounted, ref, shallowRef, watch } from 'vue'
import { PresentationChartLineIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useAuthStore } from '@/stores/auth'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useTradePriceFormatter } from '@/composables/useTradePriceFormatter'
import { withNativeTradePrices } from '@/utils/nativeTradePrices'
import { useNotification } from '@/composables/useNotification'
import { useUserTimezone } from '@/composables/useUserTimezone'
import {
  isTradeChartResolution,
  readTradeChartDefaultResolution,
} from '@/utils/tradeChartPreferences'

// KLineCharts is a large optional dependency. Keep it out of the trade-detail
// route until the user explicitly opens the interactive chart. A small named
// proxy keeps the public component contract stable while the implementation
// is fetched on demand.
const KLineTradeChart = {
  name: 'KLineTradeChart',
  props: {
    chartData: { type: Object, required: true },
    timezone: { type: String, default: 'UTC' },
    selectedResolution: { type: String, default: '1' },
    availableResolutions: { type: Array, default: () => ['1', '5', '15', '60', 'D'] },
    resolutionLoading: { type: Boolean, default: false },
    currencyCode: { type: String, default: 'USD' },
  },
  emits: ['resolution-change'],
  setup(props, { emit }) {
    const implementation = shallowRef(null)
    onMounted(async () => {
      const module = await import('@/components/trades/KLineTradeChart.vue')
      implementation.value = markRaw(module.default)
    })

    return () => implementation.value
      ? h(implementation.value, {
          ...props,
          onResolutionChange: (resolution) => emit('resolution-change', resolution),
        })
      : h('div', { class: 'flex min-h-64 items-center justify-center text-sm text-gray-500 dark:text-gray-400' }, 'Preparing chart...')
  },
}

const props = defineProps({
  tradeId: {
    type: [String, Number],
    required: true,
  },
})

const authStore = useAuthStore()
const { currencyCode, formatCurrency } = useCurrencyFormatter()
const { formatTradePrice } = useTradePriceFormatter()
const { showError, showWarning } = useNotification()
const { userTimezone, timezoneLabel } = useUserTimezone()

const loading = ref(false)
const initialLoading = ref(true)
const error = ref(null)
const isConfigured = ref(true)
const chartData = ref(null)
const showChart = ref(false)
const selectedResolution = ref(readTradeChartDefaultResolution())

const userTier = computed(() => authStore.user?.tier || 'free')
const isBillingEnabled = computed(() => authStore.user?.billingEnabled !== false)
const isAdmin = computed(() => ['admin', 'owner'].includes(authStore.user?.role))
const requiresProUpgrade = computed(() => isBillingEnabled.value && userTier.value !== 'pro' && !isAdmin.value)
const dailyOnlySource = computed(() => {
  const availableResolutions = chartData.value?.available_resolutions
  if (Array.isArray(availableResolutions)) {
    return !availableResolutions.some((resolution) => resolution !== 'D')
  }

  return [
    'alphavantage',
    'alphavantage_cache',
    'alphavantage_fallback',
    'coingecko',
  ].includes(chartData.value?.source) && !chartData.value?.fallback
})
const availableResolutions = computed(() => {
  const resolutions = chartData.value?.available_resolutions
  if (Array.isArray(resolutions)) return resolutions
  return dailyOnlySource.value ? ['D'] : ['1', '5', '15', '60', 'D']
})

const intervalLabel = computed(() => {
  const labels = {
    '1min': '1 minute candles',
    '5min': '5 minute candles',
    '15min': '15 minute candles',
    '1hour': '1 hour candles',
    daily: '1 day candles',
  }
  return labels[chartData.value?.interval] || `${chartData.value?.interval || 'Daily'} candles`
})

// An open trade has no exit yet; say so rather than formatting a null.
// P&L remains in the reporting currency; quote prices use native snapshots.
const tradeCurrency = computed(() => {
  const currency = chartData.value?.trade?.effective_currency || chartData.value?.trade?.currency
  return currency ? String(currency).toUpperCase() : currencyCode.value
})
const candles_currency = computed(() => (
  chartData.value?.candles_currency || chartData.value?.display_currency || currencyCode.value
))
const price_chart_data = computed(() => ({
  ...chartData.value,
  trade: withNativeTradePrices(chartData.value?.trade)
}))

function formatTradeCurrency(value) {
  return formatCurrency(value, { currency: tradeCurrency.value })
}

const exitLabel = computed(() => {
  const exitPrice = chartData.value?.trade?.exitPrice
  if (exitPrice === null || exitPrice === undefined) return 'Open'
  return formatTradePrice(chartData.value.trade, 'exit_price')
})

const positionLabel = computed(() => {
  const trade = chartData.value?.trade
  const quantity = Math.abs(Number(trade?.quantity))
  if (!trade || !Number.isFinite(quantity) || quantity === 0) return null
  const side = String(trade.side || '').toLowerCase() === 'short' ? 'Short' : 'Long'
  const instrument = String(trade.instrumentType ?? trade.instrument_type ?? '').toLowerCase()
  let unit = ''
  if (instrument === 'option' || instrument === 'future') unit = quantity === 1 ? ' contract' : ' contracts'
  else if (instrument === '' || instrument === 'stock') unit = ' sh'
  return `${side} ${formatQuantity(quantity)}${unit}`
})

const hasRValue = computed(() => {
  const value = chartData.value?.trade?.r_value
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
})

// Surface a degraded chart instead of quietly rendering fallback data: a
// permanently failing primary provider otherwise looks identical to a healthy
// one, since a chart still appears either way.
const degradationNotice = computed(() => chartData.value?.intraday_unavailable_reason || null)

// The primary provider failing is often a permanent plan limitation rather than
// an incident, so it belongs on the source chip rather than in a banner that
// would nag on every chart.
// snake_case is the convention the futures paths already use; camelCase is read
// as well so a response from an older backend still explains itself.
const sourceTitle = computed(
  () => chartData.value?.fallback_reason ?? chartData.value?.fallbackReason ?? null
)

const sourceLabel = computed(() => {
  const labels = {
    finnhub: 'Finnhub',
    fmp: 'Financial Modeling Prep',
    alphavantage: 'Alpha Vantage',
    alphavantage_cache: 'Alpha Vantage cache',
    alphavantage_fallback: 'Alpha Vantage fallback',
    coingecko: 'CoinGecko',
    databento: 'Databento',
    yahoo: 'Yahoo Finance',
  }
  const source = String(chartData.value?.source || '').replace(/^cache:/, '')
  return labels[source] || 'Market data'
})

function metricClass(value) {
  return pnlClass(Number(value))
}

function formatPercent(value) {
  // Number(null) is 0, so an open trade would otherwise report a confident
  // +0.00% return instead of admitting it has none yet.
  if (value === null || value === undefined || value === '') return 'N/A'
  const number = Number(value)
  if (!Number.isFinite(number)) return 'N/A'
  return `${formatDecimal(number, { digits: 1, showSign: true })}%`
}

function resolutionForInterval(interval) {
  return {
    '1min': '1',
    '5min': '5',
    '15min': '15',
    '1hour': '60',
    daily: 'D',
  }[interval] || 'D'
}

async function fetchChartData() {
  loading.value = true
  error.value = null
  isConfigured.value = true

  try {
    const response = await api.get(`/trades/${props.tradeId}/chart-data`, {
      params: { resolution: selectedResolution.value },
    })
    chartData.value = response.data
    selectedResolution.value = resolutionForInterval(response.data.interval)
    rememberChartState()
  } catch (requestError) {
    const status = requestError.response?.status
    const responseError = requestError.response?.data?.error

    if (status === 403 && requestError.response?.data?.requiresPro) {
      error.value = responseError || 'Trade charts require Pro access.'
    } else if (status === 503) {
      isConfigured.value = false
      error.value = responseError || 'Chart service not configured'
      showError('Chart Service Unavailable', 'Configure a supported market-data provider to enable chart visualization.')
    } else if (status === 429) {
      error.value = responseError || 'Chart API limit reached'
      showWarning('Chart API Limit Reached', 'Please wait before requesting chart data again.')
    } else {
      error.value = responseError || 'Failed to load chart data'
      showWarning('Chart Data Unavailable', requestError.response?.data?.message || error.value)
    }
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

function chartStateStorageKey() {
  return `trade_chart_loaded:${props.tradeId}`
}

function rememberChartState() {
  try {
    sessionStorage.setItem(chartStateStorageKey(), selectedResolution.value)
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
}

function restoredResolution() {
  try {
    const resolution = sessionStorage.getItem(chartStateStorageKey())
    return isTradeChartResolution(resolution) ? resolution : null
  } catch {
    return null
  }
}

function restoreChart() {
  const resolution = restoredResolution()
  if (!resolution || requiresProUpgrade.value) {
    // Nothing is fetched until the user clicks Load Chart, so don't leave the
    // initial-load spinner running under the prompt.
    initialLoading.value = false
    return
  }
  selectedResolution.value = resolution
  showChart.value = true
  fetchChartData()
}

function loadChart() {
  showChart.value = true
  rememberChartState()
  fetchChartData()
}

function selectResolution(resolution) {
  if (loading.value || resolution === selectedResolution.value) return
  if (dailyOnlySource.value && resolution !== 'D') return
  selectedResolution.value = resolution
  rememberChartState()
  fetchChartData()
}

watch(
  () => props.tradeId,
  () => {
    chartData.value = null
    error.value = null
    isConfigured.value = true
    showChart.value = false
    selectedResolution.value = readTradeChartDefaultResolution()
    queueMicrotask(restoreChart)
  }
)

onMounted(restoreChart)
</script>
