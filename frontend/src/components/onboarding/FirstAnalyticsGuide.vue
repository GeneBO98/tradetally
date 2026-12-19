<template>
  <div ref="guide" class="mt-4 text-sm text-gray-700 dark:text-gray-300" data-testid="first-analytics-guide">
    <p v-if="summary?.totalTrades > 0" class="mb-3 font-semibold" role="status">
      {{ summary.totalTrades }} closed {{ Number(summary.totalTrades) === 1 ? 'trade' : 'trades' }}
      · {{ formatSignedCurrency(summary.totalNetPnL ?? summary.totalPnL) }} net P&amp;L
      · {{ (100 * Number(summary.winningTrades || 0) / summary.totalTrades).toFixed(1) }}% win rate
    </p>
    <p v-else-if="summary" class="mb-3">Your results will appear when you close a trade.</p>
    <!-- Every state is one line of text over one row of small buttons, so the
         card's own buttons below stay put when the walkthrough opens or closes. -->
    <template v-if="!level">
      <p class="font-semibold">Optional metric walkthrough · How much trading experience do you have?</p>
      <div class="mt-2 flex flex-wrap gap-2" role="group" aria-label="Trading experience">
        <button v-for="option in levels" :key="option.id" type="button" class="btn-secondary btn-sm" @click="choose(option.id)">{{ option.label }}</button>
      </div>
    </template>
    <template v-else>
      <p v-if="finished" ref="done" role="status" tabindex="-1" class="focus:outline-none">Metric walkthrough complete. Continue when you’re ready.</p>
      <p v-else-if="idle">Optional metric walkthrough · Set for {{ levelLabel }} traders.</p>
      <p v-else>Metric walkthrough in progress. Follow the highlighted card.</p>
      <div class="mt-2 flex flex-wrap gap-2">
        <button v-if="idle || finished" type="button" class="btn-secondary btn-sm" @click="restart">{{ finished ? 'Replay walkthrough' : 'Start walkthrough' }}</button>
        <button type="button" class="btn-secondary btn-sm" @click="reset">Change level</button>
      </div>
    </template>
    <section v-if="level && !finished && !idle" class="popover fixed z-40 p-3" :class="cardPlacement.className" :style="cardPlacement.style" aria-label="Dashboard metrics walkthrough" data-testid="metric-tour-card" @keydown.esc.stop="finish">
      <div class="flex items-center justify-between gap-2">
        <p class="text-xs text-gray-600 dark:text-gray-400">Metric {{ index + 1 }} of {{ steps.length }}</p>
        <button type="button" class="btn-ghost btn-sm" @click="finish">Close</button>
      </div>
      <h3 ref="heading" tabindex="-1" class="heading-card focus:outline-none" aria-live="polite">{{ metric.label }}</h3>
      <p v-if="level !== 'advanced'" data-testid="metric-explanation" class="mt-1">{{ metric.body }}</p>
      <p v-if="level !== 'advanced' && summary?.totalTrades === 0" class="mt-1 text-xs">No closed trades yet. These metrics fill in as positions close.</p>
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" class="btn-link text-xs" @click="reset">Change level</button>
        <button v-if="index > 0" type="button" class="btn-ghost btn-sm ml-auto" @click="index--">Back</button>
        <button v-if="index < steps.length - 1" type="button" class="btn-primary btn-sm" :class="{ 'ml-auto': index === 0 }" @click="index++">Next metric</button>
        <button v-else type="button" class="btn-primary btn-sm ml-auto" @click="finish">Done</button>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useAuthStore } from '@/stores/auth'
import { readTourExperience, saveTourExperience } from '@/utils/tourExperience'

const { formatSignedCurrency } = useCurrencyFormatter()
const props = defineProps({ summary: { type: Object, default: null }, rMode: Boolean })
const emit = defineEmits(['highlight'])
// Anchor the card to the spotlit metric so it is seen on large screens.
const NARROW_VIEWPORT = 640
const VIEWPORT_MARGIN = 16
const CARD_GAP = 12
const CARD_WIDTH = 448
const CARD_ROOM = 200
const SPOTLIGHT_OUTSET = 5
const levels = [
  { id: 'beginner', label: 'Beginner' },
  { id: 'intermediate', label: 'Intermediate' },
  { id: 'advanced', label: 'Advanced' }
]
const authStore = useAuthStore()
// Reuse an earlier answer (this tour or another) instead of asking again. A
// remembered answer waits for "Start walkthrough" rather than popping the
// card open and scrolling the page on every visit.
const level = ref(readTourExperience(authStore.user?.id))
const idle = ref(!!level.value)
const levelLabel = computed(() => levels.find(option => option.id === level.value)?.label.toLowerCase() || '')
const index = ref(0)
const finished = ref(false)
const guide = ref(null)
const heading = ref(null)
const done = ref(null)
const metrics = computed(() => [
  { id: 'net-result', label: props.rMode ? 'Net R' : 'Net P&L', body: props.rMode
    ? 'Measures results in units of initial risk on trades with a recorded stop. Switch to $ to see your result in money.'
    : 'What your closed trades earned or lost after recorded trading costs. Use it to see whether your wins covered your losses and costs.' },
  { id: 'win-rate', label: 'Win Rate', body: 'The share of closed trades counted as wins, with break-even trades included in the total. Read it alongside Profit Factor: winning often does not guarantee a profit.' },
  { id: 'profit-factor', label: 'Profit Factor', body: 'Total gains divided by total losses. Above 1 means gains outweighed losses. With no losses to compare, the ratio is not meaningful.' },
  { id: 'streak', label: 'Streak', body: 'Consecutive winning or losing days. Breakeven days are skipped. Use it to spot sessions worth reviewing, not to predict what happens next.' },
  { id: 'score', label: 'Performance Score', body: 'Combines profitability, risk, and consistency. Open Score to see its six inputs once enough trades have closed; use the weakest input to pick what to review.' }
])
const steps = computed(() => level.value === 'intermediate'
  ? metrics.value.filter(item => ['profit-factor', 'score'].includes(item.id))
  : metrics.value)
const metric = computed(() => steps.value[index.value])
const target = computed(() => level.value && !finished.value && !idle.value ? metric.value?.id : null)
const targetRect = ref(null)
const viewport = ref({ width: window.innerWidth, height: window.innerHeight })
let targetEl = null
let resizeObserver = null
let frame = 0

const DOCKED = { className: 'bottom-4 left-4 right-4 mx-auto max-w-md', style: {} }
const cardPlacement = computed(() => {
  const { width: vw, height: vh } = viewport.value
  const r = targetRect.value
  // Phones, a missing target, or one scrolled out of view: dock at the bottom
  // so Next and Close stay reachable.
  if (vw < NARROW_VIEWPORT || !r || r.top + r.height < 0 || r.top > vh) return DOCKED
  const width = Math.min(CARD_WIDTH, vw - VIEWPORT_MARGIN * 2)
  const left = Math.min(Math.max(r.left, VIEWPORT_MARGIN), vw - width - VIEWPORT_MARGIN)
  const below = r.top + r.height + SPOTLIGHT_OUTSET + CARD_GAP
  const above = r.top - SPOTLIGHT_OUTSET - CARD_GAP
  const style = { width: `${width}px`, left: `${left}px` }
  if (vh - below >= CARD_ROOM) style.top = `${below}px`
  else if (above >= CARD_ROOM) style.bottom = `${vh - above}px`
  else return DOCKED
  return { className: '', style }
})

function measure() {
  viewport.value = { width: window.innerWidth, height: window.innerHeight }
  const rect = targetEl?.isConnected ? targetEl.getBoundingClientRect() : null
  targetRect.value = rect && rect.width > 0 && rect.height > 0
    ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
    : null
}

function scheduleMeasure() {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    measure()
  })
}

function release() {
  targetEl = null
  targetRect.value = null
  resizeObserver?.disconnect()
  resizeObserver = null
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  window.removeEventListener('scroll', scheduleMeasure, { capture: true })
  window.removeEventListener('resize', scheduleMeasure)
}

function attach(el) {
  release()
  if (!el) return
  targetEl = el
  window.addEventListener('scroll', scheduleMeasure, { passive: true, capture: true })
  window.addEventListener('resize', scheduleMeasure, { passive: true })
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(scheduleMeasure)
    resizeObserver.observe(el)
  }
  measure()
}

watch(target, async (id, _old, onCleanup) => {
  let active = true
  onCleanup(() => { active = false })
  emit('highlight', id)
  if (!id) {
    release()
    return
  }
  await nextTick()
  if (!active) return
  const highlighted = document.querySelector(`[data-onboarding-metric="${id}"][data-metric-spotlight]`)
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  highlighted?.scrollIntoView?.({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
  attach(highlighted)
  heading.value?.focus({ preventScroll: true })
})

function choose(id) {
  index.value = 0
  level.value = id
  idle.value = false
  finished.value = false
  saveTourExperience(authStore.user?.id, id)
}

function restart() {
  index.value = 0
  idle.value = false
  finished.value = false
}

async function reset() {
  level.value = null
  saveTourExperience(authStore.user?.id, null)
  await nextTick()
  guide.value?.querySelector('button')?.focus()
}

async function finish() {
  finished.value = true
  await nextTick()
  done.value?.focus()
}

onBeforeUnmount(() => {
  release()
  emit('highlight', null)
})
</script>
