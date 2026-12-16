<template>
  <svg v-if="strength > 0" aria-hidden="true" viewBox="0 0 320 160"
    class="pointer-events-none absolute left-1/2 top-0 h-full w-[190%] -translate-x-1/2 overflow-visible text-green-500 dark:text-green-400">
    <g v-for="(bar, i) in frame.candles" :key="i" :opacity="bar.opacity"
      :class="{ 'text-primary-500': !bar.rising }">
      <line :x1="bar.x" :x2="bar.x" :y1="bar.high" :y2="bar.low" stroke="currentColor" stroke-width="2.5" />
      <rect :x="bar.x - 8.5" :y="bar.y" width="17" :height="bar.height" rx="2.7" fill="currentColor" />
    </g>
    <g v-if="frame.pulse > .01" :transform="`translate(288 ${frame.candles.at(-1).high})`"
      :opacity="frame.pulse" stroke="currentColor" stroke-width="2" fill="none">
      <circle :r="frame.radius" opacity=".55" />
      <line v-for="n in 6" :key="n" :transform="`rotate(${60 * n})`" class="text-yellow-400"
        :x1="frame.radius" :x2="frame.radius + 9.5 * frame.pulse" />
    </g>
  </svg>
</template>

<script setup>
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'
import { candleFrame } from './celebration'

const props = defineProps({
  strength: { type: Number, required: true },
  reduced: Boolean,
  level: Boolean
})
const progress = ref(0)
const frame = computed(() => candleFrame(props.strength, props.reduced ? 1 : progress.value))
let timer, raf
onMounted(() => {
  if (props.reduced || !props.strength) return
  const delay = props.level ? 120 : 220
  const duration = props.level ? 940 : 1000
  const start = performance.now() + delay
  function draw(now) {
    progress.value = Math.min(1, Math.max(0, (now - start) / duration))
    if (progress.value < 1) raf = requestAnimationFrame(draw)
  }
  timer = setTimeout(() => { raf = requestAnimationFrame(draw) }, delay)
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  cancelAnimationFrame(raf)
})
</script>
