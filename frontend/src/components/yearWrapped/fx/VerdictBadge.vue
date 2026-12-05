<template>
  <span
    v-if="verdict && verdict.level !== 'neutral'"
    class="verdict-badge inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold border"
    :class="toneClass"
    :title="verdict.note"
  >
    <!-- Star for elite, check for strong, flag for focus -->
    <svg v-if="verdict.level === 'elite'" class="w-3 h-3" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M9.05 2.93c.3-.92 1.6-.92 1.9 0l1.07 3.29a1 1 0 00.95.69h3.46c.97 0 1.37 1.24.59 1.81l-2.8 2.03a1 1 0 00-.36 1.12l1.07 3.29c.3.92-.76 1.69-1.54 1.12l-2.8-2.03a1 1 0 00-1.17 0l-2.8 2.03c-.78.57-1.84-.2-1.54-1.12l1.07-3.29a1 1 0 00-.36-1.12L2.98 8.72c-.78-.57-.38-1.81.59-1.81h3.46a1 1 0 00.95-.69l1.07-3.29z" />
    </svg>
    <svg v-else-if="verdict.level === 'strong'" class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" />
    </svg>
    <svg v-else class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M4 21V5m0 0h11l-2 4 2 4H4" />
    </svg>
    <span :class="{ 'wr-shine': verdict.level === 'elite' }">{{ label }}</span>
  </span>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  verdict: { type: Object, default: null }
})

const LABELS = { elite: 'Elite', strong: 'Strong', focus: 'Focus area' }

const label = computed(() => LABELS[props.verdict?.level] || '')

const toneClass = computed(() => {
  switch (props.verdict?.level) {
    case 'elite':
      return 'text-green-300 bg-green-500/20 border-green-400/50 verdict-elite'
    case 'strong':
      return 'text-green-300 bg-green-500/10 border-green-400/30'
    case 'focus':
      return 'text-yellow-300 bg-yellow-500/10 border-yellow-400/40'
    default:
      return ''
  }
})
</script>

<style scoped>
.verdict-badge {
  animation: badge-in 0.5s cubic-bezier(0.34, 1.56, 0.64, 1) 1.2s backwards;
}
.verdict-elite {
  box-shadow: 0 0 14px rgba(74, 222, 128, 0.35);
}
@keyframes badge-in {
  from { opacity: 0; transform: scale(0.6); }
  to { opacity: 1; transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .verdict-badge { animation-name: wr-fade; }
}
</style>
