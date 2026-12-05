<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-2">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Year Over Year
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white">
          {{ data.year - 1 }} vs. {{ data.year }}
        </h2>
      </div>

      <div v-if="data.comparison?.hasPreviousYear" class="space-y-4">
        <!-- P&L Comparison -->
        <div :class="cardClass('yoyPnL')" class="wr-card rounded-xl p-6 space-y-4">
          <div class="text-xs uppercase tracking-wider text-white/55">Total P&amp;L</div>
          <VerdictBadge :verdict="verdict('yoyPnL')" />

          <div class="flex items-center justify-center gap-4 sm:gap-8">
            <div class="text-center">
              <div class="text-xs text-white/50 mb-1 tabular-nums">{{ data.year - 1 }}</div>
              <div
                class="text-xl sm:text-3xl font-bold tabular-nums"
                :class="data.comparison.previousYearPnL >= 0 ? 'text-green-400' : 'text-red-400'"
              >
                {{ formatSignedCurrency(data.comparison.previousYearPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
              </div>
            </div>

            <svg class="w-5 h-5 text-white/35 flex-shrink-0 yoy-arrow" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3" />
            </svg>

            <div class="text-center">
              <div class="text-xs text-white/50 mb-1 tabular-nums">{{ data.year }}</div>
              <div
                class="text-xl sm:text-3xl font-bold tabular-nums"
                :class="data.comparison.currentYearPnL >= 0 ? 'text-green-400' : 'text-red-400'"
              >
                <AnimatedNumber :value="Number(data.comparison.currentYearPnL) || 0" :duration="1600" :delay="700" :format="v => formatSignedCurrency(v, { minimumFractionDigits: 0, maximumFractionDigits: 0 })" />
              </div>
            </div>
          </div>

          <div v-if="data.comparison.pnlGrowthPercent !== null" class="pt-1 text-sm">
            <span
              class="text-lg font-bold tabular-nums inline-block wr-pop"
              style="--d: 2s"
              :class="data.comparison.pnlGrowthPercent >= 0 ? 'text-green-400' : 'text-red-400'"
            >
              {{ formatPercent(data.comparison.pnlGrowthPercent, { digits: 1, showSign: true }) }}
            </span>
            <span class="text-white/60 ml-1.5">{{ data.comparison.pnlGrowthPercent >= 0 ? 'improvement' : 'change' }}</span>
          </div>
        </div>

        <!-- Trade Volume & Win Rate Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 wr-cascade">
          <div class="wr-card rounded-xl p-5 space-y-3">
            <div class="text-xs uppercase tracking-wider text-white/55">Trade Volume</div>
            <div class="flex items-center justify-center gap-3 tabular-nums">
              <span class="text-xl font-bold text-white/70">{{ data.comparison.previousYearTrades }}</span>
              <svg class="w-4 h-4 text-white/35" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3" />
              </svg>
              <span class="text-2xl font-bold text-white">{{ data.comparison.currentYearTrades }}</span>
            </div>
            <div v-if="data.comparison.tradeGrowthPercent !== null" class="text-xs text-white/60 tabular-nums">
              <span class="font-semibold text-primary-400">
                {{ formatPercent(data.comparison.tradeGrowthPercent, { digits: 1, showSign: true }) }}
              </span>
              {{ data.comparison.tradeGrowthPercent >= 0 ? 'more active' : 'more selective' }}
            </div>
          </div>

          <div :class="cardClass('yoyWinRate')" class="wr-card rounded-xl p-5 space-y-3">
            <div class="text-xs uppercase tracking-wider text-white/55">Win Rate</div>
          <VerdictBadge :verdict="verdict('yoyWinRate')" />
            <div class="flex items-center justify-center gap-3 tabular-nums">
              <span class="text-xl font-bold text-white/70">{{ formatPercent(data.comparison.previousYearWinRate, { digits: 1 }) }}</span>
              <svg class="w-4 h-4 text-white/35" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3" />
              </svg>
              <span class="text-2xl font-bold text-white">{{ formatPercent(data.comparison.currentYearWinRate, { digits: 1 }) }}</span>
            </div>
            <div v-if="data.comparison.winRateChange !== undefined" class="text-xs tabular-nums">
              <span
                class="font-semibold"
                :class="data.comparison.winRateChange >= 0 ? 'text-green-400' : 'text-red-400'"
              >
                {{ formatPercent(data.comparison.winRateChange, { digits: 1, showSign: true }) }} pts
              </span>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="text-white/60">
        No previous year data to compare
      </div>

      <InsightCallout :verdicts="pick('yoyPnL', 'yoyWinRate')" :max="2" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatPercent } from '@/utils/formatters'

const { verdict, cardClass, pick } = useWrappedAssessment()

defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
</script>

<style scoped>
.yoy-arrow {
  animation: arrow-slide 1.6s ease-in-out infinite;
}
@keyframes arrow-slide {
  0%, 100% { transform: translateX(-3px); opacity: 0.5; }
  50% { transform: translateX(4px); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .yoy-arrow { animation: none; }
}
</style>
