<template>
  <div v-if="isTierResolved">
    <div v-if="isProUser" class="card" data-tour="monte-carlo-risk" :data-tour-empty="!result">
      <div class="card-body">
        <div class="flex items-start justify-between gap-4">
          <div>
            <h3 class="heading-card">Monte Carlo &amp; Risk of Ruin</h3>
            <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              Reshuffles your closed trades into thousands of alternative sequences to show the range of outcomes your
              edge can produce, and how likely a deep drawdown or blown account is.
            </p>
          </div>
          <CollapseToggle :open="open" label="Monte Carlo" controls="monte-carlo-body" @toggle="toggle" />
        </div>

        <div v-if="open" id="monte-carlo-body">
        <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
          Uses the trades matching this page's filters and the account selector
          <template v-if="response"> ({{ response.trade_count.toLocaleString() }} closed trades)</template>.
        </p>

        <!-- Controls -->
        <div class="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div>
            <label class="label" for="mc-balance">Starting balance</label>
            <input
              id="mc-balance"
              v-model.number="startingBalance"
              type="number"
              min="1"
              step="100"
              class="input"
            />
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {{ balanceSourceLabel }}
            </p>
          </div>
          <div>
            <span class="label">Position size</span>
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="option in SIZE_OPTIONS"
                :key="option"
                type="button"
                class="segment"
                :class="sizeMultiplier === option ? 'segment-active' : ''"
                @click="sizeMultiplier = option"
              >
                {{ option }}x
              </button>
            </div>
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">Scales every historical trade</p>
          </div>
          <div>
            <span class="label">Trades to simulate</span>
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="option in HORIZON_OPTIONS"
                :key="option"
                type="button"
                class="segment"
                :class="horizon === option ? 'segment-active' : ''"
                @click="horizon = option"
              >
                {{ option }}
              </button>
            </div>
          </div>
          <div>
            <span class="label">Ruin means losing</span>
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="option in RUIN_OPTIONS"
                :key="option"
                type="button"
                class="segment"
                :class="ruinPct === option ? 'segment-active' : ''"
                @click="ruinPct = option"
              >
                {{ Math.round(option * 100) }}%
              </button>
            </div>
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">of the starting balance</p>
          </div>
        </div>

        <!-- Initial loading -->
        <div v-if="initialLoading" class="flex items-center justify-center py-14">
          <div class="spinner spinner-md"></div>
        </div>

        <div
          v-else-if="loadError"
          role="alert"
          class="mt-6 rounded-lg border border-red-200 dark:border-red-800/60 bg-red-50/70 dark:bg-red-900/20 px-6 py-8 text-center"
        >
          <p class="text-sm font-medium text-red-800 dark:text-red-200">{{ loadError }}</p>
          <button type="button" class="btn-secondary btn-sm mt-3" @click="fetchData">Try again</button>
        </div>

        <div
          v-else-if="!result"
          class="mt-6 rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-6 py-10 text-center"
        >
          <p class="text-sm font-medium text-gray-900 dark:text-white">
            Need at least {{ response?.min_trades ?? 10 }} closed trades to simulate
          </p>
          <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {{ response?.trade_count ?? 0 }} closed trades match the current filters.
          </p>
        </div>

        <div v-else class="relative mt-6">
          <div v-if="loading" class="absolute top-0 right-0 z-10">
            <div class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700">
              <span class="spinner spinner-xs"></span>
              <span class="text-xs text-gray-600 dark:text-gray-400">Updating...</span>
            </div>
          </div>

          <div
            v-if="response.sample_quality === 'limited'"
            class="mb-4 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3 text-xs text-gray-700 dark:text-gray-300"
          >
            Only {{ response.trade_count }} trades in the sample. Resampling a short history mostly echoes it back;
            treat these numbers as rough until you have {{ response.recommended_trades }}+ trades.
          </div>

          <!-- Headline stats -->
          <div class="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <div class="text-label">Risk of Ruin</div>
              <div class="mt-1 text-2xl font-semibold tabular-nums" :class="ruinClass">
                {{ formatPercent(result.risk_of_ruin) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400">
                equity falls to {{ formatMoney(result.inputs.ruin_level) }} within {{ result.inputs.horizon }} trades
              </div>
              <div v-if="result.risk_of_ruin < 0.001" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Your worst 1-in-20 drawdown ({{ formatMoney(result.max_drawdown.p95) }}) uses
                {{ bufferUsedLabel }} of the {{ formatMoney(result.inputs.starting_balance - result.inputs.ruin_level) }} buffer.
              </div>
            </div>
            <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <div class="text-label">Chance of Profit</div>
              <div class="mt-1 text-2xl font-semibold tabular-nums text-gray-900 dark:text-white">
                {{ formatPercent(result.probability_of_profit) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400">
                ending above the starting balance
              </div>
            </div>
            <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <div class="text-label">Median Outcome</div>
              <div class="mt-1 text-2xl font-semibold tabular-nums" :class="pnlClass(result.final_pnl.p50)">
                {{ formatSignedMoney(result.final_pnl.p50) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400">
                90% range {{ formatSignedMoney(result.final_pnl.p5) }} to {{ formatSignedMoney(result.final_pnl.p95) }}
              </div>
            </div>
            <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
              <div class="text-label">Max Drawdown</div>
              <div class="mt-1 text-2xl font-semibold tabular-nums text-gray-900 dark:text-white">
                {{ formatMoney(result.max_drawdown.p50) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400">
                median; 1 in 20 runs exceed {{ formatMoney(result.max_drawdown.p95) }}
              </div>
            </div>
          </div>

          <!-- Fan chart + drawdown odds -->
          <div class="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
            <div class="lg:col-span-2">
              <div class="flex items-baseline justify-between">
                <h4 class="heading-sub">Equity range</h4>
                <span class="text-xs text-gray-500 dark:text-gray-400">
                  shaded: 5th-95th and 25th-75th percentile
                </span>
              </div>
              <div class="mt-2 h-72 w-full">
                <canvas ref="chartCanvas"></canvas>
              </div>
            </div>

            <div>
              <h4 class="heading-sub">Drawdown odds</h4>
              <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                Chance of a peak-to-trough drop of at least
              </p>
              <dl class="mt-3 divide-y divide-gray-200 dark:divide-gray-700">
                <div
                  v-for="row in result.drawdown_probabilities"
                  :key="row.level"
                  class="flex items-center justify-between py-2"
                >
                  <dt class="text-sm text-gray-700 dark:text-gray-300">{{ Math.round(row.level * 100) }}%</dt>
                  <dd class="text-sm font-medium tabular-nums text-gray-900 dark:text-white">
                    {{ formatPercent(row.probability) }}
                  </dd>
                </div>
                <div class="flex items-center justify-between py-2">
                  <dt class="text-sm text-gray-700 dark:text-gray-300">Longest losing streak</dt>
                  <dd class="text-sm font-medium tabular-nums text-gray-900 dark:text-white">
                    {{ result.longest_losing_streak.p50 }}
                    <span class="text-xs font-normal text-gray-500 dark:text-gray-400">
                      (worst 5%: {{ result.longest_losing_streak.p95 }}+)
                    </span>
                  </dd>
                </div>
              </dl>

              <h4 class="heading-sub mt-5">Risk of ruin by position size</h4>
              <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                Same balance, ruin level and trade count, every trade scaled
              </p>
              <dl class="mt-2 divide-y divide-gray-200 dark:divide-gray-700">
                <div
                  v-for="rung in result.ruin_by_size || []"
                  :key="rung.multiplier"
                  class="flex items-center justify-between py-1.5"
                  :class="rung.multiplier === result.inputs.size_multiplier ? 'font-semibold' : ''"
                >
                  <dt class="text-sm text-gray-700 dark:text-gray-300">{{ rung.multiplier }}x size</dt>
                  <dd class="text-sm tabular-nums" :class="ruinRateClass(rung.risk_of_ruin)">
                    {{ formatPercent(rung.risk_of_ruin) }}
                  </dd>
                </div>
              </dl>

              <h4 class="heading-sub mt-5">Sampled from</h4>
              <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                <dt class="text-gray-500 dark:text-gray-400">Trades</dt>
                <dd class="text-right tabular-nums text-gray-900 dark:text-white">{{ result.sample.count }}</dd>
                <dt class="text-gray-500 dark:text-gray-400">Win rate</dt>
                <dd class="text-right tabular-nums text-gray-900 dark:text-white">{{ formatPercent(result.sample.win_rate) }}</dd>
                <dt class="text-gray-500 dark:text-gray-400">Expectancy</dt>
                <dd class="text-right tabular-nums" :class="pnlClass(result.sample.expectancy)">
                  {{ formatSignedMoney(result.sample.expectancy, 2) }}
                </dd>
                <dt class="text-gray-500 dark:text-gray-400">Profit factor</dt>
                <dd
                  class="text-right tabular-nums text-gray-900 dark:text-white"
                  :title="sampleHasNoLosses(result.sample) ? INFINITE_PROFIT_FACTOR_TITLE : undefined"
                >{{ sampleProfitFactor(result.sample) }}</dd>
              </dl>
            </div>
          </div>

          <p class="mt-5 text-xs text-gray-500 dark:text-gray-400">
            {{ result.inputs.simulations.toLocaleString() }} simulations. Each trade keeps its historical dollar P&amp;L
            (fixed size, no compounding) and trades are drawn independently, so real-world streaks can run longer than
            shown. Past results do not guarantee future performance.
          </p>
        </div>
        </div>
      </div>
    </div>

    <ProLockedSection
      v-else-if="showProLock"
      title="Monte Carlo & Risk of Ruin"
      description="Reshuffle your trade history thousands of times to see your range of outcomes, drawdown odds and the chance of blowing up the account."
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { Chart } from '@/lib/chartSetup'
import { formatProfitFactor, INFINITE_PROFIT_FACTOR_TITLE } from '@/utils/formatters'
import api from '@/services/api'
import { useProAccess } from '@/composables/useProAccess'
import { useDarkMode } from '@/composables/useDarkMode'
import ProLockedSection from '@/components/common/ProLockedSection.vue'
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'

// The sample's profit factor is null when it has no losses to divide by;
// show that as ∞ like the other analytics stats, and '--' only with no wins.
function sampleHasNoLosses(sample) {
  return sample?.profit_factor == null && Number(sample?.avg_win) > 0 && !Number(sample?.avg_loss)
}
function sampleProfitFactor(sample) {
  if (sampleHasNoLosses(sample)) return '∞'
  return sample?.profit_factor == null ? '--' : formatProfitFactor(sample.profit_factor)
}

const props = defineProps({
  filterParams: {
    type: Object,
    default: () => ({})
  }
})

const HORIZON_OPTIONS = [50, 100, 250, 500, 1000]
const RUIN_OPTIONS = [0.1, 0.2, 0.25, 0.5]
const SIZE_OPTIONS = [0.5, 1, 2, 3, 5]

const { isProUser, isTierResolved, showProLock } = useProAccess()
const { isDark } = useDarkMode()

const loading = ref(false)
const initialLoading = ref(true)
const loadError = ref('')
const response = ref(null)
const startingBalance = ref(null)
const horizon = ref(100)
const ruinPct = ref(0.5)
const sizeMultiplier = ref(1)
const { open, toggle } = useCollapsibleSection('analytics.monte-carlo')
// Filters can change while collapsed; refetch on the next expand
let staleWhileCollapsed = false
// Once the trader types a balance, keep it across filter changes
const userSetBalance = ref(false)
let applyingDefault = false
let fetchSeq = 0
let debounceTimer = null

const chartCanvas = ref(null)
let chartInstance = null

const result = computed(() => response.value?.result || null)

const balanceSourceLabel = computed(() => {
  if (!response.value) return ''
  if (userSetBalance.value) return 'Custom balance'
  return response.value.default_starting_balance_source === 'accounts'
    ? 'From your accounts\' initial balances'
    : 'Default; set your real balance for accurate ruin odds'
})

const ruinClass = computed(() => {
  const value = result.value?.risk_of_ruin ?? 0
  if (value >= 0.1) return 'text-danger'
  if (value >= 0.01) return 'text-warning'
  return 'text-success'
})

function formatMoney(value, digits = 0) {
  const num = Number(value) || 0
  const abs = Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return `${num < 0 ? '-' : ''}$${abs}`
}

function formatSignedMoney(value, digits = 0) {
  const num = Number(value) || 0
  const prefix = num > 0 ? '+' : num < 0 ? '-' : ''
  return `${prefix}${formatMoney(Math.abs(num), digits)}`
}

function formatPercent(value) {
  const num = Number(value) || 0
  if (num > 0 && num < 0.001) return '<0.1%'
  if (num < 1 && num > 0.999) return '>99.9%'
  return `${(num * 100).toFixed(num < 0.1 && num > 0 ? 1 : 0)}%`
}

function ruinRateClass(value) {
  if (value >= 0.1) return 'text-danger'
  if (value >= 0.01) return 'text-warning'
  return 'text-gray-900 dark:text-white'
}

const bufferUsedLabel = computed(() => {
  const r = result.value
  if (!r) return ''
  const buffer = r.inputs.starting_balance - r.inputs.ruin_level
  if (buffer <= 0) return ''
  const pct = (r.max_drawdown.p95 / buffer) * 100
  return pct < 1 ? 'under 1%' : `${Math.round(pct)}%`
})

function pnlClass(value) {
  const num = Number(value) || 0
  if (num > 0) return 'text-success'
  if (num < 0) return 'text-danger'
  return 'text-gray-900 dark:text-white'
}

async function fetchData() {
  if (!isTierResolved.value || !isProUser.value) return
  if (!open.value) {
    staleWhileCollapsed = true
    return
  }
  staleWhileCollapsed = false
  const seq = ++fetchSeq
  loading.value = true
  loadError.value = ''
  try {
    const params = {
      ...props.filterParams,
      horizon: horizon.value,
      ruin_pct: ruinPct.value,
      size_multiplier: sizeMultiplier.value
    }
    if (userSetBalance.value && Number(startingBalance.value) > 0) {
      params.starting_balance = startingBalance.value
    }
    const { data } = await api.get('/analytics/monte-carlo', { params })
    if (seq !== fetchSeq) return
    response.value = data
    if (!userSetBalance.value) {
      applyingDefault = true
      startingBalance.value = Math.round(data.default_starting_balance)
      applyingDefault = false
    }
  } catch (error) {
    if (seq !== fetchSeq) return
    console.error('[MONTE-CARLO] Failed to load simulation:', error)
    loadError.value = error.response?.data?.error || 'Unable to run the simulation right now. Please try again.'
  } finally {
    if (seq === fetchSeq) {
      loading.value = false
      initialLoading.value = false
      await nextTick()
      renderChart()
    }
  }
}

function scheduleFetch(delay = 400) {
  clearTimeout(debounceTimer)
  debounceTimer = setTimeout(fetchData, delay)
}

// Parse any CSS color into rgba() with the given alpha
function withAlpha(color, alpha) {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return color
  ctx.fillStyle = color
  const hex = ctx.fillStyle
  if (!hex.startsWith('#')) return color
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function renderChart() {
  if (chartInstance) {
    chartInstance.destroy()
    chartInstance = null
  }
  if (!chartCanvas.value || !result.value) return
  const ctx = chartCanvas.value.getContext('2d')
  if (!ctx) return

  const dark = isDark.value || document.documentElement.classList.contains('dark')
  const textColor = dark ? '#D1D5DB' : '#4B5563'
  const gridColor = dark ? 'rgba(75, 85, 99, 0.35)' : 'rgba(229, 231, 235, 0.9)'
  const primary = getComputedStyle(document.documentElement).getPropertyValue('--color-primary-500').trim() || '#F0812A'

  const bands = result.value.bands
  const labels = bands.map((band) => band.trade)
  const ruinLevel = result.value.inputs.ruin_level
  const line = (key) => bands.map((band) => band[key])
  const lowest = Math.min(...line('p5'))
  const highest = Math.max(...line('p95'))
  const showRuinLine = ruinLevel >= lowest - (highest - lowest) * 0.5

  chartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: '5th percentile', data: line('p5'), borderColor: 'transparent', pointRadius: 0, fill: false },
        { label: '95th percentile', data: line('p95'), borderColor: 'transparent', backgroundColor: withAlpha(primary, 0.12), pointRadius: 0, fill: 0 },
        { label: '25th percentile', data: line('p25'), borderColor: 'transparent', pointRadius: 0, fill: false },
        { label: '75th percentile', data: line('p75'), borderColor: 'transparent', backgroundColor: withAlpha(primary, 0.24), pointRadius: 0, fill: 2 },
        { label: 'Median', data: line('p50'), borderColor: primary, borderWidth: 2, pointRadius: 0, fill: false },
        // The ruin line is only drawn when it sits near the simulated range;
        // far below it would squash the fan into a flat line.
        ...(showRuinLine
          ? [{
              label: 'Ruin level',
              data: labels.map(() => ruinLevel),
              borderColor: '#dc2626',
              borderDash: [5, 4],
              borderWidth: 1.5,
              pointRadius: 0,
              fill: false
            }]
          : [])
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          filter: (item) => item.dataset.label !== 'Ruin level' || item.dataIndex === 0,
          itemSort: (a, b) => b.parsed.y - a.parsed.y,
          callbacks: {
            title: (items) => `After ${items[0]?.label} trades`,
            label: (context) => `${context.dataset.label}: ${formatMoney(context.parsed.y)}`
          }
        }
      },
      scales: {
        x: {
          title: { display: true, text: 'Trades', color: textColor },
          ticks: { color: textColor, maxTicksLimit: 8 },
          grid: { display: false }
        },
        y: {
          ticks: { color: textColor, callback: (value) => formatMoney(value) },
          grid: { color: gridColor }
        }
      }
    }
  })
}

watch(
  () => [isTierResolved.value, isProUser.value],
  ([resolved, pro]) => {
    if (resolved && pro) fetchData()
  },
  { immediate: true }
)

watch(() => JSON.stringify(props.filterParams || {}), () => scheduleFetch(0))
watch([horizon, ruinPct, sizeMultiplier], () => scheduleFetch(0))
watch(open, async (isOpen) => {
  if (!isOpen) {
    if (chartInstance) {
      chartInstance.destroy()
      chartInstance = null
    }
    return
  }
  if (staleWhileCollapsed || !response.value) {
    fetchData()
  } else {
    await nextTick()
    renderChart()
  }
})
watch(startingBalance, () => {
  if (applyingDefault) return
  userSetBalance.value = true
  if (Number(startingBalance.value) > 0) scheduleFetch()
}, { flush: 'sync' })
watch(isDark, async () => {
  await nextTick()
  renderChart()
})

onBeforeUnmount(() => {
  clearTimeout(debounceTimer)
  if (chartInstance) {
    chartInstance.destroy()
    chartInstance = null
  }
})
</script>
