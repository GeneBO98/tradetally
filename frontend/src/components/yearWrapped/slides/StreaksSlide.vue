<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-2">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Consistency &amp; Momentum
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white">
          Your {{ data.year }} streaks
        </h2>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 streak-grid">
        <div :class="cardClass('winStreak')" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Best Win Streak</div>
          <VerdictBadge :verdict="verdict('winStreak')" />
          <div class="text-3xl sm:text-4xl font-black text-green-400 tabular-nums">
            <AnimatedNumber :value="data.streaks?.longestWinStreak || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">wins in a row</div>
          <div v-if="winDots > 0" class="flex flex-wrap justify-center gap-1 pt-1" aria-hidden="true">
            <span
              v-for="n in winDots"
              :key="n"
              class="win-dot w-1.5 h-1.5 rounded-full bg-green-400"
              :style="{ '--n': n }"
            />
          </div>
        </div>

        <div :class="cardClass('lossStreak')" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Worst Loss Streak</div>
          <VerdictBadge :verdict="verdict('lossStreak')" />
          <div class="text-3xl sm:text-4xl font-black text-red-400 tabular-nums">
            <AnimatedNumber :value="data.streaks?.longestLossStreak || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">losses in a row</div>
        </div>

        <div class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Trading Streak</div>
          <div class="text-3xl sm:text-4xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="data.streaks?.longestTradingStreak || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">market days straight</div>
        </div>

        <div class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Trading Days</div>
          <div class="text-3xl sm:text-4xl font-black text-white tabular-nums">
            <AnimatedNumber :value="data.streaks?.tradingDaysTotal || data.tradingDays || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">active in {{ data.year }}</div>
        </div>

        <div class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Days Logged In</div>
          <div class="text-3xl sm:text-4xl font-black text-white tabular-nums">
            <AnimatedNumber :value="data.streaks?.loginDaysTotal || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">in TradeTally</div>
        </div>

        <div class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Login Streak</div>
          <div class="text-3xl sm:text-4xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="data.streaks?.longestLoginStreak || 0" :delay="500" />
          </div>
          <div class="text-xs text-white/50">consecutive days</div>
        </div>
      </div>

      <p v-if="streakMessage" class="text-base sm:text-lg font-medium text-white/80">
        {{ streakMessage }}
      </p>

      <InsightCallout :verdicts="pick('lossStreak', 'winStreak')" :max="1" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import { computed } from 'vue'
import AnimatedNumber from '../fx/AnimatedNumber.vue'

const { verdict, cardClass, pick } = useWrappedAssessment()

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const winDots = computed(() => Math.min(props.data.streaks?.longestWinStreak || 0, 20))

const streakMessage = computed(() => {
  const tradingStreak = props.data.streaks?.longestTradingStreak || 0
  const winStreak = props.data.streaks?.longestWinStreak || 0

  if (tradingStreak >= 20) return 'Relentless consistency across the trading calendar.'
  if (winStreak >= 10) return 'An unforgettable hot streak.'
  if (tradingStreak >= 10) return 'Strong daily market discipline.'
  if (winStreak >= 5) return 'Solid winning momentum.'
  if (tradingStreak >= 5) return 'Steady habits taking hold.'
  return ''
})
</script>

<style scoped>
.streak-grid > * {
  animation: streak-pop 0.6s cubic-bezier(0.34, 1.56, 0.64, 1) backwards;
}
.streak-grid > *:nth-child(1) { animation-delay: 0.35s; }
.streak-grid > *:nth-child(2) { animation-delay: 0.45s; }
.streak-grid > *:nth-child(3) { animation-delay: 0.55s; }
.streak-grid > *:nth-child(4) { animation-delay: 0.65s; }
.streak-grid > *:nth-child(5) { animation-delay: 0.75s; }
.streak-grid > *:nth-child(6) { animation-delay: 0.85s; }
@keyframes streak-pop {
  from { opacity: 0; transform: scale(0.6) rotate(-3deg); }
  to { opacity: 1; transform: none; }
}
.win-dot {
  box-shadow: 0 0 6px currentColor;
  color: rgb(74 222 128);
  animation: dot-on 0.35s ease-out backwards;
  animation-delay: calc(0.9s + var(--n) * 0.07s);
}
@keyframes dot-on {
  from { opacity: 0; transform: scale(0); }
  to { opacity: 1; transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .streak-grid > * { animation-name: wr-fade; }
}
</style>
