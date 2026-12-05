<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-3">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Most Profitable Symbol
        </p>

        <div v-if="data.topSymbol" class="space-y-3">
          <div class="text-6xl sm:text-7xl font-black text-white tracking-tight wr-glow" :aria-label="data.topSymbol.symbol">
            <span
              v-for="(ch, i) in data.topSymbol.symbol.split('')"
              :key="i"
              class="symbol-char inline-block"
              :style="{ '--i': i }"
              aria-hidden="true"
            >{{ ch }}</span>
          </div>

          <div
            class="text-3xl sm:text-5xl font-bold tabular-nums"
            :class="data.topSymbol.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
          >
            <AnimatedNumber :value="Number(data.topSymbol.totalPnL) || 0" :decimals="2" :duration="1600" :delay="400" :format="v => formatSignedCurrency(v)" />
          </div>

          <div class="flex items-center justify-center gap-6 pt-2 text-sm text-white/70">
            <div>
              <span class="text-white font-semibold tabular-nums">{{ data.topSymbol.tradeCount }}</span>
              trades
            </div>
            <div>
              <span class="text-white font-semibold tabular-nums">{{ formatPercent(data.topSymbol.winRate, { digits: 1 }) }}</span>
              win rate
            </div>
            <div>
              <span class="text-white font-semibold tabular-nums">{{ data.uniqueSymbolsTraded }}</span>
              total symbols
            </div>
          </div>
        </div>

        <div v-else class="text-white/60">
          No symbol data available
        </div>
      </div>

      <!-- Instrument Mix -->
      <div v-if="instruments.length > 0" class="wr-card rounded-xl p-5 text-left space-y-3" :class="cardClass('instruments')">
        <div class="text-xs uppercase tracking-wider font-semibold text-white/55">
          Instrument Mix
        </div>
        <div class="space-y-3">
          <div v-for="(inst, idx) in instruments" :key="inst.type" class="space-y-1.5">
            <div class="flex items-center justify-between text-sm">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-white capitalize">{{ formatInstrument(inst.type) }}</span>
                <span class="text-xs text-white/50 tabular-nums">{{ inst.trades }} trades</span>
              </div>
              <div class="flex items-center gap-3 tabular-nums">
                <span class="text-xs text-white/60">{{ formatPercent(inst.sharePercent, { digits: 0 }) }}</span>
                <span
                  class="font-semibold text-sm"
                  :class="inst.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
                >
                  {{ formatSignedCurrency(inst.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
                </span>
              </div>
            </div>
            <div class="h-1.5 w-full bg-white/10 rounded-full overflow-hidden">
              <div
                class="h-full bg-primary-500 text-primary-500 rounded-full wr-grow-x bar-glow"
                :style="{ width: `${Math.max(inst.sharePercent, 3)}%`, '--d': `${0.8 + idx * 0.15}s` }"
              />
            </div>
          </div>
        </div>
      </div>

      <InsightCallout :verdicts="pick('instruments')" :max="1" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { computed } from 'vue'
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

const instruments = computed(() => {
  return (props.data.breakdown?.instruments || []).slice(0, 4)
})

function formatInstrument(type) {
  const labels = {
    stock: 'Stocks',
    option: 'Options',
    future: 'Futures',
    crypto: 'Crypto',
    forex: 'Forex'
  }
  return labels[type] || type
}
</script>

<style scoped>
.symbol-char {
  animation: char-drop 0.7s cubic-bezier(0.34, 1.56, 0.64, 1) backwards;
  animation-delay: calc(0.1s + var(--i) * 0.08s);
}
@keyframes char-drop {
  from { opacity: 0; transform: translateY(-50%) scale(1.4); filter: blur(6px); }
  to { opacity: 1; transform: none; filter: none; }
}
.bar-glow {
  box-shadow: 0 0 12px currentColor;
}
@media (prefers-reduced-motion: reduce) {
  .symbol-char { animation-name: wr-fade; }
}
</style>
