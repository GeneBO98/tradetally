<template>
  <div v-if="items.length" class="space-y-2 text-left">
    <div
      v-for="(item, i) in items"
      :key="item.key"
      class="insight rounded-xl border px-4 py-3 flex items-start gap-3 backdrop-blur-sm"
      :class="item.level === 'focus' ? 'insight-focus border-yellow-400/40 bg-yellow-500/10' : 'insight-good border-green-400/40 bg-green-500/10'"
      :style="{ '--d': `${1.4 + i * 0.2}s` }"
    >
      <span
        class="mt-0.5 flex-shrink-0 w-7 h-7 rounded-full flex items-center justify-center"
        :class="item.level === 'focus' ? 'bg-yellow-500/20 text-yellow-300' : 'bg-green-500/20 text-green-300'"
        aria-hidden="true"
      >
        <!-- Lightbulb for focus areas, trophy-style star for strengths -->
        <svg v-if="item.level === 'focus'" class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.66 17h4.68M12 3v1m6.36 1.64l-.7.7M21 12h-1M4 12H3m3.34-5.66l-.7-.7m2.83 9.9a5 5 0 117.07 0l-.55.54A3.37 3.37 0 0014 18.47V19a2 2 0 11-4 0v-.53c0-.9-.36-1.75-.99-2.38l-.54-.55z" />
        </svg>
        <svg v-else class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
          <path d="M9.05 2.93c.3-.92 1.6-.92 1.9 0l1.07 3.29a1 1 0 00.95.69h3.46c.97 0 1.37 1.24.59 1.81l-2.8 2.03a1 1 0 00-.36 1.12l1.07 3.29c.3.92-.76 1.69-1.54 1.12l-2.8-2.03a1 1 0 00-1.17 0l-2.8 2.03c-.78.57-1.84-.2-1.54-1.12l1.07-3.29a1 1 0 00-.36-1.12L2.98 8.72c-.78-.57-.38-1.81.59-1.81h3.46a1 1 0 00.95-.69l1.07-3.29z" />
        </svg>
      </span>
      <div class="min-w-0 space-y-0.5">
        <div class="flex items-center gap-2">
          <span class="text-xs uppercase tracking-wider font-semibold" :class="item.level === 'focus' ? 'text-yellow-300' : 'text-green-300'">
            {{ item.level === 'focus' ? 'Focus area' : (item.level === 'elite' ? 'Elite' : 'Strength') }}
          </span>
          <span class="text-xs text-white/50">{{ item.title }}</span>
        </div>
        <p class="text-sm text-white/90 leading-snug">{{ item.note }}</p>
        <p v-if="item.tip" class="text-xs sm:text-sm text-white/65 leading-snug">{{ item.tip }}</p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  // One verdict or a list; neutral verdicts are skipped
  verdicts: { type: [Array, Object], default: () => [] },
  max: { type: Number, default: 2 }
})

const items = computed(() => {
  const list = Array.isArray(props.verdicts) ? props.verdicts : [props.verdicts]
  // Focus areas first so the coaching is never crowded out
  return list
    .filter(v => v && v.level !== 'neutral')
    .sort((x, y) => (x.level === 'focus' ? 0 : 1) - (y.level === 'focus' ? 0 : 1))
    .slice(0, props.max)
})
</script>

<style scoped>
.insight {
  animation: insight-in 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
  animation-delay: var(--d, 1.4s);
}
/* Focus areas glow twice to draw the eye, then settle */
.insight-focus {
  animation: insight-in 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) backwards, attention 1.2s ease-in-out 2;
  animation-delay: var(--d, 1.4s), calc(var(--d, 1.4s) + 0.6s);
}
.insight-good {
  box-shadow: 0 0 24px -8px rgba(74, 222, 128, 0.45);
}
@keyframes insight-in {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: none; }
}
@keyframes attention {
  0%, 100% { box-shadow: 0 0 0 0 rgba(250, 204, 21, 0); }
  50% { box-shadow: 0 0 26px -2px rgba(250, 204, 21, 0.4); }
}
@media (prefers-reduced-motion: reduce) {
  .insight { animation-name: wr-fade; }
  .insight-focus { animation-name: wr-fade, attention; }
}
</style>
