<template>
  <div class="card overflow-hidden">
    <div class="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
      <div>
        <h3 class="heading-card">R-Multiple Performance</h3>
        <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Cumulative R performance across trades with stop loss defined
        </p>
      </div>
      <button
        type="button"
        class="btn-secondary btn-sm shrink-0 gap-2"
        :disabled="loading"
        @click="fetchRPerformance"
      >
        <span v-if="loading" class="spinner spinner-xs spinner-current mr-2"></span>
        <svg v-else class="h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
        </svg>
        {{ loading ? 'Refreshing...' : 'Refresh' }}
      </button>
    </div>

    <div class="card-body relative">
      <div v-if="loading && !initialLoading" class="absolute top-2 right-2 z-10">
        <div class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700">
          <span class="spinner spinner-xs"></span>
          <span class="text-xs text-gray-600 dark:text-gray-400">Updating...</span>
        </div>
      </div>
      <!-- Loading State (first load only) -->
      <div v-if="initialLoading" class="flex flex-col items-center justify-center py-12">
        <div class="spinner spinner-lg mb-4"></div>
        <p class="text-sm text-gray-500 dark:text-gray-400">Loading R performance data...</p>
      </div>

      <!-- Empty State -->
      <div v-else-if="!chartData || chartData.length === 0" class="text-center py-12">
        <svg class="w-12 h-12 mx-auto text-gray-400 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
        </svg>
        <p class="text-gray-500 dark:text-gray-400 mb-2">No R-Multiple data available</p>
        <p class="text-sm text-gray-500 dark:text-gray-400">
          Add stop loss levels to your trades to see R performance analysis
        </p>
      </div>

      <!-- Chart and Summary -->
      <div v-else>
        <!-- Summary Stats Grid: equal-height cards with consistent alignment -->
        <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4 mb-6 text-mono-num">
          <!-- Total Actual R -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">Actual R (Net)</div>
            <div class="stat-value" :class="pnlClass(summary.total_actual_r)">
              {{ formatR(summary.total_actual_r) }}
            </div>
          </div>

          <!-- Total Potential R -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">Target R (Net)</div>
            <div class="stat-value text-gray-900 dark:text-white">
              {{ formatR(summary.total_potential_r) }}
            </div>
          </div>

          <!-- Management R -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">Management R</div>
            <div class="stat-value" :class="getManagementRColor(summary.total_management_r)">
              {{ formatR(summary.total_management_r || 0) }}
            </div>
            <div v-if="summary.trades_with_management_r > 0" class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate shrink-0">
              {{ summary.trades_with_management_r }} trades
            </div>
          </div>

          <!-- R Left on Table: only meaningful for trades with a take-profit
               target. Without targets (common for derivatives) there is no
               "potential R" to compare against, so show N/A rather than a
               misleading negative-of-actual-R value. -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">R Left on Table</div>
            <template v-if="summary.trades_with_target > 0">
              <div class="stat-value" :class="summary.r_left_on_table > 0 ? 'text-red-600 dark:text-red-400' : summary.r_left_on_table < 0 ? 'text-green-700 dark:text-green-400' : 'text-gray-500 dark:text-gray-400'">
                {{ formatR(-Math.abs(summary.r_left_on_table)) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate shrink-0">
                {{ summary.trades_with_target }} with targets
              </div>
            </template>
            <template v-else>
              <div class="stat-value text-gray-400 dark:text-gray-500">
                N/A
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate shrink-0" title="Needs a defined take-profit target; not available for most derivatives">
                needs targets
              </div>
            </template>
          </div>

          <!-- Win Rate -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">Win Rate</div>
            <div class="stat-value" :class="winRateClass(summary.win_rate)">
              {{ formatPercent(summary.win_rate) }}
            </div>
            <div v-if="summary.break_even_trades > 0" class="text-xs text-gray-500 dark:text-gray-400 truncate shrink-0">
              {{ formatPercent(summary.win_rate_excluding_breakeven) }} excl. BE
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate shrink-0">
              {{ summary.winning_trades }}W / {{ summary.losing_trades }}L<template v-if="summary.break_even_trades > 0"> / {{ summary.break_even_trades }}BE</template>
            </div>
            <!-- Basis differs from the dashboard win rate, which counts every
                 trade; this one only counts trades with a stop loss. -->
            <div
              class="text-xs text-gray-500 dark:text-gray-400 truncate shrink-0"
              data-testid="r-perf-win-rate-basis"
              title="Only trades with a stop loss count here, so this can differ from the dashboard win rate"
            >
              {{ summary.total_trades }} {{ summary.total_trades === 1 ? 'trade' : 'trades' }} with a stop
            </div>
          </div>

          <!-- Avg Win/Loss R -->
          <div class="r-perf-card flex flex-col min-h-[4.5rem] sm:min-h-[5.25rem] bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 sm:p-4">
            <div class="text-label truncate shrink-0">Avg R</div>
            <div class="flex items-center gap-1 sm:gap-2 mt-0.5 flex-wrap min-h-[1.75rem]">
              <span class="text-base sm:text-lg font-bold text-green-700 dark:text-green-400">{{ formatR(Number(summary.avg_win_r)) }}</span>
              <span class="text-gray-400 shrink-0">/</span>
              <span class="text-base sm:text-lg font-bold text-red-600 dark:text-red-400">{{ formatR(Number(summary.avg_loss_r)) }}</span>
            </div>
          </div>
        </div>

        <!-- Chart -->
        <div class="relative h-80">
          <canvas ref="chartCanvas"></canvas>
        </div>

        <!-- Legend -->
        <div class="mt-4 flex flex-wrap justify-center gap-6 text-sm">
          <div class="flex items-center">
            <span class="w-6 h-1 rounded-full bg-green-600 dark:bg-green-500 mr-2"></span>
            <span class="text-gray-600 dark:text-gray-400">Actual Performance (Net)</span>
          </div>
          <div v-if="hasTargetData" class="flex items-center" data-testid="r-perf-legend-target">
            <span class="w-6 h-1 rounded-full bg-primary-500 mr-2"></span>
            <span class="text-gray-600 dark:text-gray-400">Target Performance (Net)</span>
          </div>
          <div v-if="hasManagementData" class="flex items-center" data-testid="r-perf-legend-management">
            <span class="w-6 h-1 rounded-full bg-red-600 mr-2"></span>
            <span class="text-gray-600 dark:text-gray-400">Trade Management Impact</span>
          </div>
        </div>
        <p
          v-if="!hasTargetData"
          class="mt-2 text-center text-xs text-gray-500 dark:text-gray-400"
          data-testid="r-perf-target-note"
        >
          Add take-profit targets to compare against plan
        </p>

        <!-- Trades Count -->
        <div class="mt-4 text-center text-sm text-gray-500 dark:text-gray-400">
          Based on {{ summary.total_trades }} trades with stop loss defined
          <span v-if="summary.trades_with_target < summary.total_trades">
            ({{ summary.trades_with_target }} with take profit targets)
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { pnlClass, winRateClass } from '@/utils/metricTone'
import { formatPercent } from '@/utils/formatters'
import { formatR } from '@/utils/rFormat'
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { Chart } from '@/lib/chartSetup'
import api from '@/services/api'
import { useDarkMode } from '@/composables/useDarkMode'

const { isDark: darkMode } = useDarkMode()

const props = defineProps({
  filters: {
    type: Object,
    default: () => ({})
  },
  refreshTrigger: {
    type: Number,
    default: 0
  }
})

const chartCanvas = ref(null)
const loading = ref(false)
const initialLoading = ref(true)
const chartData = ref(null)
const summary = ref(null)
let chartInstance = null

// Target and management lines are only drawn (and listed in the legend) when
// some trade actually contributes to them; otherwise they are flat zero lines.
const hasTargetData = computed(() => (Number(summary.value?.trades_with_target) || 0) > 0)
const hasManagementData = computed(() =>
  (chartData.value || []).some(d => (Number(d.cumulative_management_r) || 0) !== 0)
)

async function fetchRPerformance() {
  loading.value = true

  try {
    // Pass through the full filter set (matches the Performance page). Arrays
    // are sent comma-separated; empty values are dropped.
    const params = { limit: 2000 }
    const f = props.filters || {}
    for (const [key, value] of Object.entries(f)) {
      if (value === null || value === undefined || value === '' || value === false) continue
      if (Array.isArray(value)) {
        if (value.length > 0) params[key] = value.join(',')
      } else {
        params[key] = typeof value === 'string' ? value.trim() : value
      }
    }

    console.log('[R-PERF] Fetching R performance with params:', params)
    const response = await api.get('/trade-management/r-performance', { params })
    console.log('[R-PERF] Response:', response.data)

    chartData.value = response.data.chart_data
    summary.value = response.data.summary

    // Set loading flags BEFORE nextTick so the canvas element renders
    // (the first-load state uses v-if="initialLoading" and hides the chart container)
    loading.value = false
    initialLoading.value = false

    await nextTick()
    createChart()
  } catch (err) {
    initialLoading.value = false
    console.error('[R-PERF] Error fetching R performance:', err)
    chartData.value = []
    summary.value = null
    loading.value = false
  }
}

function createChart() {
  if (!chartCanvas.value || !chartData.value || chartData.value.length === 0) return

  // Destroy existing chart
  if (chartInstance) {
    chartInstance.destroy()
    chartInstance = null
  }

  const isDark = document.documentElement.classList.contains('dark')
  const textColor = isDark ? '#e5e7eb' : '#374151'
  const gridColor = isDark ? '#374151' : '#e5e7eb'

  const ctx = chartCanvas.value.getContext('2d')

  // Prepare data
  const labels = chartData.value.map(d => d.trade_number)
  const actualData = chartData.value.map(d => d.cumulative_actual_r)
  const potentialData = chartData.value.map(d => d.cumulative_potential_r)
  const managementData = chartData.value.map(d => d.cumulative_management_r || 0)

  // Get primary color from CSS custom property or use default
  // Theme accent; --color-primary-500 is exported from tailwind.config.js in main.css.
  const primaryColor = getComputedStyle(document.documentElement).getPropertyValue('--color-primary-500').trim() || '#F0812A'

  const datasets = [
    {
      key: 'actual',
      label: 'Actual R (Net)',
      data: actualData,
      borderColor: '#15803d', // emerald-600 - softer green
      backgroundColor: 'rgba(5, 150, 105, 0.08)',
      fill: true,
      tension: 0.2,
      pointRadius: actualData.length > 50 ? 0 : 3,
      pointHoverRadius: 5,
      borderWidth: 2
    }
  ]

  if (hasTargetData.value) {
    datasets.push({
      key: 'target',
      label: 'Target R (Net)',
      data: potentialData,
      borderColor: primaryColor,
      backgroundColor: 'transparent',
      fill: false,
      tension: 0.2,
      pointRadius: 0,
      pointHoverRadius: 5,
      borderWidth: 2,
      borderDash: [5, 5]
    })
  }

  // Add management R line if there's data
  if (hasManagementData.value) {
    datasets.push({
      key: 'management',
      label: 'Management R',
      data: managementData,
      // Neutral slate so it can't be confused with the orange Target line
      borderColor: '#dc2626',
      backgroundColor: 'transparent',
      fill: false,
      tension: 0.2,
      pointRadius: 0,
      pointHoverRadius: 5,
      borderWidth: 2,
      borderDash: [3, 3]
    })
  }

  chartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: 'index',
        intersect: false
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          backgroundColor: isDark ? '#1f2937' : '#ffffff',
          titleColor: textColor,
          bodyColor: textColor,
          borderColor: isDark ? '#374151' : '#e5e7eb',
          borderWidth: 1,
          padding: 12,
          callbacks: {
            title: (items) => {
              if (items.length > 0) {
                const dataPoint = chartData.value[items[0].dataIndex]
                return `Trade #${dataPoint.trade_number} - ${dataPoint.symbol}`
              }
              return ''
            },
            label: (context) => {
              const dataPoint = chartData.value[context.dataIndex]
              // Keyed by dataset, not index: target/management are optional.
              const key = context.dataset?.key
              if (key === 'actual') {
                return `Actual R (Net): ${dataPoint.cumulative_actual_r}R (this trade: ${dataPoint.actual_r > 0 ? '+' : ''}${dataPoint.actual_r}R)`
              } else if (key === 'target') {
                return `Target R (Net): ${dataPoint.cumulative_potential_r}R`
              } else if (key === 'management') {
                const mgmtR = dataPoint.management_r || 0
                return `Management R: ${dataPoint.cumulative_management_r || 0}R (this trade: ${mgmtR > 0 ? '+' : ''}${mgmtR}R)`
              }
              return ''
            }
          }
        }
      },
      scales: {
        x: {
          title: {
            display: true,
            text: 'Trade #',
            color: textColor
          },
          ticks: {
            color: textColor
          },
          grid: {
            color: gridColor,
            display: false
          }
        },
        y: {
          title: {
            display: true,
            text: 'Cumulative R',
            color: textColor
          },
          ticks: {
            color: textColor,
            callback: (value) => `${value}R`
          },
          grid: {
            color: gridColor
          }
        }
      }
    }
  })
}

function getManagementRColor(managementR) {
  if (!managementR || managementR === 0) return 'text-gray-500 dark:text-gray-400'
  if (managementR > 0) return 'text-green-700 dark:text-green-400'
  return 'text-red-600 dark:text-red-400'
}

// Re-render with theme colors when the user toggles dark mode
watch(darkMode, () => {
  createChart()
})

// Watch for filter changes
watch(() => props.filters, () => {
  fetchRPerformance()
}, { deep: true })

// Watch for refresh trigger (e.g., when trade management data is updated)
watch(() => props.refreshTrigger, () => {
  if (props.refreshTrigger > 0) {
    console.log('[R-PERF] Refresh triggered')
    fetchRPerformance()
  }
})

// Initial load
onMounted(() => {
  fetchRPerformance()
})

// Cleanup
onUnmounted(() => {
  if (chartInstance) {
    chartInstance.destroy()
  }
})
</script>
