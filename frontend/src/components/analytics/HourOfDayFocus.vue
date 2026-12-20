<template>
  <HourOfDayAssessmentState :loading="loading" :error="error" :ready="Boolean(data)" class="space-y-4" @retry="$emit('retry')">
    <div class="space-y-4">
      <HourOfDayAssessmentGuide :min-sample="assessment.minSample" />

      <p class="text-sm text-gray-700 dark:text-gray-300">{{ summaryText }}</p>

      <template v-if="assessment.focus.length">
        <h4 :class="GAIN" class="text-label">Focus — making money consistently, not just luck</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.focus" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="focus" />
        </div>
      </template>

      <template v-if="assessment.promising.length">
        <h4 class="text-label">Promising — looks good, not proven yet</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.promising" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="promising" />
        </div>
      </template>

      <template v-if="assessment.unclear.length">
        <h4 class="text-label">Made money, but it could be luck</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.unclear" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="unclear" />
        </div>
      </template>

      <p v-if="assessment.notEnoughData.length" class="text-xs text-gray-500 dark:text-gray-400">
        Not enough data (fewer than {{ assessment.minSample }} {{ rValueMode ? 'trades with a stop loss' : 'trades' }}): {{ assessment.notEnoughData.map(h => hourLabel(h.hour)).join(', ') }}
      </p>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        Bars show the total {{ rValueMode ? 'R' : 'P&L' }} per hour, most positive first. Green = focus, light green = promising, gray = made money but could be luck, muted gray = lost money or not enough data.
      </p>
      <HourOfDayBarChart :config="config" :height="height" />
    </div>
  </HourOfDayAssessmentState>
</template>

<script setup>
import { computed } from 'vue'
import HourOfDayAssessmentState from '@/components/analytics/HourOfDayAssessmentState.vue'
import HourOfDayAssessmentGuide from '@/components/analytics/HourOfDayAssessmentGuide.vue'
import HourOfDayAssessmentCard from '@/components/analytics/HourOfDayAssessmentCard.vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'
import { chartGain } from '@/lib/chartSetup'
import { assessmentBarConfig } from '@/lib/hourOfDayAssessmentChart'
import { formatHourLabel } from '@/utils/hourOfDayChart'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR, formatRMagnitude } from '@/utils/rFormat'
import { GAIN } from '@/utils/metricTone'
import { assessFocus } from '@/utils/hourOfDayAssessment'

const props = defineProps({
  data: { type: Object, default: null }, // /analytics/hours/assessment response
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
  rValueMode: { type: Boolean, default: false }
})
defineEmits(['retry'])

const { formatCurrency } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const fmt = v => (props.rValueMode ? formatR(v) : formatCurrency(v))
const fmtMag = v => (props.rValueMode ? formatRMagnitude(v) : formatCurrency(Math.abs(v)))
const hourLabel = h => formatHourLabel(h, use12Hour.value)

const assessment = computed(() => assessFocus(props.data, { rValueMode: props.rValueMode, format: fmt }))

const summaryText = computed(() => {
  const { focus, promising, unclear, summary } = assessment.value
  if (focus.length) {
    const n = summary.focusCount
    return `${n === 1 ? 'This hour made' : `These ${n} hours made`} you ${fmtMag(summary.focusTotal)}.`
  }
  if (promising.length) return 'No hour is clearly good yet — these look promising:'
  if (unclear.length) return 'No hour is clearly good yet. Some hours made money, but it could be a few lucky trades.'
  return 'No hour with enough trades made money overall.'
})

const height = computed(() => Math.max(200, assessment.value.hours.length * 28 + 56))

const COLORS = {
  focus: () => chartGain(0.9),
  promising: () => chartGain(0.45),
  unclear: () => 'rgba(107, 114, 128, 0.7)',
  losing: () => 'rgba(156, 163, 175, 0.5)',
  notEnoughData: () => 'rgba(156, 163, 175, 0.3)'
}
const VERDICT_TEXT = { focus: 'Focus', promising: 'Promising', unclear: 'Made money, could be luck', losing: 'Lost money overall', notEnoughData: 'Not enough data' }

const config = computed(() => assessmentBarConfig({
  rows: assessment.value.hours,
  hourLabel,
  fmt,
  unit: props.rValueMode ? 'Total R' : 'Total P&L',
  colorOf: x => COLORS[x.focusVerdict]?.() ?? COLORS.notEnoughData(),
  verdictText: x => VERDICT_TEXT[x.focusVerdict],
  side: 'win'
}))
</script>
