<template>
  <div class="wr-backdrop absolute inset-0 overflow-hidden pointer-events-none" aria-hidden="true">
    <!-- Drifting colour fields. Colours crossfade when the slide's mood changes. -->
    <!-- Blobs shift a little with each slide for a soft parallax as you move through the story -->
    <div class="wr-parallax absolute inset-0" :style="{ transform: `translate3d(${parallaxX}vw, 0, 0)` }">
      <div class="wr-blob wr-blob-a" :class="palette[0]" />
      <div class="wr-blob wr-blob-b" :class="palette[1]" />
      <div class="wr-blob wr-blob-c" :class="palette[2]" />
    </div>

    <!-- One soft light pass across the stage on each page change -->
    <div
      v-if="sweepKey > 0"
      :key="sweepKey"
      class="wr-page-sweep"
      :class="direction < 0 ? 'is-reverse' : ''"
    />

    <!-- Slow light sweep across the whole stage -->
    <div class="wr-sheen" />

    <!-- Floating sparkles -->
    <canvas ref="canvasRef" class="absolute inset-0 w-full h-full" />

    <!-- Vignette keeps text contrast high at the edges -->
    <div class="absolute inset-0 wr-vignette" />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'

const props = defineProps({
  // brand | profit | loss | gold
  mood: { type: String, default: 'brand' },
  // Changes on every slide so the sparkles get a little burst of energy
  pulseKey: { type: [String, Number], default: 0 },
  index: { type: Number, default: 0 },
  // 1 = moving forward, -1 = moving back
  direction: { type: Number, default: 1 }
})

const sweepKey = ref(0)
// Wraps every few slides so the blobs never drift fully off screen
const parallaxX = computed(() => -((props.index % 6) * 2.5))

const MOODS = {
  brand: ['bg-primary-600', 'bg-primary-900', 'bg-yellow-600'],
  profit: ['bg-green-600', 'bg-primary-700', 'bg-green-900'],
  loss: ['bg-red-700', 'bg-primary-900', 'bg-red-950'],
  gold: ['bg-yellow-500', 'bg-primary-600', 'bg-primary-900']
}

const palette = computed(() => MOODS[props.mood] || MOODS.brand)

const canvasRef = ref(null)
let rafId = null
let sparks = []
let boost = 0
let width = 0
let height = 0
let dpr = 1
let calm = false

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

function resize() {
  const canvas = canvasRef.value
  if (!canvas) return
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  width = canvas.clientWidth
  height = canvas.clientHeight
  canvas.width = width * dpr
  canvas.height = height * dpr
  const target = Math.round(Math.min(90, (width * height) / 16000))
  while (sparks.length < target) sparks.push(makeSpark(true))
  sparks.length = target
}

function makeSpark(anywhere = false) {
  return {
    x: Math.random() * width,
    y: anywhere ? Math.random() * height : height + 10,
    r: 0.6 + Math.random() * 1.6,
    vy: 0.15 + Math.random() * 0.45,
    vx: -0.15 + Math.random() * 0.3,
    phase: Math.random() * Math.PI * 2,
    speed: 0.01 + Math.random() * 0.03
  }
}

function tick() {
  const canvas = canvasRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  boost *= 0.96

  for (const s of sparks) {
    // Under reduced motion the sparkles only twinkle in place
    if (!calm) {
      s.y -= s.vy * (1 + boost * 6)
      s.x += s.vx
    }
    s.phase += s.speed
    if (s.y < -10) Object.assign(s, makeSpark())
    const alpha = (0.25 + 0.55 * (0.5 + 0.5 * Math.sin(s.phase))) * (0.7 + boost)
    ctx.beginPath()
    ctx.fillStyle = `rgba(255,255,255,${Math.min(alpha, 1).toFixed(3)})`
    ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2)
    ctx.fill()
  }
  rafId = requestAnimationFrame(tick)
}

function onVisibility() {
  if (document.hidden) {
    if (rafId) cancelAnimationFrame(rafId)
    rafId = null
  } else if (!rafId) {
    rafId = requestAnimationFrame(tick)
  }
}

watch(() => props.pulseKey, () => {
  boost = 1
  sweepKey.value++
})

onMounted(() => {
  calm = !!reducedMotion()
  resize()
  window.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', onVisibility)
  rafId = requestAnimationFrame(tick)
})

onBeforeUnmount(() => {
  if (rafId) cancelAnimationFrame(rafId)
  window.removeEventListener('resize', resize)
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<style scoped>
.wr-blob {
  position: absolute;
  width: 60vmax;
  height: 60vmax;
  border-radius: 9999px;
  filter: blur(90px);
  opacity: 0.38;
  transition: background-color 1.4s ease;
  will-change: transform;
}
.wr-blob-a { top: -25vmax; left: -15vmax; animation: wr-drift-a 22s ease-in-out infinite alternate; }
.wr-blob-b { bottom: -30vmax; right: -20vmax; opacity: 0.5; animation: wr-drift-b 28s ease-in-out infinite alternate; }
.wr-blob-c { top: 20%; left: 35%; width: 40vmax; height: 40vmax; opacity: 0.22; animation: wr-drift-c 18s ease-in-out infinite alternate; }

@keyframes wr-drift-a {
  0% { transform: translate(0, 0) scale(1); }
  50% { transform: translate(18vw, 10vh) scale(1.15); }
  100% { transform: translate(6vw, 22vh) scale(0.95); }
}
@keyframes wr-drift-b {
  0% { transform: translate(0, 0) scale(1.05); }
  50% { transform: translate(-16vw, -12vh) scale(0.9); }
  100% { transform: translate(-28vw, -4vh) scale(1.1); }
}
@keyframes wr-drift-c {
  0% { transform: translate(-10vw, -6vh) scale(0.9); }
  100% { transform: translate(12vw, 8vh) scale(1.2); }
}

.wr-sheen {
  position: absolute;
  inset: -50%;
  background: linear-gradient(115deg, transparent 40%, rgba(255, 255, 255, 0.05) 50%, transparent 60%);
  animation: wr-sheen 9s linear infinite;
}
@keyframes wr-sheen {
  from { transform: translateX(-30%); }
  to { transform: translateX(30%); }
}

.wr-parallax {
  transition: transform 1.6s cubic-bezier(0.22, 1, 0.36, 1);
}

.wr-page-sweep {
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, transparent 30%, rgba(255, 255, 255, 0.07) 50%, transparent 70%);
  transform: translateX(-100%);
  animation: wr-page-sweep 0.9s cubic-bezier(0.4, 0, 0.2, 1) forwards;
}
.wr-page-sweep.is-reverse {
  transform: translateX(100%);
  animation-name: wr-page-sweep-reverse;
}
@keyframes wr-page-sweep {
  to { transform: translateX(100%); }
}
@keyframes wr-page-sweep-reverse {
  to { transform: translateX(-100%); }
}

.wr-vignette {
  background: linear-gradient(to bottom, rgba(3, 7, 18, 0.55), transparent 25%, transparent 70%, rgba(3, 7, 18, 0.75));
}

@media (prefers-reduced-motion: reduce) {
  /* Colours still crossfade between slides; only the drifting and parallax stop */
  .wr-blob { animation: none; }
  .wr-parallax { transform: none !important; transition: none; }
}
</style>
