<template>
  <section v-if="shown" data-tour="simulator-ai-summary" class="mt-3 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
    <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div class="min-w-0">
        <h3 class="heading-card flex items-center gap-1.5">
          <SparklesIcon class="h-4 w-4 shrink-0 text-primary-700 dark:text-primary-400" aria-hidden="true" />
          AI summary
        </h3>
        <p class="text-data-secondary mt-1">{{ intro }}</p>
      </div>
      <button v-if="canWrite" type="button" class="btn-tint btn-sm shrink-0" :disabled="writing" data-summary-write @click="write">
        {{ writing ? 'Writing…' : failed ? 'Try again' : 'Summarize with AI' }}
      </button>
    </div>
    <div v-if="items && overall" class="mt-3 text-sm" data-summary-overall>
      <p class="text-gray-900 dark:text-white">{{ overall.text }}</p>
      <p v-if="overall.caution" class="text-data-secondary mt-1">{{ overall.caution }}</p>
    </div>
    <ul v-if="items" class="mt-3 space-y-3" data-summary-items>
      <li v-for="item in items" :key="item.key" class="border-t border-gray-100 pt-3 text-sm dark:border-gray-700">
        <p class="font-medium text-gray-900 dark:text-white">{{ item.title }}</p>
        <p class="mt-1 text-gray-700 dark:text-gray-300">{{ item.reading }} {{ item.tip }}</p>
        <p v-if="item.caution" class="text-data-secondary mt-1">{{ item.caution }}</p>
      </li>
    </ul>
    <p v-if="notice" class="mt-3 text-sm text-gray-700 dark:text-gray-300" role="status" data-summary-notice>{{ notice }}</p>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { SparklesIcon } from '@heroicons/vue/20/solid'
import api from '@/services/api'
import { useAnalytics } from '@/composables/useAnalytics'

// The AI summary of the simulator's supported patterns. The server decides
// which patterns qualify and checks what the model wrote; this block only
// offers the summary, shows it and says what it cost.
const props = defineProps({
  // pattern_summary from the simulator response: { key, findings, available, reason, cost, items, overall }
  summary: { type: Object, default: null },
  // The date and account filters the simulator was loaded with.
  filters: { type: Object, default: () => ({}) }
})
const { track } = useAnalytics()

const items = ref(null)
// A short paragraph tying the patterns together, when there are at least two.
const overall = ref(null)
const writing = ref(false)
const failed = ref(false)
// Set when asking again cannot help: out of credits, or nothing to summarize.
const blocked = ref(false)
const notice = ref('')

watch(() => props.summary, summary => {
  items.value = summary?.items?.length ? summary.items : null
  overall.value = summary?.overall || null
  failed.value = false
  blocked.value = false
  notice.value = summary?.reason === 'credits' && !items.value
    ? "You're out of AI credits this month. Credits reset at the start of each month."
    : ''
}, { immediate: true })

const patterns = n => `${n} ${n === 1 ? 'pattern' : 'patterns'}`
// Nothing to offer without a supported pattern, or without a way to run AI.
const shown = computed(() => {
  const summary = props.summary
  if (!summary?.findings) return false
  return Boolean(items.value) || summary.available || summary.reason === 'credits'
})
const canWrite = computed(() => !items.value && !blocked.value && props.summary?.available)
const intro = computed(() => {
  if (items.value) {
    return `Written by AI from ${patterns(items.value.length)} below that passed the evidence check. The numbers come from your trades.`
  }
  const cost = props.summary?.cost
  const price = cost > 0 ? ` Uses ${cost} AI ${cost === 1 ? 'credit' : 'credits'}.` : ''
  return `AI can explain the ${patterns(props.summary?.findings || 0)} below that passed the evidence check and suggest what to test.${price}`
})

const MESSAGES = {
  INSUFFICIENT_CREDITS: "You're out of AI credits this month. Credits reset at the start of each month.",
  PRO_REQUIRED: 'The AI summary requires a Pro subscription.',
  NO_SUMMARY: 'AI could not write a summary that matched your numbers. Nothing was charged.',
  NO_FINDINGS: 'No pattern in these trades stands apart from chance yet, so there is nothing to summarize.'
}

async function write() {
  if (writing.value) return
  const asked = props.summary?.key
  writing.value = true
  failed.value = false
  notice.value = ''
  try {
    const response = await api.post('/behavioral-analytics/discipline-simulator/summary', props.filters)
    const result = response.data?.data
    // The filters changed while AI was writing: this summary describes other trades.
    if (props.summary?.key !== asked) return
    items.value = result?.items?.length ? result.items : null
    overall.value = result?.overall || null
    track('simulator_ai_summary_written', { patterns: result?.items?.length || 0, cached: Boolean(result?.cached) })
  } catch (error) {
    if (props.summary?.key !== asked) return
    const code = error.response?.data?.code
    failed.value = true
    blocked.value = ['INSUFFICIENT_CREDITS', 'PRO_REQUIRED', 'NO_FINDINGS'].includes(code)
    notice.value = MESSAGES[code] || 'The AI summary is unavailable right now. Try again in a moment.'
  } finally {
    writing.value = false
  }
}
</script>
