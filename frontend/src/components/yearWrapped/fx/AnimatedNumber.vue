<template>
  <span class="tabular-nums">{{ display }}</span>
</template>

<script setup>
// Counts from 0 (or the previous value) up to `value` with an ease-out curve.
// Counting is not vestibular motion, so it also runs under prefers-reduced-motion.
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  value: { type: Number, default: 0 },
  duration: { type: Number, default: 1400 },
  delay: { type: Number, default: 0 },
  decimals: { type: Number, default: 0 },
  format: { type: Function, default: null }
})

const current = ref(0)
let rafId = null
let timeoutId = null

function easeOutExpo(t) {
  return t === 1 ? 1 : 1 - Math.pow(2, -10 * t)
}

function stop() {
  if (rafId) cancelAnimationFrame(rafId)
  if (timeoutId) clearTimeout(timeoutId)
  rafId = null
  timeoutId = null
}

function animateTo(target, from = 0) {
  stop()
  const end = Number.isFinite(target) ? target : 0
  if (props.duration <= 0) {
    current.value = end
    return
  }
  timeoutId = setTimeout(() => {
    const start = performance.now()
    const tick = (now) => {
      const t = Math.min(1, (now - start) / props.duration)
      current.value = from + (end - from) * easeOutExpo(t)
      if (t < 1) rafId = requestAnimationFrame(tick)
      else current.value = end
    }
    rafId = requestAnimationFrame(tick)
  }, props.delay)
}

const display = computed(() => {
  const v = Number(current.value.toFixed(props.decimals))
  if (props.format) return props.format(v)
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: props.decimals,
    maximumFractionDigits: props.decimals
  }).format(v)
})

watch(() => props.value, (next, prev) => animateTo(next, prev ?? 0))
onMounted(() => animateTo(props.value, 0))
onBeforeUnmount(stop)
</script>
