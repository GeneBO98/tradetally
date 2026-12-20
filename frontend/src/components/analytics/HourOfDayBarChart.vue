<template>
  <div class="relative" :style="{ height: `${height}px` }">
    <canvas ref="canvasRef" class="absolute inset-0 w-full h-full"></canvas>
  </div>
</template>

<script setup>
// Thin Chart.js wrapper: the parent builds the full chart config (type/data/options/plugins).
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { Chart } from '@/lib/chartSetup'

const props = defineProps({
  config: { type: Object, default: null },
  height: { type: Number, default: 200 }
})

const canvasRef = ref(null)
let chart = null

function render() {
  if (chart) {
    chart.destroy()
    chart = null
  }
  if (!canvasRef.value || !props.config) return
  chart = new Chart(canvasRef.value.getContext('2d'), props.config)
}

onMounted(render)
watch(() => props.config, render)
onBeforeUnmount(() => {
  if (chart) chart.destroy()
  chart = null
})
</script>
