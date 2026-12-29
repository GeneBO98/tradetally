<template>
  <div class="card overflow-hidden">
    <div class="card-header flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
      <div>
        <h3 class="heading-card">R-Multiple Performance</h3>
        <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Cumulative R performance across trades with stop loss defined
        </p>
      </div>
      <button
        type="button"
        class="btn-secondary btn-sm shrink-0 gap-2 self-start"
        :disabled="loading"
        @click="fetchRPerformance"
      >
        <span v-if="loading" class="spinner spinner-xs spinner-current mr-2"></span>
        <ArrowPathIcon v-else class="h-4 w-4" />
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
        <ChartBarIcon class="w-6 h-6 mx-auto text-gray-400 mb-4" />
        <p class="text-gray-500 dark:text-gray-400 mb-2">No R-Multiple data available</p>
        <p class="text-sm text-gray-500 dark:text-gray-400">
          Add stop loss levels to your trades to see R performance analysis
        </p>
      </div>

      <!-- Chart and Summary -->
      <div v-else>
        <!-- Two different sets of trades, so two groups. Every trade with a stop
             has an actual R; only a trade with a target can be compared to one. -->
        <section aria-labelledby="r-perf-all-title" data-testid="r-perf-all">
          <div class="mb-3 flex flex-wrap items-baseline gap-x-2">
            <h4 id="r-perf-all-title" class="heading-sub">All trades with a stop loss</h4>
            <span
              class="text-sm text-gray-500 dark:text-gray-400"
              title="Only trades with a stop loss count here, so the win rate can differ from the dashboard"
              data-testid="r-perf-basis"
            >{{ tradeCount(summary.total_trades) }}</span>
          </div>
          <div class="grid grid-cols-2 gap-4 lg:grid-cols-3">
            <div class="well p-4">
              <div class="text-label">Actual R (Net)</div>
              <div class="stat-value mt-1" :class="pnlClass(summary.total_actual_r)">{{ formatR(summary.total_actual_r) }}</div>
            </div>
            <div class="well p-4">
              <div class="text-label">Win Rate</div>
              <div class="stat-value mt-1" :class="winRateClass(summary.win_rate)">{{ formatPercent(summary.win_rate) }}</div>
              <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {{ summary.winning_trades }}W / {{ summary.losing_trades }}L<template v-if="summary.break_even_trades > 0"> / {{ summary.break_even_trades }}BE, {{ formatPercent(summary.win_rate_excluding_breakeven) }} excl. BE</template>
              </div>
            </div>
            <div class="col-span-2 well p-4 lg:col-span-1">
              <div class="text-label">Average win / loss</div>
              <div class="mt-1 flex flex-wrap items-baseline gap-x-2">
                <span class="stat-value text-green-700 dark:text-green-400">{{ formatR(Number(summary.avg_win_r)) }}</span>
                <span class="text-gray-400">/</span>
                <span class="stat-value text-red-600 dark:text-red-400">{{ formatR(Number(summary.avg_loss_r)) }}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="mt-6" aria-labelledby="r-perf-target-title" data-testid="r-perf-target">
          <div class="mb-3 flex flex-wrap items-baseline gap-x-2">
            <h4 id="r-perf-target-title" class="heading-sub">Compared with your targets</h4>
            <span v-if="hasTargetData" class="text-sm text-gray-500 dark:text-gray-400">
              only the {{ tradeCount(summary.trades_with_target) }} with a target
            </span>
          </div>
          <p
            v-if="!hasTargetData"
            class="text-sm text-gray-500 dark:text-gray-400"
            data-testid="r-perf-target-note"
          >
            Add take-profit targets to compare against plan
          </p>
          <div v-if="hasTargetData || summary.trades_with_management_r > 0" class="grid grid-cols-2 gap-4 lg:grid-cols-4" :class="{ 'mt-3': !hasTargetData }">
            <template v-if="hasTargetData">
              <div class="well p-4">
                <div class="text-label">Actual R (Net)</div>
                <div class="stat-value mt-1" :class="pnlClass(targetActualR)">{{ formatR(targetActualR) }}</div>
              </div>
              <div class="well p-4">
                <div class="text-label">Target R (Net)</div>
                <div class="stat-value mt-1 text-gray-900 dark:text-white">{{ formatR(summary.total_potential_r) }}</div>
              </div>
              <div class="well p-4">
                <div class="text-label">Actual vs Target</div>
                <div class="stat-value mt-1" :class="pnlClass(versusTargetR)" data-testid="r-perf-versus">{{ formatR(versusTargetR) }}</div>
              </div>
            </template>
            <div class="well p-4">
              <div class="text-label">Management R</div>
              <div class="stat-value mt-1" :class="getManagementRColor(summary.total_management_r)">{{ formatR(summary.total_management_r || 0) }}</div>
              <div v-if="summary.trades_with_management_r !== summary.trades_with_target" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {{ tradeCount(summary.trades_with_management_r) }}
              </div>
            </div>
          </div>
        </section>

        <div class="mb-4 mt-6 flex flex-wrap items-center justify-between gap-2">
          <h4 class="heading-sub">Cumulative R</h4>
          <div v-if="canSplitChart" class="segmented" role="group" aria-label="Trades shown in the chart">
            <button
              v-for="option in chartScopes"
              :key="option.value"
              type="button"
              class="segment"
              :class="{ 'segment-active': chartScope === option.value }"
              :aria-pressed="chartScope === option.value"
              @click="setChartScope(option.value)"
            >
              {{ option.label }}
            </button>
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
          <div v-if="showTargetLine" class="flex items-center" data-testid="r-perf-legend-target">
            <span class="w-6 h-1 rounded-full bg-primary-500 mr-2"></span>
            <span class="text-gray-600 dark:text-gray-400">Target Performance (Net)</span>
          </div>
          <div v-if="showManagementLine" class="flex items-center" data-testid="r-perf-legend-management">
            <span class="w-6 h-1 rounded-full bg-red-600 mr-2"></span>
            <span class="text-gray-600 dark:text-gray-400">Trade Management Impact</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ArrowPathIcon, ChartBarIcon } from '@heroicons/vue/24/outline'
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

const tradeCount = (count) => `${Number(count) || 0} ${Number(count) === 1 ? 'trade' : 'trades'}`

const hasTargetData = computed(() => (Number(summary.value?.trades_with_target) || 0) > 0)

// The API reports target minus actual over the trades that have a target.
// Shown the other way round, so a plus means you beat the plan.
const versusTargetR = computed(() => 0 - (Number(summary.value?.r_left_on_table) || 0))
const targetActualR = computed(() => (Number(summary.value?.total_potential_r) || 0) + versusTargetR.value)

// A target line drawn over trades that have no target runs flat and says
// nothing, so when only some have one the chart shows one set or the other.
const canSplitChart = computed(() =>
  hasTargetData.value && summary.value.trades_with_target < summary.value.total_trades
)
const chartScope = ref('all')
const chartScopes = computed(() => [
  { value: 'all', label: `All (${summary.value?.total_trades || 0})` },
  { value: 'target', label: `With a target (${summary.value?.trades_with_target || 0})` }
])
const targetOnly = computed(() => canSplitChart.value && chartScope.value === 'target')

const round2 = (value) => Math.round(value * 100) / 100

const chartRows = computed(() => {
  const rows = chartData.value || []
  if (!targetOnly.value) return rows
  let actual = 0
  let target = 0
  let management = 0
  return rows.filter(row => row.target_r != null).map(row => {
    actual += Number(row.actual_r) || 0
    target += Number(row.target_r) || 0
    management += Number(row.management_r) || 0
    return {
      ...row,
      cumulative_actual_r: round2(actual),
      cumulative_potential_r: round2(target),
      cumulative_management_r: round2(management)
    }
  })
})

const showTargetLine = computed(() => hasTargetData.value && (!canSplitChart.value || targetOnly.value))
const showManagementLine = computed(() =>
  (!canSplitChart.value || targetOnly.value) &&
  chartRows.value.some(row => (Number(row.cumulative_management_r) || 0) !== 0)
)

function setChartScope(scope) {
  chartScope.value = scope
  createChart()
}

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
  const rows = chartRows.value
  if (!chartCanvas.value || rows.length === 0) return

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
  const labels = rows.map(d => d.trade_number)
  const actualData = rows.map(d => d.cumulative_actual_r)
  const potentialData = rows.map(d => d.cumulative_potential_r)
  const managementData = rows.map(d => d.cumulative_management_r || 0)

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

  if (showTargetLine.value) {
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
  if (showManagementLine.value) {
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
                const dataPoint = rows[items[0].dataIndex]
                return `Trade #${dataPoint.trade_number} - ${dataPoint.symbol}`
              }
              return ''
            },
            label: (context) => {
              const dataPoint = rows[context.dataIndex]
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
