<template>
  <div ref="guide" class="mt-4 text-sm text-gray-700 dark:text-gray-300" data-testid="first-analytics-guide">
    <p v-if="summary?.totalTrades > 0" class="mb-3 font-semibold" role="status">
      {{ summary.totalTrades }} closed {{ Number(summary.totalTrades) === 1 ? 'trade' : 'trades' }}
      · {{ formatSignedCurrency(summary.totalNetPnL ?? summary.totalPnL) }} net P&amp;L
      · {{ (100 * Number(summary.winningTrades || 0) / summary.totalTrades).toFixed(1) }}% win rate
    </p>
    <p v-else-if="summary" class="mb-3">Your results will appear when you close a trade.</p>
    <template v-if="!level">
      <p class="font-semibold">Optional metric walkthrough · How much trading experience do you have?</p>
      <div class="mt-2 flex flex-wrap gap-2" role="group" aria-label="Trading experience">
        <button v-for="option in levels" :key="option.id" type="button" class="btn-secondary btn-sm" @click="choose(option.id)">{{ option.label }}</button>
      </div>
    </template>
    <template v-else-if="finished">
      <p ref="done" role="status" tabindex="-1">Dashboard tour complete. Continue below when you’re ready.</p>
      <button type="button" class="btn-link mt-2" @click="reset">Change level</button>
    </template>
    <section v-else class="popover fixed bottom-4 left-4 right-4 z-40 mx-auto max-w-md p-3" aria-label="Dashboard metrics tour" @keydown.esc.stop="finish">
      <div class="flex items-center justify-between gap-2">
        <p class="text-xs text-gray-600 dark:text-gray-400">Dashboard metrics · {{ index + 1 }} of {{ steps.length }}</p>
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

const { formatSignedCurrency } = useCurrencyFormatter()
const props = defineProps({ summary: { type: Object, default: null }, rMode: Boolean })
const emit = defineEmits(['highlight'])
const levels = [
  { id: 'beginner', label: 'Beginner' },
  { id: 'intermediate', label: 'Intermediate' },
  { id: 'advanced', label: 'Advanced' }
]
const level = ref(null)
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
  { id: 'streak', label: 'Streak', body: 'Consecutive winning or losing days. Use it to spot sessions worth reviewing, not to predict what happens next.' },
  { id: 'score', label: 'Performance Score', body: 'Combines profitability, risk, and consistency. Open Score to see its six inputs once enough trades have closed; use the weakest input to pick what to review.' }
])
const steps = computed(() => level.value === 'intermediate'
  ? metrics.value.filter(item => ['profit-factor', 'score'].includes(item.id))
  : metrics.value)
const metric = computed(() => steps.value[index.value])
const target = computed(() => level.value && !finished.value ? metric.value?.id : null)

watch(target, async (id, _old, onCleanup) => {
  let active = true
  onCleanup(() => { active = false })
  emit('highlight', id)
  if (!id) return
  await nextTick()
  if (!active) return
  const highlighted = document.querySelector(`[data-onboarding-metric="${id}"][data-metric-spotlight]`)
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  highlighted?.scrollIntoView?.({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
  heading.value?.focus({ preventScroll: true })
})

function choose(id) {
  index.value = 0
  level.value = id
  finished.value = false
}

async function reset() {
  level.value = null
  await nextTick()
  guide.value?.querySelector('button')?.focus()
}

async function finish() {
  finished.value = true
  await nextTick()
  done.value?.focus()
}

onBeforeUnmount(() => emit('highlight', null))
</script>
