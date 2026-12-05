<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="text-center max-w-xl mx-auto space-y-6 wr-stagger">
      <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
        Year in Review
      </p>

      <div class="wr-float">
        <div class="flex items-center justify-center text-7xl sm:text-9xl font-black tracking-tight text-white tabular-nums leading-none" :aria-label="String(data.year)">
          <span
            v-for="(digit, i) in String(data.year).split('')"
            :key="i"
            class="intro-digit inline-block"
            :style="{ '--i': i }"
            aria-hidden="true"
          >{{ digit }}</span>
        </div>
      </div>

      <div class="text-2xl sm:text-4xl font-bold text-primary-400 tracking-tight wr-shine">
        Trading Wrapped
      </div>

      <p class="text-base sm:text-lg text-white/70 max-w-md mx-auto leading-relaxed">
        Every execution, streak, and lesson from your {{ data.year }} trading year, distilled into one review.
      </p>

      <div class="pt-2 flex flex-wrap items-center justify-center gap-3 text-sm text-white/60">
        <span class="wr-pop px-3.5 py-1.5 rounded-full bg-white/10 border border-white/15 backdrop-blur-sm" style="--d: 1.1s">
          <AnimatedNumber :value="data.totalTrades || 0" :delay="1100" /> closed trades
        </span>
        <span class="wr-pop px-3.5 py-1.5 rounded-full bg-white/10 border border-white/15 backdrop-blur-sm" style="--d: 1.25s">
          <AnimatedNumber :value="data.tradingDays || 0" :delay="1250" /> trading days
        </span>
        <span
          v-if="data.uniqueSymbolsTraded > 0"
          class="wr-pop px-3.5 py-1.5 rounded-full bg-white/10 border border-white/15 backdrop-blur-sm"
          style="--d: 1.4s"
        >
          <AnimatedNumber :value="data.uniqueSymbolsTraded" :delay="1400" /> symbols
        </span>
      </div>

      <div class="pt-6 flex items-center justify-center gap-2 text-xs text-white/45">
        <span>Swipe or use arrow keys to continue. Hold to pause.</span>
        <svg class="w-4 h-4 nudge" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
        </svg>
      </div>
    </div>
  </div>
</template>

<script setup>
import AnimatedNumber from '../fx/AnimatedNumber.vue'

defineProps({
  data: {
    type: Object,
    required: true
  }
})
</script>

<style scoped>
.intro-digit {
  animation: digit-in 0.9s cubic-bezier(0.2, 0.8, 0.2, 1) both;
  animation-delay: calc(0.15s + var(--i) * 0.12s);
}
@keyframes digit-in {
  from { opacity: 0; transform: translateY(60%) rotateX(80deg) scale(0.8); filter: blur(10px); }
  to { opacity: 1; transform: none; filter: none; }
}
.nudge {
  animation: nudge 1.6s ease-in-out infinite;
}
@keyframes nudge {
  0%, 100% { transform: translateX(0); }
  50% { transform: translateX(5px); }
}
@media (prefers-reduced-motion: reduce) {
  .intro-digit { animation-name: wr-fade; }
  .nudge { animation: none; }
}
</style>
