<template>
  <section v-if="shown" class="mt-3 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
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
    <p v-if="writing" class="text-data-secondary mt-2">You can leave this page. The summary will be here when you come back.</p>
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
import { useAnalytics } from '@/composables/useAnalytics'
import { useBackgroundTask } from '@/composables/useBackgroundTask'

// The AI summary of the simulator's supported patterns. The server decides
// which patterns qualify and checks what the model wrote; this block only
// offers the summary, shows it and says what it cost.
const props = defineProps({
  // pattern_summary from the simulator response: { key, findings, available, reason, cost, items }
  summary: { type: Object, default: null },
  // Trade filters for the displayed patterns, without the replay rules.
  filters: { type: Object, default: () => ({}) }
})
const { track } = useAnalytics()

const items = ref(null)
const failed = ref(false)
// Set when asking again cannot help: out of credits, or nothing to summarize.
const blocked = ref(false)
const notice = ref('')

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

const { running: writing, start, resume } = useBackgroundTask('pattern_summary', {
  onDone(body) {
    const result = body?.data
    items.value = result?.items?.length ? result.items : null
    track('simulator_ai_summary_written', { patterns: result?.items?.length || 0, cached: Boolean(result?.cached) })
  },
  onFailed(error) {
    const code = error.response?.data?.code
    failed.value = true
    blocked.value = ['INSUFFICIENT_CREDITS', 'PRO_REQUIRED', 'NO_FINDINGS'].includes(code)
    notice.value = MESSAGES[code] || 'The AI summary is unavailable right now. Try again in a moment.'
  }
})

function write() {
  if (writing.value) return
  failed.value = false
  notice.value = ''
  // The key names these exact patterns. Changing the filters while AI writes
  // moves this block to the new key, and the summary waits under the old one.
  start('/behavioral-analytics/discipline-simulator/summary', props.filters, { subject: props.summary.key })
}

watch(() => props.summary, summary => {
  items.value = summary?.items?.length ? summary.items : null
  failed.value = false
  blocked.value = false
  notice.value = summary?.reason === 'credits' && !items.value
    ? "You're out of AI credits this month. Credits reset at the start of each month."
    : ''
  if (summary?.key) resume(summary.key)
}, { immediate: true })
</script>
