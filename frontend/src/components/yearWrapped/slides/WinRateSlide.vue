<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
        Execution Accuracy
      </p>

      <!-- Visual Win Rate Gauge (uses theme currentColor, never hardcoded hex) -->
      <div class="relative w-44 h-44 sm:w-56 sm:h-56 mx-auto gauge" :class="[liveToneClass, { 'is-done': gaugeDone }]">
        <svg class="w-full h-full -rotate-90" viewBox="0 0 100 100" aria-hidden="true">
          <circle
            cx="50"
            cy="50"
            r="44"
            fill="none"
            stroke="rgba(255,255,255,0.1)"
            stroke-width="8"
          />
          <circle
            cx="50"
            cy="50"
            r="44"
            fill="none"
            stroke="currentColor"
            stroke-width="8"
            stroke-linecap="round"
            :stroke-dasharray="`${arcLength} ${circumference}`"
            class="gauge-arc"
          />
          <!-- Bright head that rides the front of the arc while it fills -->
          <circle
            v-if="displayRate > 0.5"
            :cx="head.x"
            :cy="head.y"
            r="5"
            fill="white"
            class="gauge-head"
          />
        </svg>
        <div class="absolute inset-0 flex flex-col items-center justify-center">
          <div class="text-4xl sm:text-5xl font-black tabular-nums gauge-number" :class="liveToneClass">
            {{ formatPercent(displayRate, { digits: 1 }) }}
          </div>
          <div class="text-xs text-white/55 mt-1">win rate</div>
        </div>
      </div>

      <div class="space-y-2">
        <p class="text-lg sm:text-xl font-semibold text-white">
          {{ winRateMessage }}
        </p>
        <VerdictBadge :verdict="verdict('winRate')" />
      </div>

      <!-- Long vs Short Breakdown -->
      <div v-if="hasLongOrShort" class="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
        <div
          v-if="longSide.trades > 0"
          class="wr-card rounded-xl p-5 text-left"
          :class="sideClass('long')"
        >
          <div class="flex items-center justify-between">
            <span class="text-xs uppercase tracking-wider font-semibold text-green-400">Long</span>
            <span class="text-xs text-white/50 tabular-nums">{{ longSide.trades }} trades</span>
          </div>
          <div class="flex items-baseline justify-between mt-3">
            <span class="text-2xl font-bold tabular-nums text-white">
              {{ formatPercent(longSide.winRate, { digits: 1 }) }}
            </span>
            <span
              class="text-sm font-semibold tabular-nums"
              :class="longSide.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
            >
              {{ formatSignedCurrency(longSide.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
          </div>
        </div>

        <div
          v-if="shortSide.trades > 0"
          class="wr-card rounded-xl p-5 text-left"
          :class="sideClass('short')"
        >
          <div class="flex items-center justify-between">
            <span class="text-xs uppercase tracking-wider font-semibold text-red-400">Short</span>
            <span class="text-xs text-white/50 tabular-nums">{{ shortSide.trades }} trades</span>
          </div>
          <div class="flex items-baseline justify-between mt-3">
            <span class="text-2xl font-bold tabular-nums text-white">
              {{ formatPercent(shortSide.winRate, { digits: 1 }) }}
            </span>
            <span
              class="text-sm font-semibold tabular-nums"
              :class="shortSide.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
            >
              {{ formatSignedCurrency(shortSide.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
          </div>
        </div>
      </div>

      <InsightCallout :verdicts="pick('sides', 'winRate')" :max="2" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatPercent } from '@/utils/formatters'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
const { verdict, cardClass, pick } = useWrappedAssessment()

const circumference = 2 * Math.PI * 44
const targetRate = computed(() => Math.max(0, Math.min(100, Number(props.data.winRate) || 0)))

// One animated value drives the ring, the number and the colour so they load in together
const displayRate = ref(0)
const gaugeDone = ref(false)
let rafId = null
let startTimer = null

const LOAD_DELAY_MS = 550
const LOAD_DURATION_MS = 2000

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3)
}

function runGauge() {
  startTimer = setTimeout(() => {
    const start = performance.now()
    const tick = (now) => {
      const t = Math.min(1, (now - start) / LOAD_DURATION_MS)
      displayRate.value = targetRate.value * easeOutCubic(t)
      if (t < 1) {
        rafId = requestAnimationFrame(tick)
      } else {
        displayRate.value = targetRate.value
        gaugeDone.value = true
      }
    }
    rafId = requestAnimationFrame(tick)
  }, LOAD_DELAY_MS)
}

onMounted(runGauge)
onBeforeUnmount(() => {
  if (rafId) cancelAnimationFrame(rafId)
  if (startTimer) clearTimeout(startTimer)
})

const arcLength = computed(() => (displayRate.value / 100) * circumference)

const head = computed(() => {
  const angle = (displayRate.value / 100) * Math.PI * 2
  return { x: 50 + 44 * Math.cos(angle), y: 50 + 44 * Math.sin(angle) }
})

function toneFor(rate) {
  if (rate >= 60) return 'text-green-400'
  if (rate >= 50) return 'text-primary-400'
  return 'text-red-400'
}

// Colour shifts as the number climbs past 50% and 60%
const liveToneClass = computed(() => toneFor(displayRate.value))

const winRateMessage = computed(() => {
  if (props.data.winRate >= 70) return 'Standout consistency all year.'
  if (props.data.winRate >= 60) return 'Strong execution edge.'
  if (props.data.winRate >= 50) return 'More winners than losers.'
  if (props.data.winRate >= 40) return 'Selective payoff-driven profile.'
  return 'Focus on risk-reward and selectivity.'
})

const longSide = computed(() => props.data.breakdown?.sides?.long || { trades: 0, winRate: 0, totalPnL: 0 })
const shortSide = computed(() => props.data.breakdown?.sides?.short || { trades: 0, winRate: 0, totalPnL: 0 })
// Highlight whichever side the long/short verdict is about
function sideClass(side) {
  const v = verdict('sides')
  if (!v) return ''
  return v.title.toLowerCase().startsWith(side) ? cardClass('sides') : ''
}

const hasLongOrShort = computed(() => longSide.value.trades > 0 || shortSide.value.trades > 0)
</script>

<style scoped>
.gauge svg {
  filter: drop-shadow(0 0 14px currentColor);
}
.gauge-arc,
.gauge-number {
  transition: color 0.4s ease;
}
.gauge-head {
  filter: drop-shadow(0 0 6px white);
  transition: opacity 0.5s ease;
}
.gauge.is-done .gauge-head {
  opacity: 0;
}
.gauge.is-done .gauge-number {
  animation: number-settle 0.5s cubic-bezier(0.34, 1.56, 0.64, 1);
}
@keyframes number-settle {
  0% { transform: scale(1); }
  45% { transform: scale(1.12); }
  100% { transform: scale(1); }
}
.gauge::after {
  content: '';
  position: absolute;
  inset: -10px;
  border-radius: 9999px;
  border: 1px solid currentColor;
  opacity: 0;
}
.gauge.is-done::after {
  animation: ring-pulse 2.6s ease-out infinite;
}
@keyframes ring-pulse {
  0% { transform: scale(0.9); opacity: 0.45; }
  100% { transform: scale(1.25); opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .gauge.is-done::after,
  .gauge.is-done .gauge-number { animation: none; }
}
</style>
