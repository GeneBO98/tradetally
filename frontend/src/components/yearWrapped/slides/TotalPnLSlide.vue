<template>
  <div
    class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12"
  >
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-3">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400 flex items-center justify-center gap-2">
          <span>Net Performance</span>
          <VerdictBadge :verdict="verdict('totalPnL')" />
        </p>
        <div
          class="text-5xl sm:text-7xl font-black tabular-nums tracking-tight leading-none wr-glow pnl-hero"
          :class="data.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
        >
          <AnimatedNumber :value="data.totalPnL || 0" :decimals="2" :duration="2200" :delay="200" :format="v => formatSignedCurrency(v)" />
        </div>
        <p class="text-base sm:text-lg text-white/70">
          Expectancy of
          <span :class="data.avgPnL >= 0 ? 'text-green-400' : 'text-red-400'" class="font-semibold tabular-nums">
            {{ formatSignedCurrency(data.avgPnL) }}
          </span>
          per trade
        </p>
      </div>

      <!-- Key Performance Ratios -->
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div class="wr-card rounded-xl p-5" :class="cardClass('profitFactor')">
          <div class="text-xs uppercase tracking-wider text-white/55">Profit Factor</div>
          <VerdictBadge class="mt-1.5" :verdict="verdict('profitFactor')" />
          <div class="text-2xl sm:text-3xl font-bold mt-2 tabular-nums text-white">
            <AnimatedNumber v-if="typeof data.profitFactor === 'number'" :value="data.profitFactor" :decimals="2" :delay="700" />
            <span v-else>{{ profitFactorDisplay }}</span>
          </div>
          <div v-if="data.payoffRatio" class="text-xs text-white/50 mt-1 tabular-nums">
            {{ data.payoffRatio.toFixed(2) }}x avg win / loss
          </div>
        </div>

        <div class="wr-card rounded-xl p-5" :class="cardClass('payoffRatio')">
          <div class="text-xs uppercase tracking-wider text-white/55">Avg Win / Loss</div>
          <VerdictBadge class="mt-1.5" :verdict="verdict('payoffRatio')" />
          <div class="mt-2 space-y-1">
            <div class="text-lg font-bold text-green-400 tabular-nums">
              {{ formatSignedCurrency(data.avgWin || 0, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </div>
            <div class="text-sm font-semibold text-red-400 tabular-nums">
              {{ formatSignedCurrency(data.avgLoss || 0, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </div>
          </div>
        </div>

        <div class="wr-card rounded-xl p-5" :class="cardClass('drawdown')">
          <div class="text-xs uppercase tracking-wider text-white/55">Max Drawdown</div>
          <VerdictBadge class="mt-1.5" :verdict="verdict('drawdown')" />
          <div class="text-2xl sm:text-3xl font-bold mt-2 tabular-nums text-red-400">
            {{ data.maxDrawdown > 0 ? '-' + formatCurrency(data.maxDrawdown, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) : formatCurrency(0, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
          </div>
          <div class="text-xs text-white/50 mt-1">peak-to-trough</div>
        </div>
      </div>

      <InsightCallout :verdicts="pick('drawdown', 'costs', 'profitFactor', 'payoffRatio', 'totalPnL')" :max="2" />

      <p v-if="data.totalCosts > 0" class="text-xs sm:text-sm text-white/50 tabular-nums">
        Includes {{ formatCurrency(data.totalCosts) }} in commissions &amp; fees
      </p>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const { verdict, cardClass, pick } = useWrappedAssessment()

const profitFactorDisplay = computed(() => {
  if (props.data.profitFactor === null) return 'Inf'
  if (props.data.profitFactor === undefined) return '-'
  return Number(props.data.profitFactor).toFixed(2)
})
</script>

<style scoped>
.pnl-hero {
  animation: pnl-land 2.4s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}
@keyframes pnl-land {
  0% { transform: scale(0.7); letter-spacing: -0.08em; }
  85% { transform: scale(1.04); }
  100% { transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .pnl-hero { animation: none; }
}
</style>
