<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
        Standout Trade
      </p>

      <div v-if="data.bestTrade" class="space-y-6">
        <!-- Tap-to-reveal cover; auto-reveals after a few seconds so autoplay still works -->
        <button
          v-if="!revealed"
          ref="coverRef"
          type="button"
          @click="reveal"
          class="reveal-cover wr-card rounded-2xl w-full p-8 sm:p-10 flex flex-col items-center gap-3 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-400"
          aria-label="Reveal your best trade"
        >
          <span class="text-xs uppercase tracking-wider font-semibold text-primary-400">Best Trade of {{ data.year }}</span>
          <span class="text-5xl sm:text-6xl font-black text-white/90 select-none mystery">???</span>
          <span class="inline-flex items-center gap-2 text-sm font-semibold text-white">
            <svg class="w-4 h-4 tap-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 15l-2 5L9 9l11 4-5 2zm0 0l5 5" />
            </svg>
            Tap to reveal
          </span>
        </button>

        <!-- Best Trade Hero Card -->
        <div v-else class="wr-card rounded-2xl p-6 sm:p-8 space-y-4 reveal-card" :class="cardClass('concentration')">
          <div class="flex items-center justify-center gap-2 text-xs text-white/60">
            <span class="uppercase tracking-wider font-semibold text-primary-400">Best Trade</span>
            <span v-if="data.bestTrade.side" class="px-2 py-0.5 rounded bg-white/10 uppercase">
              {{ data.bestTrade.side }}
            </span>
            <span v-if="data.bestTrade.strategy" class="px-2 py-0.5 rounded bg-white/10">
              {{ data.bestTrade.strategy }}
            </span>
          </div>

          <div class="text-4xl sm:text-5xl font-black text-white tracking-tight">
            {{ data.bestTrade.symbol }}
          </div>

          <div
            class="text-5xl sm:text-6xl font-black tabular-nums leading-none wr-glow"
            :class="data.bestTrade.pnl >= 0 ? 'text-green-400' : 'text-red-400'"
          >
            <AnimatedNumber :value="Number(data.bestTrade.pnl) || 0" :decimals="2" :duration="1500" :delay="250" :format="v => formatSignedCurrency(v)" />
          </div>

          <div class="flex flex-wrap items-center justify-center gap-4 text-sm text-white/70 pt-1">
            <span v-if="data.bestTrade.percentGain !== null && data.bestTrade.percentGain !== 0" class="tabular-nums">
              {{ formatPercent(data.bestTrade.percentGain, { digits: 1, showSign: true }) }} return
            </span>
            <span v-if="data.bestTrade.rValue !== null" class="text-primary-400 font-semibold tabular-nums">
              {{ formatR(data.bestTrade.rValue) }}
            </span>
            <span class="text-white/55">{{ formatDate(data.bestTrade.date) }}</span>
          </div>
        </div>

        <!-- Biggest Lesson (Worst Trade) if negative and distinct -->
        <div
          v-if="showWorstTrade && revealed"
          :class="cardClass('outsizedLoss')"
          class="wr-card rounded-xl px-5 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-left"
        >
          <div>
            <div class="text-xs uppercase tracking-wider text-white/50">Biggest Lesson</div>
            <div class="text-sm text-white/80 mt-0.5">
              <span class="font-semibold text-white">{{ data.worstTrade.symbol }}</span>
              <span class="text-white/50 ml-2">{{ formatDate(data.worstTrade.date) }}</span>
            </div>
          </div>
          <div class="text-lg font-bold text-red-400 tabular-nums">
            {{ formatSignedCurrency(data.worstTrade.pnl) }}
          </div>
        </div>
      </div>

      <InsightCallout v-if="revealed" :verdicts="pick('concentration', 'outsizedLoss')" :max="2" />

      <div v-if="!data.bestTrade" class="text-white/60">
        No trade data available
      </div>
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import { computed, ref, inject, onMounted, onBeforeUnmount } from 'vue'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatTradeDate } from '@/utils/date'
import { formatPercent } from '@/utils/formatters'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
const celebrate = inject('wrappedCelebrate', null)
const { verdict, cardClass, pick } = useWrappedAssessment()

const revealed = ref(false)
const coverRef = ref(null)
let autoRevealTimer = null

function reveal() {
  if (revealed.value) return
  const rect = coverRef.value?.getBoundingClientRect()
  revealed.value = true
  if (autoRevealTimer) clearTimeout(autoRevealTimer)
  if (celebrate && Number(props.data.bestTrade?.pnl) > 0) {
    celebrate({
      mode: 'burst',
      count: 110,
      x: rect ? rect.left + rect.width / 2 : undefined,
      y: rect ? rect.top + rect.height / 2 : undefined
    })
  }
}

onMounted(() => {
  if (!revealed.value) autoRevealTimer = setTimeout(reveal, 3500)
})

onBeforeUnmount(() => {
  if (autoRevealTimer) clearTimeout(autoRevealTimer)
})

const showWorstTrade = computed(() => {
  const w = props.data.worstTrade
  const b = props.data.bestTrade
  return w && w.pnl < 0 && (!b || w.id !== b.id)
})

function formatDate(dateStr) {
  return formatTradeDate(dateStr, 'MMMM d, yyyy')
}

function formatR(val) {
  const n = Number(val)
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}R`
}
</script>

<style scoped>
.reveal-cover {
  animation: cover-breathe 2.2s ease-in-out infinite;
}
@keyframes cover-breathe {
  0%, 100% { box-shadow: 0 0 0 0 rgba(255, 255, 255, 0); }
  50% { box-shadow: 0 0 40px -4px rgba(255, 255, 255, 0.18); }
}
.mystery {
  filter: blur(6px);
  animation: mystery 1.8s ease-in-out infinite;
}
@keyframes mystery {
  0%, 100% { filter: blur(6px); opacity: 0.7; }
  50% { filter: blur(3px); opacity: 1; }
}
.tap-icon {
  animation: tap 1.2s ease-in-out infinite;
}
@keyframes tap {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(0.8); }
}
.reveal-card {
  animation: card-flip 0.8s cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
}
@keyframes card-flip {
  from { opacity: 0; transform: perspective(900px) rotateY(-90deg) scale(0.9); }
  to { opacity: 1; transform: perspective(900px) rotateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .reveal-card { animation: wr-fade 0.5s ease-out backwards; }
}
</style>
