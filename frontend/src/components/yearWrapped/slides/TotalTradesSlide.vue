<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-3">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Trade Volume
        </p>
        <div class="text-7xl sm:text-8xl font-black text-white tabular-nums leading-none wr-glow">
          <AnimatedNumber :value="data.totalTrades || 0" :duration="1800" :delay="150" />
        </div>
        <p class="text-lg sm:text-xl text-white/70">
          closed trades in {{ data.year }}
        </p>
      </div>

      <!-- Proportional Win / Breakeven / Loss Bar -->
      <div class="space-y-3">
        <div class="h-3 w-full rounded-full bg-white/10 overflow-hidden flex">
          <div
            v-if="winPct > 0"
            class="h-full bg-green-500 wr-grow-x"
            :style="{ width: `${winPct}%`, '--d': '0.5s' }"
          />
          <div
            v-if="bePct > 0"
            class="h-full bg-gray-400 wr-grow-x"
            :style="{ width: `${bePct}%`, '--d': '0.9s' }"
          />
          <div
            v-if="lossPct > 0"
            class="h-full bg-red-500 wr-grow-x"
            :style="{ width: `${lossPct}%`, '--d': '1.1s' }"
          />
        </div>

        <div
          class="grid gap-3"
          :class="data.breakevenTrades > 0 ? 'grid-cols-3' : 'grid-cols-2'"
        >
          <div class="wr-card rounded-xl p-4">
            <div class="text-2xl sm:text-3xl font-bold text-green-400 tabular-nums">
              <AnimatedNumber :value="data.winningTrades || 0" :delay="500" />
            </div>
            <div class="text-xs text-white/60 mt-1">Winners</div>
          </div>
          <div class="wr-card rounded-xl p-4">
            <div class="text-2xl sm:text-3xl font-bold text-red-400 tabular-nums">
              <AnimatedNumber :value="data.losingTrades || 0" :delay="650" />
            </div>
            <div class="text-xs text-white/60 mt-1">Losers</div>
          </div>
          <div v-if="data.breakevenTrades > 0" class="wr-card rounded-xl p-4">
            <div class="text-2xl sm:text-3xl font-bold text-gray-300 tabular-nums">
              <AnimatedNumber :value="data.breakevenTrades || 0" :delay="800" />
            </div>
            <div class="text-xs text-white/60 mt-1">Breakeven</div>
          </div>
        </div>
      </div>

      <!-- Cadence footer -->
      <div class="flex flex-wrap items-center justify-center gap-6 text-sm text-white/60 pt-2">
        <div>
          <AnimatedNumber class="text-white font-semibold" :value="data.tradingDays || 0" :delay="900" />
          active trading days
        </div>
        <div v-if="avgTradesPerDay">
          <span class="text-white font-semibold tabular-nums">{{ avgTradesPerDay }}</span>
          trades / active day
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import AnimatedNumber from '../fx/AnimatedNumber.vue'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const total = computed(() => Math.max(props.data.totalTrades || 0, 1))
const winPct = computed(() => ((props.data.winningTrades || 0) / total.value) * 100)
const bePct = computed(() => ((props.data.breakevenTrades || 0) / total.value) * 100)
const lossPct = computed(() => ((props.data.losingTrades || 0) / total.value) * 100)

const avgTradesPerDay = computed(() => {
  if (!props.data.tradingDays) return null
  return (props.data.totalTrades / props.data.tradingDays).toFixed(1)
})
</script>
