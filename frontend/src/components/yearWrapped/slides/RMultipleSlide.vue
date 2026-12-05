<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-3">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400 flex items-center justify-center gap-2">
          <span>Risk-Adjusted Performance</span>
          <VerdictBadge :verdict="verdict('rMultiple')" />
        </p>

        <div
          class="text-6xl sm:text-8xl font-black tabular-nums leading-none wr-glow"
          :class="(data.rMetrics?.totalR || 0) >= 0 ? 'text-green-400' : 'text-red-400'"
        >
          <AnimatedNumber :value="Number(data.rMetrics?.totalR) || 0" :decimals="1" :duration="1800" :delay="200" :format="formatR" />
        </div>

        <p class="text-base sm:text-lg text-white/70">
          net R-multiple across
          <span class="text-white font-semibold tabular-nums">{{ data.rMetrics?.tradesWithR || 0 }}</span>
          risk-tracked trades
        </p>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="wr-card rounded-xl p-5" :class="cardClass('rMultiple')">
          <div class="text-xs uppercase tracking-wider text-white/55">Average R per Trade</div>
          <div
            class="text-3xl font-bold mt-2 tabular-nums"
            :class="(data.rMetrics?.avgR || 0) >= 0 ? 'text-green-400' : 'text-red-400'"
          >
            {{ formatR(data.rMetrics?.avgR) }}
          </div>
          <div class="text-xs text-white/50 mt-1">R-expectancy</div>
        </div>

        <div class="wr-card rounded-xl p-5">
          <div class="text-xs uppercase tracking-wider text-white/55">Best R-Multiple</div>
          <div class="text-3xl font-bold mt-2 tabular-nums text-primary-400">
            {{ formatR(data.rMetrics?.bestR) }}
          </div>
          <div v-if="data.bestRTrade" class="text-xs text-white/55 mt-1">
            {{ data.bestRTrade.symbol }} · {{ formatDate(data.bestRTrade.date) }}
          </div>
        </div>
      </div>

      <div
        v-if="data.bestRTrade"
        class="wr-card rounded-xl px-5 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-left"
      >
        <div>
          <div class="text-xs uppercase tracking-wider text-white/50">Top Risk-Reward Execution</div>
          <div class="text-sm text-white/80 mt-0.5">
            <span class="font-semibold text-white">{{ data.bestRTrade.symbol }}</span>
            <span class="text-white/50 ml-2">{{ formatDate(data.bestRTrade.date) }}</span>
          </div>
        </div>
        <div class="flex items-center gap-3 tabular-nums">
          <span class="text-lg font-bold text-primary-400">{{ formatR(data.bestRTrade.rValue) }}</span>
          <span
            class="text-sm font-semibold"
            :class="data.bestRTrade.pnl >= 0 ? 'text-green-400' : 'text-red-400'"
          >
            {{ formatSignedCurrency(data.bestRTrade.pnl, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
          </span>
        </div>
      </div>

      <InsightCallout :verdicts="pick('rMultiple')" :max="1" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatTradeDate } from '@/utils/date'

defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
const { verdict, cardClass, pick } = useWrappedAssessment()

function formatR(val) {
  if (val === null || val === undefined) return '-'
  const n = Number(val)
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}R`
}

function formatDate(dateStr) {
  return formatTradeDate(dateStr, 'MMM d, yyyy')
}
</script>
