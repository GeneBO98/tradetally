<template>
  <div v-if="isOpen" class="fixed inset-0 z-50 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
    <!-- Background overlay -->
    <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
      <div class="modal-backdrop" aria-hidden="true" @click="$emit('close')"></div>

      <!-- Modal panel -->
      <div class="modal-panel w-full p-6 max-w-2xl">
        <div>
          <!-- Success/Warning Icon -->
          <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full" :class="iconBgClass">
            <CheckCircleIcon v-if="importStatus === 'success'" class="h-6 w-6" :class="iconClass" />
            <ExclamationTriangleIcon v-else-if="importStatus === 'warning'" class="h-6 w-6" :class="iconClass" />
            <XCircleIcon v-else class="h-6 w-6" :class="iconClass" />
          </div>

          <div class="mt-3 text-center sm:mt-5">
            <h3 class="modal-title" id="modal-title">
              {{ title }}
            </h3>
          </div>

          <!-- Summary Stats -->
          <div class="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
            <div class="callout-success text-center">
              <p class="stat-value text-green-700 dark:text-green-400">{{ tradesImported }}</p>
              <p class="text-xs text-green-700 dark:text-green-300">Imported</p>
            </div>
            <div v-if="duplicatesSkipped > 0" class="bg-primary-50 dark:bg-primary-900/20 rounded-lg p-3 text-center">
              <p class="stat-value text-primary-700 dark:text-primary-400">{{ duplicatesSkipped }}</p>
              <p class="text-xs text-primary-700 dark:text-primary-300">Duplicates</p>
            </div>
            <div v-else class="bg-gray-50 dark:bg-gray-700 rounded-lg p-3 text-center">
              <p class="stat-value text-gray-400">0</p>
              <p class="text-xs text-gray-500 dark:text-gray-400">Duplicates</p>
            </div>
            <div v-if="rowsSkipped > 0" class="bg-yellow-50 dark:bg-yellow-900/20 rounded-lg p-3 text-center">
              <p class="stat-value text-yellow-600 dark:text-yellow-400">{{ rowsSkipped }}</p>
              <p class="text-xs text-yellow-700 dark:text-yellow-300">Skipped</p>
            </div>
            <div v-else class="bg-gray-50 dark:bg-gray-700 rounded-lg p-3 text-center">
              <p class="stat-value text-gray-400">0</p>
              <p class="text-xs text-gray-500 dark:text-gray-400">Skipped</p>
            </div>
          </div>

          <!-- Diagnostics Details -->
          <div v-if="diagnostics" class="mt-4">
            <p class="text-sm text-gray-600 dark:text-gray-400">
              Processed {{ diagnostics.totalRows?.toLocaleString() || 0 }} rows from CSV
              <span v-if="diagnostics.detectedBroker">
                (detected as {{ formatBrokerName(diagnostics.detectedBroker) }})
              </span>
            </p>
          </div>

          <!-- First Leak / Edge Diagnosis (Aha Moment) -->
          <div
            v-if="tradesImported > 0 && importInsight?.ready && importInsight?.insight"
            class="mt-4 text-left"
            :class="insightCardClass"
            data-testid="import-first-diagnosis"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <p class="text-label" :class="insightEyebrowClass">
                    {{ importInsight.insight.tone === 'success' ? 'First edge detected' : 'First leak diagnosis' }}
                  </p>
                  <span
                    v-if="importInsight.scope"
                    class="text-xs font-medium text-gray-500 dark:text-gray-400"
                    data-testid="import-insight-scope"
                  >
                    {{ importInsight.scope === 'import' ? 'This import' : 'Account history' }}
                    <template v-if="importInsight.trade_count > 0">
                      · {{ importInsight.trade_count.toLocaleString() }} closed trade{{ importInsight.trade_count === 1 ? '' : 's' }}
                    </template>
                  </span>
                </div>
                <p class="mt-1 text-sm font-semibold text-gray-900 dark:text-white">
                  {{ importInsight.insight.headline }}
                </p>
                <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">
                  {{ importInsight.insight.detail }}
                </p>
                <div class="mt-3">
                  <router-link
                    :to="importInsight.insight.cta_route || '/metrics'"
                    class="inline-flex items-center gap-1.5 text-sm font-semibold text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300"
                    @click="$emit('close')"
                  >
                    <span>{{ importInsight.insight.cta_label || 'Inspect in Analytics' }}</span>
                    <span aria-hidden="true">&rarr;</span>
                  </router-link>
                </div>
              </div>
            </div>
          </div>

          <div v-if="reasonBreakdown.length > 0" class="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-900/40">
            <p class="text-sm font-medium text-gray-900 dark:text-white">Top row issues</p>
            <ul class="mt-2 space-y-1 text-sm text-gray-600 dark:text-gray-400">
              <li v-for="item in displayedReasonBreakdown" :key="item.reason" class="flex items-start justify-between gap-3">
                <span class="min-w-0">{{ item.reason }}</span>
                <span class="shrink-0 text-xs text-gray-500 dark:text-gray-500">{{ item.count }} row{{ item.count === 1 ? '' : 's' }}</span>
              </li>
            </ul>
          </div>

          <div v-if="props.tradesImported === 0" class="callout-warning mt-4">
            <p class="text-sm font-semibold text-yellow-900 dark:text-yellow-100">{{ zeroTradeReason.title }}</p>
            <p class="mt-1 text-sm text-yellow-800 dark:text-yellow-200">{{ zeroTradeReason.body }}</p>
            <ul class="mt-3 space-y-1 text-sm text-yellow-800 dark:text-yellow-200">
              <li v-for="step in zeroTradeReason.steps" :key="step" class="flex gap-2">
                <span aria-hidden="true">•</span>
                <span>{{ step }}</span>
              </li>
            </ul>
          </div>

          <div v-if="props.achievements.length > 0" class="mt-4">
            <div class="callout-warning">
              <div class="flex items-start gap-3">
                <TrophyIcon class="mt-0.5 h-5 w-5 flex-shrink-0 text-yellow-600 dark:text-yellow-400" />
                <div class="min-w-0 flex-1">
                  <p class="text-sm font-medium text-yellow-900 dark:text-yellow-100">
                    {{ props.achievements.length === 1 ? 'Achievement unlocked' : `${props.achievements.length} achievements unlocked` }}
                  </p>
                  <p class="mt-1 text-sm text-yellow-800 dark:text-yellow-200">
                    {{ achievementSummary }}
                  </p>
                  <div class="mt-3 flex flex-wrap gap-2">
                    <span
                      v-for="achievement in props.achievements.slice(0, 4)"
                      :key="achievement.id || achievement.name"
                      class="badge bg-white text-yellow-700 ring-1 ring-yellow-200 dark:bg-yellow-950/40 dark:text-yellow-200 dark:ring-yellow-800"
                    >
                      {{ achievement.name }}
                    </span>
                    <span
                      v-if="props.achievements.length > 4"
                      class="inline-flex items-center rounded-full bg-white px-2.5 py-1 text-xs font-medium text-yellow-700 ring-1 ring-yellow-200 dark:bg-yellow-950/40 dark:text-yellow-200 dark:ring-yellow-800"
                    >
                      +{{ props.achievements.length - 4 }} more
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Trade-level warnings: each one links to the trade it concerns -->
          <div v-if="tradeWarnings.length > 0" class="mt-4" data-testid="trade-warnings">
            <div class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-3">
              <div class="flex items-start">
                <ExclamationTriangleIcon class="h-5 w-5 text-yellow-600 dark:text-yellow-400 mr-2 flex-shrink-0 mt-0.5" />
                <div class="min-w-0 flex-1">
                  <p class="text-sm font-medium text-yellow-800 dark:text-yellow-200">
                    {{ tradeWarnings.length === 1 ? '1 trade was flagged' : `${tradeWarnings.length} trades were flagged` }}
                  </p>
                  <p class="mt-0.5 text-xs text-yellow-700 dark:text-yellow-300">
                    Flagged trades carry an "Import" badge in your trade list. Open one to read the explanation and dismiss it.
                  </p>
                  <ul class="mt-2 space-y-1.5">
                    <li
                      v-for="warning in tradeWarnings"
                      :key="`${warning.tradeId}-${warning.code}`"
                      class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm"
                    >
                      <router-link
                        :to="`/trades/${warning.tradeId}`"
                        class="font-medium text-yellow-900 underline decoration-yellow-400 underline-offset-2 hover:text-yellow-700 dark:text-yellow-100 dark:hover:text-white"
                        @click="$emit('close')"
                      >
                        {{ warning.symbol }}<span v-if="warning.side"> {{ warning.side }}</span><span v-if="warning.quantity"> × {{ formatQuantity(warning.quantity) }}</span>
                      </router-link>
                      <span class="text-yellow-700 dark:text-yellow-300">{{ warning.message }}</span>
                      <span
                        class="rounded-full px-2 py-0.5 text-xs font-medium"
                        :class="verdictTone(warning.verdict)"
                      >{{ verdictLabel(warning.verdict) }}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>

          <div v-if="orderLevelsText" class="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-900/40" data-testid="order-levels">
            <p class="text-sm font-medium text-gray-900 dark:text-white">{{ orderLevelsText }}</p>
            <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              They come from the orders you placed with the trade. If you moved a stop, your file may only show its last price, so check those trades before relying on their R-multiple.
            </p>
          </div>

          <!-- Warnings Section -->
          <div v-if="warnings && warnings.length > 0" class="mt-4">
            <div class="callout-warning">
              <div class="flex items-start">
                <ExclamationTriangleIcon class="h-5 w-5 text-yellow-600 dark:text-yellow-400 mr-2 flex-shrink-0 mt-0.5" />
                <div>
                  <p class="text-sm font-medium text-yellow-800 dark:text-yellow-200">Warnings</p>
                  <ul class="mt-1 text-sm text-yellow-700 dark:text-yellow-300 list-disc list-inside">
                    <li v-for="(warning, index) in warnings" :key="index">{{ warning }}</li>
                  </ul>
                </div>
              </div>
            </div>
          </div>

          <div v-if="manualReviewItems.length > 0" class="mt-4 rounded-lg border border-yellow-200 bg-yellow-50 p-4 dark:border-yellow-800 dark:bg-yellow-900/20">
            <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p class="text-sm font-medium text-yellow-900 dark:text-yellow-100">
                  {{ manualReviewItems.length }} sell-only execution{{ manualReviewItems.length === 1 ? '' : 's' }} need review
                </p>
                <p class="mt-1 text-sm text-yellow-800 dark:text-yellow-200">
                  Confirm whether each row was a short entry, a close-only long, or should be ignored.
                </p>
              </div>
              <button
                type="button"
                class="inline-flex shrink-0 items-center justify-center rounded-md border border-yellow-300 bg-white px-3 py-1.5 text-sm font-medium text-yellow-800 hover:bg-yellow-100 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:border-yellow-700 dark:bg-gray-800 dark:text-yellow-200 dark:hover:bg-yellow-900/30"
                @click="$emit('review-manual-items')"
              >
                Review
              </button>
            </div>
          </div>

          <!-- Skipped Rows Details (expandable) -->
          <div v-if="skippedReasons && skippedReasons.length > 0" class="mt-4">
            <button
              @click="showSkippedDetails = !showSkippedDetails"
              class="flex items-center justify-between w-full text-left text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white bg-gray-50 dark:bg-gray-700 rounded-lg p-3"
            >
              <span class="flex items-center">
                <InformationCircleIcon class="h-5 w-5 mr-2" />
                View skipped row details ({{ skippedReasons.length }})
              </span>
              <svg
                class="w-4 h-4 transition-transform duration-200"
                :class="{ 'rotate-180': showSkippedDetails }"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            <div v-if="showSkippedDetails" class="mt-2 max-h-48 overflow-y-auto border border-gray-200 dark:border-gray-600 rounded-lg">
              <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-600">
                <thead class="table-head sticky top-0">
                  <tr>
                    <th class="px-3 py-2 text-left table-th">Row</th>
                    <th class="px-3 py-2 text-left table-th">Reason</th>
                  </tr>
                </thead>
                <tbody class="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                  <tr v-for="(item, index) in displayedSkippedReasons" :key="index">
                    <td class="px-3 py-2 whitespace-nowrap text-sm text-gray-900 dark:text-white">{{ item.row }}</td>
                    <td class="px-3 py-2 text-sm text-gray-500 dark:text-gray-400">{{ item.reason }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-if="skippedReasons.length > maxDisplayedReasons" class="px-3 py-2 text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-700 border-t border-gray-200 dark:border-gray-600">
                Showing first {{ maxDisplayedReasons }} of {{ skippedReasons.length }} skipped rows
              </div>
            </div>
          </div>

          <!-- Failed Trades Details -->
          <div v-if="failedTrades && failedTrades.length > 0" class="mt-4">
            <button
              @click="showFailedDetails = !showFailedDetails"
              class="flex items-center justify-between w-full text-left text-sm text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 bg-red-50 dark:bg-red-900/20 rounded-lg p-3"
            >
              <span class="flex items-center">
                <XCircleIcon class="h-5 w-5 mr-2" />
                View failed trades ({{ failedTrades.length }})
              </span>
              <svg
                class="w-4 h-4 transition-transform duration-200"
                :class="{ 'rotate-180': showFailedDetails }"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            <div v-if="showFailedDetails" class="mt-2 max-h-48 overflow-y-auto border border-red-200 dark:border-red-800 rounded-lg">
              <div v-for="(item, index) in failedTrades.slice(0, maxDisplayedReasons)" :key="index" class="px-3 py-2 border-b border-red-100 dark:border-red-900 last:border-b-0">
                <p class="text-sm font-medium text-gray-900 dark:text-white">{{ item.trade?.symbol || 'Unknown' }}</p>
                <p class="text-xs text-red-600 dark:text-red-400">{{ item.error }}</p>
              </div>
            </div>
          </div>
        </div>

        <div v-if="showDemoDataCta && tradesImported === 0" class="mt-4">
          <div class="callout-info">
            <div class="flex items-start">
              <InformationCircleIcon class="h-5 w-5 text-primary-700 dark:text-primary-400 mr-2 flex-shrink-0 mt-0.5" />
              <div class="flex-1">
                <p class="text-sm font-medium text-primary-800 dark:text-primary-200">
                  Explore with demo data instead
                </p>
                <p class="mt-1 text-sm text-primary-700 dark:text-primary-300">
                  If this CSV is blocking you, load sample trades and explore the dashboard and analytics flow right now.
                </p>
                <button
                  type="button"
                  class="btn-primary btn-sm mt-3"
                  :disabled="demoDataLoading"
                  @click="$emit('load-demo-data')"
                >
                  {{ demoDataLoading ? 'Loading Demo Data...' : 'Load Demo Data' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Need Help? Section (for supported brokers with 0 trades) -->
        <div v-if="showNeedHelp" class="mt-4">
          <div class="callout-info">
            <div class="flex items-start">
              <InformationCircleIcon class="h-5 w-5 text-primary-700 dark:text-primary-400 mr-2 flex-shrink-0 mt-0.5" />
              <div class="flex-1">
                <p class="text-sm font-medium text-primary-800 dark:text-primary-200">
                  Need Help?
                </p>
                <p class="mt-1 text-sm text-primary-700 dark:text-primary-300">
                  Having trouble importing from {{ formatBrokerName(effectiveBroker) }}?
                </p>
                <div class="mt-3 flex flex-col sm:flex-row gap-2">
                  <a
                    href="https://tradetally.io/docs/usage/importing-trades/#supported-brokers"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex items-center justify-center px-3 py-1.5 text-sm font-medium text-primary-700 dark:text-primary-300 bg-white dark:bg-gray-800 border border-primary-300 dark:border-primary-600 rounded-md hover:bg-primary-50 dark:hover:bg-primary-900/30"
                  >
                    View Import Documentation
                    <svg class="ml-1.5 h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                    </svg>
                  </a>
                  <a
                    :href="supportMailtoLink"
                    class="btn-primary btn-sm"
                    @click="$emit('support-clicked', { source: 'results_modal', detectedBroker: effectiveBroker, headerCount: diagnostics?.headerAnalysis?.foundHeaders?.length || 0 })"
                  >
                    Open a Support Ticket
                    <svg class="ml-1.5 h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                    </svg>
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="mt-5 sm:mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            class="btn-secondary w-full justify-center sm:w-auto"
            @click="$emit('close')"
          >
            Close
          </button>
          <button
            v-if="props.tradesImported > 0"
            type="button"
            class="inline-flex w-full justify-center rounded-md border border-primary-300 px-4 py-2 text-base font-medium text-primary-700 shadow-sm hover:bg-primary-50 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:border-primary-700 dark:text-primary-300 dark:hover:bg-primary-900/30 sm:w-auto sm:text-sm"
            @click="$emit('view-trades')"
          >
            View Trades
          </button>
          <button
            type="button"
            class="btn-primary w-full sm:w-auto"
            @click="$emit('view-analytics')"
          >
            {{ props.tradesImported > 0 && props.showOnboardingReview ? 'Review my first analytics' : 'View Analytics' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { CheckCircleIcon, ExclamationTriangleIcon, XCircleIcon, InformationCircleIcon, TrophyIcon } from '@heroicons/vue/24/outline'
import { useAuthStore } from '@/stores/auth'
import { verdictLabel, verdictTone } from '@/utils/importWarnings'
import { formatQuantity } from '@/utils/formatters'

const authStore = useAuthStore()

const props = defineProps({
  isOpen: {
    type: Boolean,
    required: true
  },
  tradesImported: {
    type: Number,
    default: 0
  },
  duplicatesSkipped: {
    type: Number,
    default: 0
  },
  diagnostics: {
    type: Object,
    default: null
  },
  failedTrades: {
    type: Array,
    default: () => []
  },
  manualReviewItems: {
    type: Array,
    default: () => []
  },
  achievements: {
    type: Array,
    default: () => []
  },
  showOnboardingReview: {
    type: Boolean,
    default: false
  },
  importInsight: {
    type: Object,
    default: null
  },
  selectedBroker: {
    type: String,
    default: ''
  },
  fileName: {
    type: String,
    default: ''
  },
  userEmail: {
    type: String,
    default: ''
  },
  showDemoDataCta: {
    type: Boolean,
    default: false
  },
  demoDataLoading: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'load-demo-data', 'view-analytics', 'view-trades', 'support-clicked', 'review-manual-items'])

const insightCardClass = computed(() => {
  const tone = props.importInsight?.insight?.tone
  if (tone === 'success') return 'callout-success'
  if (tone === 'danger') return 'callout-danger'
  return 'callout-warning'
})

const insightEyebrowClass = computed(() => {
  const tone = props.importInsight?.insight?.tone
  if (tone === 'success') {
    return 'text-green-700 dark:text-green-400'
  }
  if (tone === 'danger') {
    return 'text-red-700 dark:text-red-400'
  }
  return 'text-yellow-700 dark:text-yellow-400'
})

function handleEscape(e) {
  if (e.key === 'Escape' && props.isOpen) {
    emit('close')
  }
}

watch(
  () => props.isOpen,
  (open) => {
    if (open) window.addEventListener('keydown', handleEscape)
    else window.removeEventListener('keydown', handleEscape)
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleEscape)
})

const showSkippedDetails = ref(false)
const showFailedDetails = ref(false)
const maxDisplayedReasons = 50

const brokerNames = {
  auto: 'Auto-Detect',
  generic: 'Generic CSV',
  lightspeed: 'Lightspeed Trader',
  schwab: 'Charles Schwab',
  thinkorswim: 'ThinkorSwim',
  ibkr: 'Interactive Brokers',
  ibkr_trade_confirmation: 'IBKR Trade Confirmation',
  captrader: 'CapTrader',
  webull: 'Webull',
  etrade: 'E*TRADE',
  papermoney: 'PaperMoney',
  tradervue: 'TraderVue',
  avatrade: 'AvaTrade',
  tradingview: 'TradingView',
  tradingview_performance: 'TradingView',
  tradingview_paper: 'TradingView',
  tradovate: 'Tradovate',
  sierrachart: 'Sierra Chart',
  ninjatrader: 'NinjaTrader',
  questrade: 'Questrade',
  projectx: 'ProjectX',
  projectx_orders: 'ProjectX',
  tradestation: 'TradeStation',
  tastytrade: 'Tastytrade'
}

const supportedBrokers = [
  'lightspeed', 'schwab', 'thinkorswim', 'ibkr', 'ibkr_trade_confirmation', 'captrader',
  'webull', 'etrade', 'papermoney', 'tradervue', 'avatrade', 'tradingview', 'tradovate', 'ninjatrader', 'questrade',
  'projectx', 'projectx_orders', 'tradestation', 'tastytrade'
]

function formatBrokerName(broker) {
  return brokerNames[broker] || broker
}

const rowsSkipped = computed(() => {
  if (!props.diagnostics) return 0
  return (props.diagnostics.skippedRows || 0) + (props.diagnostics.invalidRows || 0)
})

const skippedReasons = computed(() => {
  return props.diagnostics?.skippedReasons || []
})

const tradeWarnings = computed(() => {
  const list = props.diagnostics?.trade_warnings || props.diagnostics?.tradeWarnings || []
  return Array.isArray(list) ? list.filter(item => item && item.tradeId) : []
})

const orderLevelsText = computed(() => {
  const found = props.diagnostics?.order_levels || props.diagnostics?.orderLevels
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  const parts = [
    found?.stops > 0 && count(found.stops, 'stop'),
    found?.targets > 0 && count(found.targets, 'target')
  ].filter(Boolean)
  return parts.length ? `Read ${parts.join(' and ')} from your order history` : ''
})

// File-level warnings, minus the ones already shown as linked trade warnings.
const warnings = computed(() => {
  const all = props.diagnostics?.warnings || []
  const covered = new Set(tradeWarnings.value.map(item => item.summary).filter(Boolean))
  return all.filter(warning => !covered.has(warning))
})

const achievementSummary = computed(() => {
  if (props.achievements.length === 0) return ''
  if (props.achievements.length === 1) {
    return props.achievements[0]?.description || props.achievements[0]?.name || ''
  }

  return 'Your latest import unlocked new milestones. You can review them from Notifications or the achievements page.'
})

const displayedSkippedReasons = computed(() => {
  return skippedReasons.value.slice(0, maxDisplayedReasons)
})

const diagnosticSummary = computed(() => {
  return props.diagnostics?.user_summary || props.diagnostics?.userSummary || null
})

const reasonBreakdown = computed(() => {
  return props.diagnostics?.reason_breakdown || props.diagnostics?.reasonBreakdown || []
})

const displayedReasonBreakdown = computed(() => {
  return reasonBreakdown.value.slice(0, 3)
})

const importStatus = computed(() => {
  if (props.failedTrades && props.failedTrades.length > 0) return 'error'
  if (rowsSkipped.value > 0 || tradeWarnings.value.length > 0 || (warnings.value && warnings.value.length > 0)) return 'warning'
  return 'success'
})

const title = computed(() => {
  if (props.tradesImported === 0 && props.failedTrades?.length > 0) {
    return 'Import Failed'
  }
  if (props.tradesImported === 0) {
    return 'No Trades Imported'
  }
  if (importStatus.value === 'warning') {
    return 'Import Completed with Warnings'
  }
  return 'Import Successful'
})

const iconBgClass = computed(() => {
  switch (importStatus.value) {
    case 'success': return 'bg-green-100 dark:bg-green-900'
    case 'warning': return 'bg-yellow-100 dark:bg-yellow-900'
    default: return 'bg-red-100 dark:bg-red-900'
  }
})

const iconClass = computed(() => {
  switch (importStatus.value) {
    case 'success': return 'text-green-700 dark:text-green-400'
    case 'warning': return 'text-yellow-600 dark:text-yellow-400'
    default: return 'text-red-600 dark:text-red-400'
  }
})

const effectiveBroker = computed(() => {
  return props.diagnostics?.detectedBroker || props.selectedBroker || ''
})

const isSupportedBroker = computed(() => {
  const broker = effectiveBroker.value
  if (!broker || broker === 'auto' || broker === 'generic' || broker.startsWith('custom:')) {
    return false
  }
  return supportedBrokers.includes(broker)
})

const showNeedHelp = computed(() => {
  return props.tradesImported === 0 && isSupportedBroker.value
})

const zeroTradeReason = computed(() => {
  if (diagnosticSummary.value) {
    return {
      title: diagnosticSummary.value.title,
      body: diagnosticSummary.value.body,
      steps: diagnosticSummary.value.steps || []
    }
  }

  const totalRows = props.diagnostics?.totalRows || 0
  const skipped = rowsSkipped.value
  const failed = props.failedTrades?.length || 0

  if (failed > 0) {
    return {
      title: 'The parser found rows, but trades failed validation.',
      body: 'This usually means one or more required values were missing or formatted differently than expected.',
      steps: [
        'Open failed trade details below and check the first error.',
        'Try Generic CSV mapping if the broker format looks different.',
        'Send support the detected headers if the export should be supported.'
      ]
    }
  }

  if (totalRows > 0 && skipped >= totalRows) {
    return {
      title: 'The file had rows, but all rows were skipped.',
      body: 'This often happens when the file is an account summary, positions export, or closed-trade report without executions.',
      steps: [
        'Export trade activity, fills, executions, or transaction history instead.',
        'Avoid positions, balances, tax, or account summary files.',
        'Use the support link if you are unsure which broker export to use.'
      ]
    }
  }

  if (!props.diagnostics?.detectedBroker && props.selectedBroker === 'auto') {
    return {
      title: 'TradeTally could not recognize this export layout.',
      body: 'The fastest path is to map the core columns or choose your broker manually before uploading.',
      steps: [
        'Try selecting your broker instead of Auto-Detect.',
        'Use Generic CSV mapping for spreadsheets or unsupported brokers.',
        'Load demo data if you want to explore analytics while fixing the file.'
      ]
    }
  }

  return {
    title: 'No importable trades were found.',
    body: 'The file uploaded successfully, but it did not contain rows TradeTally could turn into trades.',
    steps: [
      'Confirm the CSV contains actual trade rows.',
      'Try Auto-Detect if you selected a specific broker.',
      'Open a support ticket with the file headers if this looks like a valid export.'
    ]
  }
})

const supportMailtoLink = computed(() => {
  const broker = effectiveBroker.value
  const brokerDisplay = formatBrokerName(broker)
  const tier = (authStore.user?.tier || 'free').charAt(0).toUpperCase() + (authStore.user?.tier || 'free').slice(1)
  const subject = encodeURIComponent(`[${tier}] Import Support: ${brokerDisplay} - 0 trades parsed`)

  const headers = props.diagnostics?.headerAnalysis?.foundHeaders?.join(', ') || 'N/A'
  const totalRows = props.diagnostics?.totalRows || 0
  const detectedBroker = props.diagnostics?.detectedBroker || 'N/A'

  const body = encodeURIComponent(
    `--- Import Details ---\n` +
    `User: ${props.userEmail || 'N/A'}\n` +
    `Selected Broker: ${formatBrokerName(props.selectedBroker) || 'N/A'}\n` +
    `Detected Broker: ${detectedBroker !== 'N/A' ? formatBrokerName(detectedBroker) : 'N/A'}\n` +
    `File Name: ${props.fileName || 'N/A'}\n` +
    `Total Rows: ${totalRows}\n` +
    `CSV Headers: ${headers}\n\n` +
    `Please describe the issue:\n\n`
  )

  return `mailto:support@tradetally.io?subject=${subject}&body=${body}`
})
</script>
