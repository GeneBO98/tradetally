<template>
  <div class="card-dense h-full">
    <div class="px-4 py-3 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
      <h3 class="heading-card">Momentum</h3>
      <span class="text-xs text-gray-500 dark:text-gray-400">
        <template v-if="scope === 'day'">Last {{ stripCells.length }} days</template>
        <template v-else>Last {{ stripCells.length }} trades</template>
      </span>
    </div>
    <div class="card-dense-body">
      <!-- Empty state -->
      <div v-if="!hasData" class="text-center py-6">
        <p class="text-sm text-gray-600 dark:text-gray-400">
          Close a trade to start tracking your streak.
        </p>
      </div>

      <template v-else>
        <!-- Streak scope toggle: by-day (default) vs by-trade -->
        <div class="mb-3 segmented">
          <button
            type="button"
            @click="scope = 'day'"
            class="segment"
            :class="scope === 'day' ? 'segment-active' : ''"
          >
            By day
          </button>
          <button
            type="button"
            @click="scope = 'trade'"
            class="segment"
            :class="scope === 'trade' ? 'segment-active' : ''"
          >
            By trade
          </button>
        </div>

        <!-- Main streak -->
        <div class="flex items-baseline gap-3">
          <div
            class="stat-value"
            :class="streakClass"
            :title="`Breakeven ${scope === 'day' ? 'days' : 'trades'} are skipped: they neither extend nor end a streak`"
            data-testid="momentum-streak"
          >
            {{ streakLabel }}
          </div>
          <div class="text-xs text-gray-500 dark:text-gray-400">
            <template v-if="scope === 'day'">
              <div v-if="currentStreak > 0">{{ currentStreak === 1 ? 'winning day' : 'winning days' }} in a row</div>
              <div v-else-if="currentStreak < 0">{{ Math.abs(currentStreak) === 1 ? 'losing day' : 'losing days' }} in a row</div>
              <div v-else>no current streak</div>
            </template>
            <template v-else>
              <div v-if="currentStreak > 0">{{ currentStreak === 1 ? 'winning trade' : 'winning trades' }} in a row</div>
              <div v-else-if="currentStreak < 0">{{ Math.abs(currentStreak) === 1 ? 'losing trade' : 'losing trades' }} in a row</div>
              <div v-else>no current streak</div>
            </template>
          </div>
        </div>

        <!-- Recent strip: last N days OR last N trades -->
        <div class="mt-4">
          <div class="flex items-center gap-1">
            <div
              v-for="(cell, idx) in stripCells"
              :key="`cell-${idx}`"
              class="flex-1 h-8 rounded-sm transition-transform hover:scale-y-110"
              data-testid="momentum-cell"
              :class="cell.cellClass"
              :title="cell.title"
            />
          </div>
          <div class="mt-1 flex justify-between text-xs text-gray-400 dark:text-gray-500 text-mono-num">
            <span v-if="scope === 'day'">{{ stripCells[0]?.shortDate }}</span>
            <span v-else>oldest</span>
            <span v-if="scope === 'day'">{{ stripCells[stripCells.length - 1]?.shortDate }}</span>
            <span v-else>most recent</span>
          </div>
        </div>

        <!-- Best / worst -->
        <div class="mt-4 grid grid-cols-2 gap-3 text-xs">
          <div class="rounded-md border border-gray-200 dark:border-gray-700 px-3 py-2">
            <div class="text-label">Best streak</div>
            <div class="text-mono-num text-lg font-semibold text-green-700 dark:text-green-400" data-testid="momentum-best">
              {{ bestWinStreak }}W
            </div>
          </div>
          <div class="rounded-md border border-gray-200 dark:border-gray-700 px-3 py-2">
            <div class="text-label">Worst streak</div>
            <div class="text-mono-num text-lg font-semibold text-red-600 dark:text-red-400" data-testid="momentum-worst">
              {{ worstLossStreak }}L
            </div>
          </div>
        </div>

        <!-- Today vs avg -->
        <div v-if="hasToday" class="mt-3 flex items-center justify-between text-xs px-3 py-2 rounded-md bg-gray-50 dark:bg-gray-700/40">
          <div>
            <div class="text-label">Today</div>
            <div class="text-mono-num font-medium" :class="todayPnlClass">
              {{ formatSignedCurrency(todayPnl) }} · {{ todayTrades }} {{ todayTrades === 1 ? 'trade' : 'trades' }}
            </div>
          </div>
          <div class="text-right">
            <div class="text-label">vs avg</div>
            <div class="text-mono-num text-gray-700 dark:text-gray-300">
              {{ avgDailyTrades > 0 ? formatDecimal(avgDailyTrades, { digits: 1 }) : '—' }}/day
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal } from '@/utils/formatters'

// Streak numbers and strip outcomes come from the server
// (analytics.streaks, services/winLossStreaks.js): trades in exit-time order,
// days on their final exit day in the user's timezone, breakeven trades and
// days skipped. The same values feed the ribbon, Risk Signals and Analytics.
const props = defineProps({
  streaks: {
    type: Object,
    default: null
  },
  // Only used for the Today vs average row.
  dailyPnL: {
    type: Array,
    default: () => []
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()

const scope = ref('day') // 'day' | 'trade'

const activeScope = computed(() =>
  scope.value === 'trade' ? props.streaks?.byTrade : props.streaks?.byDay
)

const hasData = computed(() =>
  (props.streaks?.byTrade?.recent?.length || 0) > 0 || (props.streaks?.byDay?.recent?.length || 0) > 0
)

function outcomeClass(outcome) {
  if (outcome === 'win') return 'bg-green-500/80 dark:bg-green-500'
  if (outcome === 'loss') return 'bg-red-500/80 dark:bg-red-500'
  return 'bg-gray-300 dark:bg-gray-600'
}

const stripCells = computed(() => {
  const recent = Array.isArray(activeScope.value?.recent) ? activeScope.value.recent : []
  return recent.map(item => {
    const date = String(item.date || '').slice(0, 10)
    const pnl = parseFloat(item.pnl) || 0
    const suffix = item.outcome === 'breakeven' ? ', breakeven' : ''
    return {
      date,
      shortDate: date.slice(5).replace('-', '/'),
      cellClass: outcomeClass(item.outcome),
      title: scope.value === 'day'
        ? `${date}: ${formatSignedCurrency(pnl)} (${parseInt(item.trades) || 0}${suffix})`
        : `${date}: ${formatSignedCurrency(pnl)}${suffix}`
    }
  })
})

const currentStreak = computed(() => {
  const run = activeScope.value?.current
  const length = parseInt(run?.length) || 0
  if (run?.type === 'win') return length
  if (run?.type === 'loss') return -length
  return 0
})
const bestWinStreak = computed(() => parseInt(activeScope.value?.longestWin?.length) || 0)
const worstLossStreak = computed(() => parseInt(activeScope.value?.longestLoss?.length) || 0)

const todayStats = computed(() => {
  const days = (props.dailyPnL || []).map(d => ({
    date: String(d.trade_date || d.tradeDate || '').slice(0, 10),
    pnl: parseFloat(d.daily_pnl ?? d.dailyPnL ?? 0) || 0,
    count: parseInt(d.trade_count ?? d.tradeCount ?? 0) || 0
  }))
  let totalCount = 0
  for (const d of days) totalCount += d.count
  // Local date (NOT UTC) — toISOString rolls forward into tomorrow's date
  // for US timezones in the evening.
  const nowLocal = new Date()
  const todayStr = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`
  const last = days[days.length - 1]
  const hasToday = last ? last.date === todayStr : false
  return {
    todayPnl: hasToday ? last.pnl : 0,
    todayTrades: hasToday ? last.count : 0,
    avgDailyTrades: days.length > 0 ? totalCount / days.length : 0,
    hasToday
  }
})

const hasToday = computed(() => scope.value === 'day' && todayStats.value.hasToday)
const todayPnl = computed(() => todayStats.value.todayPnl)
const todayTrades = computed(() => todayStats.value.todayTrades)
const avgDailyTrades = computed(() => todayStats.value.avgDailyTrades)

const streakLabel = computed(() => {
  if (currentStreak.value === 0) return '—'
  return `${Math.abs(currentStreak.value)}${currentStreak.value > 0 ? 'W' : 'L'}`
})

const streakClass = computed(() => {
  if (currentStreak.value > 0) return 'text-green-700 dark:text-green-400'
  if (currentStreak.value < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-400 dark:text-gray-500'
})

const todayPnlClass = computed(() => {
  if (todayPnl.value > 0) return 'text-green-700 dark:text-green-400'
  if (todayPnl.value < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-700 dark:text-gray-300'
})
</script>
