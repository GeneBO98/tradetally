<template>
  <div class="card">
    <!-- Header -->
    <div class="card-header">
      <h2 class="heading-card">Select a Trade to Analyze</h2>
      <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">Use the Filters panel above to narrow this list.</p>
    </div>

    <!-- Loading State -->
    <div v-if="loading && trades.length === 0" class="card-body text-center">
      <div class="spinner spinner-md mx-auto mb-4"></div>
      <p class="text-gray-600 dark:text-gray-400">Loading trades...</p>
    </div>

    <!-- Empty State -->
    <div v-else-if="!loading && trades.length === 0" class="card-body text-center">
      <DocumentTextIcon class="mx-auto h-6 w-6 text-gray-400" />
      <p class="mt-2 text-gray-600 dark:text-gray-400">No closed trades found</p>
      <p class="text-sm text-gray-500 dark:text-gray-500">Try adjusting your filters</p>
    </div>

    <!-- Trade List -->
    <div v-else class="divide-y divide-gray-200 dark:divide-gray-700" :aria-busy="loading">
      <button
        v-for="trade in trades"
        :key="trade.id"
        type="button"
        @click="selectTrade(trade)"
        :class="[ 'focus-inset w-full px-card py-4 flex items-center justify-between gap-3 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors text-left', selectedTradeId === trade.id ? 'bg-primary-50 dark:bg-primary-900/20' : '' ]"
      >
        <div class="flex min-w-0 items-center space-x-4">
          <!-- Trade Number (matches R-Performance chart) -->
          <div
            v-if="trade.trade_number"
            class="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-gray-100 dark:bg-gray-700 rounded-full text-sm font-medium text-gray-600 dark:text-gray-300"
            :title="`Trade #${trade.trade_number} on R-Performance chart`"
          >
            {{ trade.trade_number }}
          </div>
          <div
            v-else
            class="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-gray-50 dark:bg-gray-900/40 rounded-full text-sm text-gray-400 dark:text-gray-500"
            title="No trade number - stop loss not set"
          >
            -
          </div>

          <!-- Symbol & Date -->
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span class="max-w-full truncate font-medium text-gray-900 dark:text-white">{{ trade.symbol }}</span>
              <!-- Instrument Type Badge -->
              <span
                v-if="trade.instrument_type && trade.instrument_type !== 'stock'"
                :class="[ 'text-xs px-1.5 py-0.5 rounded font-medium', trade.instrument_type === 'option' ? 'bg-primary-100 text-primary-800 dark:bg-primary-900/30 dark:text-primary-400' : trade.instrument_type === 'future' ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400' : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-400' ]"
              >
                {{ formatInstrumentType(trade.instrument_type) }}
              </span>
              <span
                :class="[
                  'text-xs px-2 py-0.5 rounded-full',
                  trade.side === 'long'
                    ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400'
                    : 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400'
                ]"
              >
                {{ trade.side }}
              </span>
              <!-- Grouped multi-leg position (whole-trade grouping enabled) -->
              <span
                v-if="trade.leg_count > 1"
                class="text-xs px-1.5 py-0.5 rounded font-medium bg-primary-100 text-primary-800 dark:bg-primary-900/30 dark:text-primary-400"
                title="Grouped multi-leg position"
              >
                {{ trade.leg_count }} legs
              </span>
            </div>
            <div class="text-sm text-gray-500 dark:text-gray-400">
              {{ formatDateWithTime(trade) }}
              <span v-if="trade.strategy" class="ml-2 text-gray-400 dark:text-gray-500">- {{ trade.strategy }}</span>
            </div>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-3">
          <div class="flex flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-6">
            <!-- P&L -->
            <div class="text-right">
              <div
                :class="[
                  'font-medium',
                  pnlClass(parseFloat(trade.pnl))
                ]"
              >
                {{ formatCurrency(trade.pnl) }}
              </div>
              <div
                :class="[
                  'text-sm',
                  trade.pnl_percent == null
                    ? 'text-gray-400 dark:text-gray-500'
                    : pnlClass(parseFloat(trade.pnl_percent))
                ]"
              >
                {{ formatPercent(trade.pnl_percent) }}
              </div>
            </div>

            <!-- Data Status -->
            <div>
              <span
                v-if="!trade.can_analyze"
                class="badge-warning"
                title="Stop loss required for analysis"
              >
                Needs SL
              </span>
              <span
                v-else-if="trade.needs_take_profit"
                class="badge-neutral"
                title="Take profit not set"
              >
                No TP
              </span>
              <span
                v-else
                class="badge-primary"
              >
                Ready
              </span>
            </div>
          </div>

          <!-- Selection Arrow -->
          <ChevronRightIcon :class="[ 'w-5 h-5 shrink-0 transition-transform', selectedTradeId === trade.id ? 'text-primary-700 rotate-90' : 'text-gray-400' ]" />
        </div>
      </button>
    </div>

    <!-- Pages, not an inner scroll box: every row on the page is in view. -->
    <div v-if="pagination.total > pagination.limit" class="card-footer flex flex-wrap items-center justify-between gap-3">
      <div class="text-sm text-gray-700 dark:text-gray-300" aria-live="polite">
        Showing {{ rangeStart }} to {{ rangeEnd }} of {{ pagination.total }} trades
      </div>
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="btn-secondary"
          :disabled="loading || pagination.offset <= 0"
          @click="$emit('page', Math.max(0, pagination.offset - pagination.limit))"
        >
          Previous
        </button>
        <button
          type="button"
          class="btn-secondary"
          :disabled="loading || !pagination.has_more"
          @click="$emit('page', pagination.offset + pagination.limit)"
        >
          Next
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ChevronRightIcon, DocumentTextIcon } from '@heroicons/vue/24/outline'
import { computed } from 'vue'
import { pnlClass } from '@/utils/metricTone'
import { formatTradeDate } from '@/utils/date'
import { formatPercent as formatPercentBase } from '@/utils/formatters'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const { formatDateTime: formatDateTimeTz } = useUserTimezone()
const { formatCurrency } = useCurrencyFormatter()

const props = defineProps({
  trades: {
    type: Array,
    default: () => []
  },
  loading: {
    type: Boolean,
    default: false
  },
  pagination: {
    type: Object,
    default: () => ({ total: 0, limit: 10, offset: 0, has_more: false })
  },
  selectedTradeId: {
    type: String,
    default: null
  }
})

const emit = defineEmits(['trade-selected', 'page'])

const rangeStart = computed(() => props.pagination.offset + 1)
const rangeEnd = computed(() => props.pagination.offset + props.trades.length)

function selectTrade(trade) {
  emit('trade-selected', trade)
}

function formatDate(dateString) {
  if (!dateString) return ''
  return formatTradeDate(dateString, 'MMM d, yyyy')
}

/** Date and time using last execution time (exit_time), fallback to entry_time */
function formatDateWithTime(trade) {
  const timeStr = trade?.exit_time ?? trade?.entry_time
  if (!timeStr) return formatDate(trade?.trade_date) || ''
  try {
    return formatDateTimeTz(timeStr)
  } catch {
    return formatDate(trade?.trade_date) || ''
  }
}

function formatPercent(value) {
  return formatPercentBase(value, { showSign: true })
}

function formatInstrumentType(type) {
  const types = {
    'option': 'Option',
    'future': 'Future',
    'forex': 'Forex',
    'cfd': 'CFD / Metal',
    'crypto': 'Crypto',
    'stock': 'Stock'
  }
  return types[type] || type
}
</script>
