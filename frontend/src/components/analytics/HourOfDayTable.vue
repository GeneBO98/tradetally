<template>
  <div class="card">
    <div class="card-body">
      <h3 class="heading-card">Hour of Day Performance</h3>
      <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">{{ currentView.subtitle }}</p>
      <div v-if="stats.length > 0" class="mb-4 overflow-x-auto">
        <div class="segmented" role="group" aria-label="Hour of day view">
          <button
            v-for="v in VIEWS"
            :key="v.id"
            type="button"
            class="segment"
            :class="view === v.id ? 'segment-active' : ''"
            :aria-pressed="view === v.id"
            @click="setView(v.id)"
          >
            {{ v.label }}
          </button>
        </div>
      </div>
      <div v-if="stats.length === 0" class="text-center py-8 text-gray-500 dark:text-gray-400">
        No trades with entry times in this range
      </div>
      <template v-else>
      <template v-if="view === 'pnl'">
        <HourOfDaySummary :stats="stats" :r-value-mode="rValueMode" class="mb-6" />
        <HourOfDayChart :stats="stats" :r-value-mode="rValueMode" class="mb-6" />
      </template>
      <HourOfDayWinRate v-else-if="view === 'winRate'" :stats="stats" :r-value-mode="rValueMode" class="mb-6" />
      <HourOfDayActivity v-else-if="view === 'activity'" :stats="stats" :r-value-mode="rValueMode" class="mb-6" />
      <HourOfDayFocus
        v-else-if="view === 'focus'"
        :data="assessment"
        :loading="assessmentLoading"
        :error="assessmentError"
        :r-value-mode="rValueMode"
        class="mb-6"
        @retry="loadAssessment"
      />
      <HourOfDayAvoid
        v-else-if="view === 'avoid'"
        :data="assessment"
        :loading="assessmentLoading"
        :error="assessmentError"
        :r-value-mode="rValueMode"
        class="mb-6"
        @retry="loadAssessment"
      />
      <HourOfDayDetails
        v-else
        :stats="stats"
        :r-value-mode="rValueMode"
        :calculation-method="calculationMethod"
      />
      </template>
    </div>
  </div>
</template>

<script setup>
import HourOfDayChart from '@/components/analytics/HourOfDayChart.vue'
import { ref, computed, watch } from 'vue'
import HourOfDayWinRate from '@/components/analytics/HourOfDayWinRate.vue'
import HourOfDayActivity from '@/components/analytics/HourOfDayActivity.vue'
import HourOfDayAvoid from '@/components/analytics/HourOfDayAvoid.vue'
import HourOfDayDetails from '@/components/analytics/HourOfDayDetails.vue'
import HourOfDayFocus from '@/components/analytics/HourOfDayFocus.vue'
import HourOfDaySummary from '@/components/analytics/HourOfDaySummary.vue'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false },
  calculationMethod: { type: String, default: 'Average' },
  // () => Promise<assessment response>; uses the page's current filters.
  fetchAssessment: { type: Function, default: null }
})


const VIEWS = [
  { id: 'pnl', label: 'P&L', subtitle: 'Which hours make and lose you money' },
  { id: 'winRate', label: 'Win rate', subtitle: 'Which hours you win most and least often' },
  { id: 'activity', label: 'Activity', subtitle: 'Which hours you trade the most, wins and losses together' },
  { id: 'focus', label: 'Focus', subtitle: 'Hours where your results are good, and unlikely to be just luck' },
  { id: 'avoid', label: 'Avoid', subtitle: 'Hours that cost you money, and are unlikely to be just bad luck' },
  { id: 'details', label: 'Details', subtitle: 'Every hour in numbers: win rate, average win and loss, and what each hour needs to break even' }
]
const VIEW_KEY = 'hourOfDayView'

function loadView() {
  try {
    const stored = localStorage.getItem(VIEW_KEY)
    return VIEWS.some(v => v.id === stored) ? stored : 'pnl'
  } catch {
    return 'pnl'
  }
}

const view = ref(loadView())
const currentView = computed(() => VIEWS.find(v => v.id === view.value) || VIEWS[0])

function setView(id) {
  view.value = id
  try {
    localStorage.setItem(VIEW_KEY, id)
  } catch {
    // storage unavailable; selection still works for this session
  }
}

// Focus and Avoid share one assessment, fetched only when one of them is open and
// refetched when the page's filters reload `stats`. The R toggle needs no refetch
// (the response carries both P&L and R).
const assessment = ref(null)
const assessmentLoading = ref(false)
const assessmentError = ref('')
let assessmentSeq = 0

async function loadAssessment() {
  if (!props.fetchAssessment) return
  const seq = ++assessmentSeq
  assessmentLoading.value = true
  assessmentError.value = ''
  try {
    const data = await props.fetchAssessment()
    if (seq !== assessmentSeq) return
    assessment.value = data
  } catch (e) {
    if (seq !== assessmentSeq) return
    assessmentError.value = e?.response?.data?.error || 'Could not load the hour analysis. Please try again.'
  } finally {
    if (seq === assessmentSeq) assessmentLoading.value = false
  }
}

const needsAssessment = () => view.value === 'focus' || view.value === 'avoid'
let lastRMode = props.rValueMode

watch(() => props.stats, () => {
  // R mode swaps `stats` for a filtered copy; that changes nothing in the assessment.
  if (props.rValueMode !== lastRMode) {
    lastRMode = props.rValueMode
    return
  }
  // Filters changed: the cached assessment no longer matches.
  assessment.value = null
  if (needsAssessment() && props.stats.length > 0) loadAssessment()
})
watch(view, () => {
  if (needsAssessment() && !assessment.value && !assessmentLoading.value && props.stats.length > 0) loadAssessment()
}, { immediate: true })
</script>
