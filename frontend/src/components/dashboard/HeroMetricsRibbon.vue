<template>
  <!-- @container: the ribbon lays itself out by its OWN width, not the
       viewport. This matters because the dashboard's news rail steals
       320-384px from the main column at lg+, so a viewport-based breakpoint
       would flip the ribbon to its cramped 4-across row while it's actually
       narrow. Container queries flip only when the ribbon itself is wide
       enough, with or without the rail present. -->
  <div class="@container card-dense relative overflow-hidden">
    <!-- Subtle grid background for command-center feel -->
    <div class="absolute inset-0 opacity-[0.04] dark:opacity-[0.08] pointer-events-none" aria-hidden="true">
      <div class="w-full h-full" style="background-image: linear-gradient(rgba(120,120,120,0.6) 1px, transparent 1px), linear-gradient(90deg, rgba(120,120,120,0.6) 1px, transparent 1px); background-size: 24px 24px;" />
    </div>

    <div class="relative card-dense-body">
      <div class="flex flex-col @3xl:flex-row gap-4 @3xl:gap-6 @3xl:items-stretch">
        <!-- Hero P&L: full row on mobile, ~40% on desktop. min-w-0 lets the
             number shrink to fit inside the flex item instead of pushing
             out into the sub-stats. The number itself uses whitespace-nowrap
             (never truncated) and a length-aware size class so it always
             reads completely. The bar chart is hidden below xl since the
             number takes priority for available space. -->
        <div class="@3xl:flex-[2] min-w-0 flex flex-col" data-onboarding-metric="net-result" :data-metric-spotlight="spotlight === 'net-result' ? '' : undefined">
          <div class="flex items-baseline justify-between mb-1 gap-2">
            <span class="text-label whitespace-nowrap">{{ rMode ? 'Net R' : 'Net P&L' }}</span>
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap truncate">{{ rangeLabel }}</span>
              <!-- $ / R toggle: lets the ribbon be shared without dollar values -->
              <div class="inline-flex shrink-0 rounded-md border border-gray-200 dark:border-gray-700 overflow-hidden text-xs font-medium" role="group" aria-label="Display values in dollars or R-multiples">
                <button
                  type="button"
                  class="segment"
                  :class="!rMode ? 'segment-active' : ''"
                  :aria-pressed="!rMode"
                  @click="emit('update:rMode', false)"
                >$</button>
                <button
                  type="button"
                  class="segment"
                  :class="rMode ? 'segment-active' : ''"
                  :aria-pressed="rMode"
                  @click="emit('update:rMode', true)"
                >R</button>
              </div>
            </div>
          </div>
          <!-- Value block is bottom-anchored with mt-auto so the hero number,
               win-rate, profit-factor and streak all share a virtual row at
               the bottom of the ribbon (the outer flex uses items-stretch so
               every column has the same height). The sub-text below the
               number lines up with each column's own sub-text. -->
          <div class="mt-auto pt-1">
            <div class="flex items-end gap-4 min-w-0">
              <div
                class="text-mono-num font-semibold tracking-tight leading-none whitespace-nowrap"
                :class="[pnlValueClass, pnlSizeClass]"
              >
                {{ heroDisplay }}
              </div>
              <!-- Recent daily P&L bars: distinct from the cumulative equity
                   curve below — shows per-day rhythm and magnitude. Shown
                   from @xl (576px ribbon) so it appears in the roomy STACKED
                   hero row too, not only the wide horizontal layout — it sits
                   beside the number as a sparkline whenever there's room. -->
              <div
                v-if="dailyBarValues.length >= 2"
                class="hidden @xl:flex flex-1 min-w-0 items-center pb-1"
              >
                <MiniBarChart
                  :values="dailyBarValues"
                  :labels="dailyBarLabels"
                  :height="40"
                  fill
                  class="w-full"
                />
              </div>
            </div>
            <div class="mt-1 text-xs text-gray-500 dark:text-gray-400 text-mono-num">
              <span v-if="totalTrades > 0">
                {{ totalTrades }} {{ totalTrades === 1 ? 'trade' : 'trades' }}<!--
                --><span v-if="tradingDays > 0"> · {{ tradingDays }} {{ tradingDays === 1 ? 'day' : 'days' }}</span><!--
                --><span v-if="totalCosts > 0 && !rMode"> · {{ formatCurrency(totalCosts) }} costs</span>
              </span>
              <span v-else class="italic">Import trades to see your P&amp;L</span>
            </div>
          </div>
        </div>

        <!-- Sub-stats: four cells (2x2 on a phone-width ribbon, one row from
             @md, where Win Rate gets the extra width its W/L line needs),
             taking ~2/3 on desktop. Each cell is
             flex-col with the number pinned to the bottom via mt-auto so
             stat values line up even when a label wraps to two lines at
             narrow widths. Labels are allowed to wrap (no whitespace-nowrap)
             to keep them from overflowing into adjacent cells. -->
        <div class="grid grid-cols-2 gap-3 @md:grid-cols-[1.5fr_1fr_1fr_1fr] @sm:gap-4 @3xl:flex-[4] @3xl:gap-6 @3xl:border-l @3xl:border-gray-200 @3xl:dark:border-gray-700 @3xl:pl-4 @4xl:pl-6">
          <div class="flex flex-col min-w-0" data-onboarding-metric="win-rate" :data-metric-spotlight="spotlight === 'win-rate' ? '' : undefined">
            <div class="text-label mb-1">Win Rate</div>
            <div class="mt-auto pt-1">
              <div class="text-mono-num text-lg @sm:text-xl @3xl:text-2xl @4xl:text-3xl font-semibold tracking-tight" :class="winRateClass">
                {{ totalTrades > 0 ? formatPercent(winRate) : '—' }}<span v-if="totalTrades > 0" class="text-xs font-normal text-gray-500 dark:text-gray-400"> incl. BE</span>
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 text-mono-num mt-0.5 truncate">
                <span v-if="totalTrades > 0">{{ winningTrades }}W · {{ losingTrades }}L<span v-if="breakevenTrades > 0"> · {{ formatPercent(winRateExcludingBe) }} excl. BE</span></span>
                <span v-else>—</span>
              </div>
            </div>
          </div>

          <div class="flex flex-col min-w-0 @3xl:border-l @3xl:border-gray-200 @3xl:dark:border-gray-700 @3xl:pl-4 @4xl:pl-6" data-onboarding-metric="profit-factor" :data-metric-spotlight="spotlight === 'profit-factor' ? '' : undefined">
            <div class="text-label mb-1">Profit Factor</div>
            <div class="mt-auto pt-1">
              <div class="text-mono-num text-lg @sm:text-xl @3xl:text-2xl @4xl:text-3xl font-semibold tracking-tight" :class="profitFactorClass">
                {{ profitFactorDisplay }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">
                <span v-if="profitFactorDisplay === '∞'">No losses</span>
                <span v-else-if="profitFactor >= 2">Strong</span>
                <span v-else-if="profitFactor >= 1.3">Solid</span>
                <span v-else-if="profitFactor >= 1">Marginal</span>
                <span v-else-if="totalTrades > 0">Losing</span>
                <span v-else>—</span>
              </div>
            </div>
          </div>

          <div class="flex flex-col min-w-0 @3xl:border-l @3xl:border-gray-200 @3xl:dark:border-gray-700 @3xl:pl-4 @4xl:pl-6" data-onboarding-metric="streak" :data-metric-spotlight="spotlight === 'streak' ? '' : undefined">
            <div class="text-label mb-1">Streak</div>
            <div class="mt-auto pt-1">
              <div class="flex items-baseline gap-1 min-w-0">
                <div
                  class="text-mono-num text-lg @sm:text-xl @3xl:text-2xl @4xl:text-3xl font-semibold tracking-tight"
                  :class="streakClass"
                  :title="streakTooltip"
                >
                  {{ streakDisplay }}
                </div>
                <!-- "2L days" read as a cryptic unit; spell out win/loss -->
                <span v-if="currentStreak !== 0" class="text-xs text-gray-500 dark:text-gray-400 lowercase whitespace-nowrap">
                  {{ currentStreak > 0 ? 'win' : 'loss' }} {{ Math.abs(currentStreak) === 1 ? 'day' : 'days' }}
                </span>
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 text-mono-num mt-0.5 truncate" v-if="bestWinStreak > 0" title="Longest run of consecutive winning days">
                best {{ bestWinStreak }}W
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5" v-else>—</div>
            </div>
          </div>

          <!-- Performance score: one number here; its six factors open below. -->
          <button
            type="button"
            class="group flex flex-col min-w-0 rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 @3xl:border-l @3xl:border-gray-200 @3xl:dark:border-gray-700 @3xl:pl-4 @4xl:pl-6"
            :class="scoreReady ? 'cursor-pointer' : 'cursor-default'"
            :disabled="!scoreReady"
            :aria-expanded="scoreReady ? scoreOpen : undefined"
            aria-controls="performance-score-details"
            :title="scoreReady ? 'Show what makes up your performance score' : scorePendingTitle"
            data-testid="performance-score"
            data-tour="performance-score"
            :data-tour-empty="!scoreReady"
            data-onboarding-metric="score"
            :data-metric-spotlight="spotlight === 'score' ? '' : undefined"
            @click="toggleScore"
          >
            <div class="text-label mb-1">Score</div>
            <div class="mt-auto pt-1">
              <div class="flex items-baseline gap-1 min-w-0">
                <span class="text-mono-num text-lg @sm:text-xl @3xl:text-2xl @4xl:text-3xl font-semibold tracking-tight" :class="scoreClass">
                  {{ scoreReady ? score.score : '—' }}
                </span>
                <span v-if="scoreReady" class="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">/ 100</span>
              </div>
              <div class="mt-0.5 flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
                <template v-if="scoreReady">
                  <span class="truncate group-hover:text-gray-700 dark:group-hover:text-gray-200">{{ score.bandLabel }}</span>
                  <ChevronDownIcon class="h-3 w-3 shrink-0 transition-transform" :class="scoreOpen ? 'rotate-180' : ''" aria-hidden="true" />
                </template>
                <span v-else class="text-mono-num truncate">{{ scorePendingLabel }}</span>
              </div>
            </div>
          </button>
        </div>
      </div>

      <div
        v-if="scoreReady && scoreOpen"
        id="performance-score-details"
        class="mt-4 pt-3 border-t border-dashed border-gray-200 dark:border-gray-700"
      >
        <PerformanceScoreBreakdown :score="score" />
      </div>

      <!-- Today strip (when there is activity today) -->
      <div
        v-if="todayTradeCount > 0"
        class="mt-4 pt-3 border-t border-dashed border-gray-200 dark:border-gray-700 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs"
      >
        <span class="text-label">Today</span>
        <span class="text-data-secondary text-mono-num">
          {{ todayTradeCount }} {{ todayTradeCount === 1 ? 'trade' : 'trades' }}
        </span>
        <span class="text-mono-num font-medium" :class="todayPnlClass">
          {{ rMode ? formatSignedR(todayR) : formatSignedCurrency(todayPnl) }}
        </span>
        <span class="text-gray-500 dark:text-gray-400 text-mono-num" v-if="avgDailyTrades > 0">
          avg {{ formatDecimal(avgDailyTrades, { digits: 1 }) }}/day
        </span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { winRateClass as winRateTone, profitFactorClass as profitFactorTone } from '@/utils/metricTone'
import { computed, ref } from 'vue'
import { ChevronDownIcon } from '@heroicons/vue/20/solid'
import MiniBarChart from '@/components/common/MiniBarChart.vue'
import PerformanceScoreBreakdown from '@/components/dashboard/PerformanceScoreBreakdown.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal, formatPercent, formatProfitFactor } from '@/utils/formatters'
import { formatR } from '@/utils/rFormat'

const props = defineProps({
  spotlight: { type: String, default: null },
  analytics: {
    type: Object,
    required: true,
    default: () => ({ summary: {}, dailyPnL: [] })
  },
  rangeLabel: {
    type: String,
    default: 'All Time'
  },
  // When true, the hero number and daily bars show R-multiples instead of
  // dollar values so the ribbon can be shared without exposing account size.
  rMode: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['update:rMode'])

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()

// R-multiples are unitless; show a signed value with a trailing R.
function formatSignedR(value) {
  return formatR(Number(value) || 0)
}

const summary = computed(() => props.analytics?.summary || {})

// Performance score (`performanceScore` on the analytics payload; absent on
// older backends). Collapsed by default; the choice is remembered per browser.
const SCORE_OPEN_KEY = 'dashboard_score_expanded'
const score = computed(() => props.analytics?.performanceScore || null)
const scoreReady = computed(() => !!score.value?.ready && Number.isFinite(score.value?.score))
const scoreOpen = ref(readScoreOpen())

function readScoreOpen() {
  try {
    return localStorage.getItem(SCORE_OPEN_KEY) === 'true'
  } catch {
    return false
  }
}

function toggleScore() {
  if (!scoreReady.value) return
  scoreOpen.value = !scoreOpen.value
  try {
    localStorage.setItem(SCORE_OPEN_KEY, String(scoreOpen.value))
  } catch {
    // Private mode or blocked storage: the toggle still works for this visit.
  }
}

const scoreClass = computed(() => {
  if (!scoreReady.value) return 'text-gray-400 dark:text-gray-500'
  if (score.value.score >= 65) return 'text-green-700 dark:text-green-400'
  if (score.value.score < 35) return 'text-red-600 dark:text-red-400'
  return 'text-gray-900 dark:text-white'
})

const scorePendingLabel = computed(() => {
  if (!score.value) return '—'
  return `${score.value.tradesCounted || 0}/${score.value.minTrades || 20} trades`
})

const scorePendingTitle = computed(() => {
  if (!score.value) return ''
  return `Your performance score appears once this period has ${score.value.minTrades || 20} closed trades.`
})

const netPnl = computed(() => parseFloat(summary.value.totalNetPnL ?? summary.value.totalPnL ?? 0) || 0)
// Total R across trades with a defined stop loss (NULL r_value trades are
// excluded server-side, matching the analytics performance endpoint).
const totalR = computed(() => parseFloat(summary.value.totalRValue ?? summary.value.total_r_value ?? 0) || 0)

// The active hero metric: drives both the displayed string and the sign-based
// color/size classes so $ and R modes share one code path.
const heroSign = computed(() => props.rMode ? totalR.value : netPnl.value)
const heroDisplay = computed(() => props.rMode ? formatSignedR(totalR.value) : formatSignedCurrency(netPnl.value))
const totalTrades = computed(() => parseInt(summary.value.totalTrades) || 0)
const winningTrades = computed(() => parseInt(summary.value.winningTrades) || 0)
const losingTrades = computed(() => parseInt(summary.value.losingTrades) || 0)
const tradingDays = computed(() => parseInt(summary.value.tradingDays) || 0)
const totalCosts = computed(() => parseFloat(summary.value.totalCosts) || 0)

const winRate = computed(() => {
  if (totalTrades.value === 0) return 0
  return (winningTrades.value / totalTrades.value) * 100
})

// Win rate among decisive (non-breakeven) trades only.
const winRateExcludingBe = computed(() => {
  const decisive = winningTrades.value + losingTrades.value
  if (decisive === 0) return 0
  return (winningTrades.value / decisive) * 100
})
const breakevenTrades = computed(() => parseInt(summary.value.breakevenTrades) || 0)

const profitFactor = computed(() => parseFloat(summary.value.profitFactor) || 0)
const profitFactorDisplay = computed(() => {
  if (totalTrades.value === 0) return '—'
  return formatProfitFactor(profitFactor.value)
})

const dailyPnL = computed(() => Array.isArray(props.analytics?.dailyPnL) ? props.analytics.dailyPnL : [])

// Derive streak metrics from daily P&L array (already returned by /trades/analytics).
// Keeps the dashboard one HTTP request — no separate /api/analytics/overview call.
const streakStats = computed(() => {
  const days = dailyPnL.value
  if (days.length === 0) {
    return { current: 0, bestWin: 0, worstLoss: 0, todayPnl: 0, todayR: 0, todayTrades: 0, avgDailyTrades: 0 }
  }
  let current = 0
  let bestWin = 0
  let worstLoss = 0
  let runResult = null
  let runLen = 0
  let totalTradeCount = 0

  const tagged = days.map(d => {
    const p = parseFloat(d.daily_pnl ?? d.dailyPnL ?? 0) || 0
    totalTradeCount += parseInt(d.trade_count ?? d.tradeCount ?? 0) || 0
    return p > 0 ? 'W' : (p < 0 ? 'L' : 'B')
  })

  for (let i = 0; i < tagged.length; i++) {
    const r = tagged[i]
    if (r === runResult) {
      runLen++
    } else {
      runResult = r
      runLen = 1
    }
    if (r === 'W' && runLen > bestWin) bestWin = runLen
    if (r === 'L' && runLen > worstLoss) worstLoss = runLen
  }

  // Current streak: take the run ending at the last day
  const lastResult = tagged[tagged.length - 1]
  let lastRunLen = 0
  for (let i = tagged.length - 1; i >= 0; i--) {
    if (tagged[i] === lastResult) lastRunLen++
    else break
  }
  current = lastResult === 'W' ? lastRunLen
    : lastResult === 'L' ? -lastRunLen
    : 0

  // Today's data (last entry, if it's today)
  const lastDay = days[days.length - 1]
  const todayPnl = parseFloat(lastDay?.daily_pnl ?? lastDay?.dailyPnL ?? 0) || 0
  const todayR = parseFloat(lastDay?.r_value ?? lastDay?.rValue ?? 0) || 0
  const todayTrades = parseInt(lastDay?.trade_count ?? lastDay?.tradeCount ?? 0) || 0

  // Is the last entry actually today? Compare as YYYY-MM-DD strings in LOCAL
  // time. toISOString returns UTC, which rolls forward in the evening for US
  // timezones and would otherwise misclassify Friday-evening data as Saturday.
  const lastDateStr = lastDay?.trade_date || lastDay?.tradeDate || ''
  const nowLocal = new Date()
  const todayStr = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`
  const isToday = String(lastDateStr).slice(0, 10) === todayStr

  const avgDailyTrades = days.length > 0 ? totalTradeCount / days.length : 0

  return {
    current,
    bestWin,
    worstLoss,
    todayPnl: isToday ? todayPnl : 0,
    todayR: isToday ? todayR : 0,
    todayTrades: isToday ? todayTrades : 0,
    avgDailyTrades
  }
})

const currentStreak = computed(() => streakStats.value.current)
const bestWinStreak = computed(() => streakStats.value.bestWin)
const todayPnl = computed(() => streakStats.value.todayPnl)
const todayTradeCount = computed(() => streakStats.value.todayTrades)
const avgDailyTrades = computed(() => streakStats.value.avgDailyTrades)

const streakDisplay = computed(() => {
  if (currentStreak.value === 0) return '—'
  const abs = Math.abs(currentStreak.value)
  return `${abs}${currentStreak.value > 0 ? 'W' : 'L'}`
})

const streakTooltip = computed(() => {
  if (currentStreak.value === 0) return 'No active streak'
  const abs = Math.abs(currentStreak.value)
  const kind = currentStreak.value > 0 ? 'winning' : 'losing'
  return `${abs} consecutive ${kind} ${abs === 1 ? 'day' : 'days'}`
})

const streakClass = computed(() => {
  if (currentStreak.value > 0) return 'text-green-700 dark:text-green-400'
  if (currentStreak.value < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-400 dark:text-gray-500'
})

const pnlValueClass = computed(() => {
  if (heroSign.value > 0) return 'text-green-700 dark:text-green-400 hero-glow-positive'
  if (heroSign.value < 0) return 'text-red-600 dark:text-red-400 hero-glow-negative'
  return 'text-gray-500 dark:text-gray-400'
})

// Scale the hero P&L font size by character count so the FULL number
// always reads. Sizes key off CONTAINER width (@-variants), not the
// viewport. @4xl (896px ribbon) is the "full desktop" tier — on a 1080p
// screen the main column with the news rail leaves the ribbon ~960px, so
// the biggest sizes deliberately land at @4xl (not higher) to keep that
// common case looking full. The number is never truncated — fitting it
// is always the priority.
const pnlSizeClass = computed(() => {
  const len = heroDisplay.value.length
  if (len >= 12) return 'text-xl @sm:text-2xl @3xl:text-3xl @4xl:text-4xl'    // e.g. +$1,234,567.89
  if (len >= 10) return 'text-2xl @sm:text-3xl @3xl:text-3xl @4xl:text-4xl'   // e.g. +$15,786.64
  if (len >= 8)  return 'text-2xl @sm:text-3xl @3xl:text-4xl'                 // e.g. +$1,234.56
  return 'text-3xl @sm:text-4xl @3xl:text-4xl @4xl:text-5xl'                  // shorter
})

const winRateClass = computed(() => {
  if (totalTrades.value === 0) return 'text-gray-400 dark:text-gray-500'
  return winRateTone(parseFloat(winRate.value))
})

const profitFactorClass = computed(() => {
  if (totalTrades.value === 0) return 'text-gray-400 dark:text-gray-500'
  return profitFactorTone(profitFactor.value)
})

const todayR = computed(() => streakStats.value.todayR)

const todayPnlClass = computed(() => {
  const v = props.rMode ? todayR.value : todayPnl.value
  if (v > 0) return 'text-green-700 dark:text-green-400'
  if (v < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-700 dark:text-gray-300'
})

// Recent daily P&L for the mini bar chart (last 30 trading days). Uses the
// per-day P&L — NOT cumulative — so it reads differently from the equity
// curve below and surfaces recent rhythm and volatility at a glance.
const recentDays = computed(() => dailyPnL.value.slice(-30))

const dailyBarValues = computed(() =>
  recentDays.value.map(d => props.rMode
    ? parseFloat(d.r_value ?? d.rValue ?? 0) || 0
    : parseFloat(d.daily_pnl ?? d.dailyPnL ?? 0) || 0)
)

const dailyBarLabels = computed(() =>
  recentDays.value.map(d => {
    const date = String(d.trade_date ?? d.tradeDate ?? '').slice(0, 10)
    const value = props.rMode
      ? parseFloat(d.r_value ?? d.rValue ?? 0) || 0
      : parseFloat(d.daily_pnl ?? d.dailyPnL ?? 0) || 0
    const formatted = props.rMode ? formatSignedR(value) : formatSignedCurrency(value)
    return date ? `${date}: ${formatted}` : formatted
  })
)
</script>

<style scoped>
[data-metric-spotlight] {
  border-radius: 0.375rem;
  box-shadow: 0 0 0 2px #0d9488, 0 0 0 5px #2dd4bf66;
  outline: 2px solid transparent;
}
</style>
