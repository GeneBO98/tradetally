<template>
  <!-- Overview Stats -->
  <div class="card overflow-hidden text-mono-num">
    <dl class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y divide-gray-200 dark:divide-gray-700 lg:divide-y-0 lg:divide-x lg:divide-gray-200 lg:dark:divide-gray-600">
      <!-- Total P&L -->
      <div class="px-card py-3.5">
        <dt class="text-label truncate">Total P&L</dt>
        <dd class="stat-value stat-value-sm mt-1 whitespace-nowrap" :class="pnlClass(overview.total_pnl)">
          {{ formatSignedCurrency(overview.total_pnl) }}
        </dd>
      </div>

      <!-- Win Rate -->
      <div class="px-card py-3.5">
        <dt class="text-label truncate">
          Win Rate<span v-if="overview.position_grouping" class="ml-1 normal-case text-primary-700 dark:text-primary-400">· whole trade</span>
        </dt>
        <dd class="stat-value stat-value-sm mt-1 whitespace-nowrap" :class="winRateClass(overview.win_rate)">
          {{ formatPercent(overview.win_rate) }}<span class="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">incl. BE</span>
        </dd>
        <dd v-if="overview.breakeven_trades > 0" class="text-xs font-medium text-gray-500 dark:text-gray-400 whitespace-nowrap">
          {{ formatPercent(overview.win_rate_excluding_breakeven) }} excl. BE
        </dd>
      </div>

      <!-- Total Trades -->
      <div class="px-card py-3.5">
        <dt class="text-label truncate">Total Trades</dt>
        <dd class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white whitespace-nowrap">{{ overview.total_trades }}</dd>
      </div>

      <!-- Average / Median Trade -->
      <div class="px-card py-3.5">
        <dt class="text-label truncate">{{ calculationMethod }} Trade</dt>
        <dd class="stat-value stat-value-sm mt-1 whitespace-nowrap" :class="pnlClass(overview.avg_pnl)">
          {{ formatSignedCurrency(overview.avg_pnl) }}
        </dd>
      </div>

      <!-- Profit Factor -->
      <div class="px-card py-3.5">
        <dt class="text-label truncate">Profit Factor</dt>
        <dd
          class="stat-value stat-value-sm mt-1 whitespace-nowrap"
          :class="profitFactorClass(overview.profit_factor)"
          :title="profitFactorTitle(overview.profit_factor)"
        >{{ formatProfitFactor(overview.profit_factor ?? 0) }}</dd>
      </div>

      <!-- R-Multiple (click to toggle Average / Total) -->
      <div
        class="px-card py-3.5 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors"
        @click="toggleRMultipleDisplay"
        title="Click to toggle Average / Total R"
      >
        <dt class="text-label truncate">
          {{ rMultipleFlipped ? 'Total R' : calculationMethod + ' R-Multiple' }}
          <span class="ml-1 normal-case text-gray-400">↻</span>
        </dt>
        <transition name="r-fade" mode="out-in">
          <dd v-if="!rMultipleFlipped" key="avg" class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white whitespace-nowrap">
            {{ formatR(overview.avg_r_value ?? 0) }}
          </dd>
          <dd v-else key="total" class="stat-value stat-value-sm mt-1 whitespace-nowrap" :class="pnlClass(overview.total_r_value ?? 0)">
            {{ formatR(overview.total_r_value ?? 0) }}
          </dd>
        </transition>
      </div>
    </dl>
  </div>

  <!-- K-Ratio needs equity history: one compact notice under the stats, not a card of its own. -->
  <div v-if="overview.k_ratio === '0.00'" class="callout-info mt-4 mb-8 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
    <p>K-Ratio needs at least 3 account equity entries before it can be calculated.</p>
    <router-link to="/equity-history" class="btn-link">Update equity</router-link>
  </div>
</template>

<script setup>
import { pnlClass, winRateClass, profitFactorClass } from '@/utils/metricTone'
import { ref } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatPercent, formatProfitFactor, profitFactorTitle } from '@/utils/formatters'
import { formatR } from '@/utils/rFormat'

defineProps({
  overview: { type: Object, default: () => ({}) },
  calculationMethod: { type: String, default: 'Average' }
})

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()

// Local display-only toggle: flip the R card between Average R and Total R.
const rMultipleFlipped = ref(false)
function toggleRMultipleDisplay() {
  rMultipleFlipped.value = !rMultipleFlipped.value
}
</script>

<style scoped>
/* Crossfade between Average R-Multiple and Total R on the toggleable card */
.r-fade-enter-active,
.r-fade-leave-active {
  transition: opacity 0.2s ease;
}
.r-fade-enter-from,
.r-fade-leave-to {
  opacity: 0;
}
</style>
