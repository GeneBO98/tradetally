<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-3xl mx-auto text-center space-y-6 wr-stagger">
      <div class="space-y-2">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Monthly Progression
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white">
          Your {{ data.year }} month by month
        </h2>
        <VerdictBadge :verdict="verdict('consistency')" />
      </div>

      <!-- Diverging Monthly P&L Chart around Zero Baseline -->
      <div class="wr-card rounded-xl p-4 sm:p-6 space-y-4" :class="cardClass('consistency')" data-no-tilt>
        <!-- Active Month Detail Strip -->
        <div class="h-6 flex items-center justify-between text-xs sm:text-sm text-white/70">
          <template v-if="activeMonth">
            <span class="font-semibold text-white">{{ activeMonth.monthName }} {{ data.year }}</span>
            <div class="flex items-center gap-3 tabular-nums">
              <span :class="activeMonth.pnl >= 0 ? 'text-green-400' : 'text-red-400'" class="font-semibold">
                {{ formatSignedCurrency(activeMonth.pnl, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
              </span>
              <span class="text-white/50">{{ activeMonth.trades }} trades</span>
              <span v-if="activeMonth.trades > 0" class="text-white/50">
                {{ formatPercent(activeMonth.winRate, { digits: 0 }) }} WR
              </span>
            </div>
          </template>
          <template v-else>
            <span class="text-white/45">Hover or tap a month for details</span>
            <span class="text-white/45 tabular-nums">{{ profitableMonths }} / {{ activeMonths }} green months</span>
          </template>
        </div>

        <!-- Diverging Bars (Top half = positive, Bottom half = negative) -->
        <div class="grid grid-cols-12 gap-1 sm:gap-2">
          <button
            v-for="(month, idx) in data.monthlyBreakdown"
            :key="month.month"
            type="button"
            @mouseenter="selectedMonth = month"
            @focus="selectedMonth = month"
            @click="selectedMonth = month"
            @mouseleave="selectedMonth = null"
            class="group flex flex-col items-center focus:outline-none"
            :aria-label="`${month.monthName}: ${formatSignedCurrency(month.pnl, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}, ${month.trades} trades`"
          >
            <!-- Positive Half -->
            <div class="w-full h-24 sm:h-28 flex items-end justify-center">
              <div
                v-if="month.pnl > 0"
                class="w-full max-w-[28px] rounded-t bg-green-500 group-hover:bg-green-400 transition-colors duration-300 wr-grow-y origin-bottom month-bar"
                :class="{ 'is-active': activeMonth?.month === month.month }"
                :style="{ height: getBarHeight(month.pnl) + '%', '--d': `${0.4 + idx * 0.07}s` }"
              />
            </div>

            <!-- Zero Axis -->
            <div class="w-full h-px bg-white/25" />

            <!-- Negative Half -->
            <div class="w-full h-24 sm:h-28 flex items-start justify-center">
              <div
                v-if="month.pnl < 0"
                class="w-full max-w-[28px] rounded-b bg-red-500 group-hover:bg-red-400 transition-colors duration-300 wr-grow-y origin-top month-bar"
                :class="{ 'is-active': activeMonth?.month === month.month }"
                :style="{ height: getBarHeight(month.pnl) + '%', '--d': `${0.4 + idx * 0.07}s` }"
              />
            </div>

            <!-- Month Label -->
            <span
              class="mt-2 text-[10px] sm:text-xs font-medium transition-colors"
              :class="activeMonth?.month === month.month ? 'text-white' : 'text-white/50'"
            >
              {{ getMonthAbbr(month.month) }}
            </span>
          </button>
        </div>

        <!-- Running total: the equity curve draws itself across the year -->
        <div v-if="cumulative.points" class="pt-2 border-t border-white/10">
          <div class="flex items-center justify-between text-xs text-white/50 mb-1">
            <span>Running total</span>
            <span
              class="font-semibold tabular-nums"
              :class="cumulative.final >= 0 ? 'text-green-400' : 'text-red-400'"
            >
              {{ formatSignedCurrency(cumulative.final, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
          </div>
          <svg class="w-full h-14 overflow-visible" viewBox="0 0 120 40" preserveAspectRatio="none" aria-hidden="true">
            <line x1="0" x2="120" :y1="cumulative.zeroY" :y2="cumulative.zeroY" stroke="rgba(255,255,255,0.15)" stroke-dasharray="2 2" vector-effect="non-scaling-stroke" />
            <polyline
              :points="cumulative.points"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linejoin="round"
              stroke-linecap="round"
              vector-effect="non-scaling-stroke"
              pathLength="1"
              class="equity-line"
              :class="cumulative.final >= 0 ? 'text-green-400' : 'text-red-400'"
            />
          </svg>
        </div>
      </div>

      <!-- Best and Worst Month -->
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div v-if="bestMonth" class="wr-card rounded-xl p-4 flex items-center justify-between text-left">
          <div>
            <div class="text-xs uppercase tracking-wider text-white/50">Best Month</div>
            <div class="text-lg font-bold text-white mt-0.5">{{ bestMonth.monthName }}</div>
          </div>
          <div class="text-right tabular-nums">
            <div class="text-lg font-bold text-green-400">
              {{ formatSignedCurrency(bestMonth.pnl, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </div>
            <div class="text-xs text-white/50">{{ bestMonth.trades }} trades</div>
          </div>
        </div>

        <div v-if="worstMonth && worstMonth.pnl < 0" class="wr-card rounded-xl p-4 flex items-center justify-between text-left">
          <div>
            <div class="text-xs uppercase tracking-wider text-white/50">Toughest Month</div>
            <div class="text-lg font-bold text-white mt-0.5">{{ worstMonth.monthName }}</div>
          </div>
          <div class="text-right tabular-nums">
            <div class="text-lg font-bold text-red-400">
              {{ formatSignedCurrency(worstMonth.pnl, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </div>
            <div class="text-xs text-white/50">{{ worstMonth.trades }} trades</div>
          </div>
        </div>
      </div>

      <InsightCallout :verdicts="pick('consistency')" :max="1" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import { ref, computed } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatPercent } from '@/utils/formatters'

const { verdict, cardClass, pick } = useWrappedAssessment()

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
const selectedMonth = ref(null)

const monthAbbrs = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function getMonthAbbr(month) {
  return monthAbbrs[month - 1] || ''
}

const activeMonth = computed(() => selectedMonth.value)

const maxAbsPnl = computed(() => {
  if (!props.data.monthlyBreakdown) return 1
  const values = props.data.monthlyBreakdown.map(m => Math.abs(m.pnl || 0))
  return Math.max(...values, 1)
})

function getBarHeight(pnl) {
  if (maxAbsPnl.value === 0 || !pnl) return 0
  const percentage = (Math.abs(pnl) / maxAbsPnl.value) * 100
  return Math.max(percentage, 6)
}

const bestMonth = computed(() => {
  if (!props.data.monthlyBreakdown) return null
  const profitable = props.data.monthlyBreakdown.filter(m => m.pnl > 0)
  if (profitable.length === 0) return null
  return profitable.reduce((best, m) => m.pnl > best.pnl ? m : best)
})

const worstMonth = computed(() => {
  if (!props.data.monthlyBreakdown) return null
  const losses = props.data.monthlyBreakdown.filter(m => m.pnl < 0)
  if (losses.length === 0) return null
  return losses.reduce((worst, m) => m.pnl < worst.pnl ? m : worst)
})

// Cumulative P&L as SVG polyline points in a 120 x 40 box (one column per month)
const cumulative = computed(() => {
  const months = props.data.monthlyBreakdown || []
  if (months.length < 2) return { points: '', final: 0, zeroY: 20 }
  let running = 0
  const values = months.map(m => (running += Number(m.pnl) || 0))
  const min = Math.min(0, ...values)
  const max = Math.max(0, ...values)
  const span = max - min || 1
  const y = v => 36 - ((v - min) / span) * 32
  const step = 120 / months.length
  const points = values.map((v, i) => `${(i + 0.5) * step},${y(v).toFixed(2)}`).join(' ')
  return { points, final: running, zeroY: y(0) }
})

const profitableMonths = computed(() => {
  if (!props.data.monthlyBreakdown) return 0
  return props.data.monthlyBreakdown.filter(m => m.pnl > 0).length
})

const activeMonths = computed(() => {
  if (!props.data.monthlyBreakdown) return 0
  return props.data.monthlyBreakdown.filter(m => m.trades > 0).length
})
</script>

<style scoped>
.month-bar {
  transition: filter 0.2s ease, box-shadow 0.2s ease;
}
.month-bar.is-active {
  filter: brightness(1.25);
  box-shadow: 0 0 16px rgba(255, 255, 255, 0.25);
}
.equity-line {
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
  filter: drop-shadow(0 0 4px currentColor);
  animation: equity-draw 2.2s cubic-bezier(0.4, 0, 0.2, 1) 1.2s forwards;
}
@keyframes equity-draw {
  to { stroke-dashoffset: 0; }
}
</style>
