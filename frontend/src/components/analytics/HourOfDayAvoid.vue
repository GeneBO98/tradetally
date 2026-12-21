<template>
  <HourOfDayAssessmentState :loading="loading" :error="error" :ready="Boolean(data)" class="space-y-4" @retry="$emit('retry')">
    <div class="space-y-4">
      <HourOfDayAssessmentGuide :min-sample="assessment.minSample" />

      <p class="text-sm text-gray-700 dark:text-gray-300">{{ summaryText }}</p>

      <template v-if="assessment.avoid.length">
        <h4 :class="LOSS" class="text-label">Avoid — losing consistently, not just bad luck</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.avoid" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="avoid" />
        </div>
      </template>

      <template v-if="assessment.caution.length">
        <h4 :class="WARN" class="text-label">Caution — likely losing, but not certain</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.caution" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="caution" />
        </div>
      </template>

      <template v-if="assessment.unclear.length">
        <h4 class="text-label">Lost money, but could be bad luck</h4>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <HourOfDayAssessmentCard v-for="h in assessment.unclear" :key="h.hour" :h="h" :label="hourLabel(h.hour)" tone="unclear" />
        </div>
      </template>

      <p v-if="assessment.notEnoughData.length" class="text-xs text-gray-500 dark:text-gray-400">
        Not enough data (fewer than {{ assessment.minSample }} {{ rValueMode ? 'trades with a stop loss' : 'trades' }}): {{ assessment.notEnoughData.map(h => hourLabel(h.hour)).join(', ') }}
      </p>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        Bars show the total {{ rValueMode ? 'R' : 'P&L' }} per hour, most negative first. Red = avoid, yellow = caution, gray = lost money but could be luck, green = made money, light gray = not enough data.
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
import { chartGain, chartLoss, chartWarn } from '@/lib/chartSetup'
import { assessmentBarConfig } from '@/lib/hourOfDayAssessmentChart'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR, formatRMagnitude } from '@/utils/rFormat'
import { formatHourLabel } from '@/utils/hourOfDayChart'
import { LOSS } from '@/utils/metricTone'
import { assessAvoid } from '@/utils/hourOfDayAssessment'

const WARN = 'text-yellow-600 dark:text-yellow-400'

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

const assessment = computed(() => assessAvoid(props.data, { rValueMode: props.rValueMode, format: fmt }))

const summaryText = computed(() => {
  const { avoid, caution, unclear, summary } = assessment.value
  if (!avoid.length) {
    const base = 'No hour is clearly bad yet — none lost money consistently enough to rule out bad luck.'
    if (caution.length) return `${base} These hours are worth watching:`
    if (unclear.length) return `${base} Some hours lost money, but that could easily be chance.`
    return `${base} None of your hours with enough trades lost money overall.`
  }
  const n = summary.avoidCount
  return `${n === 1 ? 'This hour costs' : `These ${n} hours cost`} you ${fmtMag(summary.avoidTotal)} in total. `
    + `Without ${n === 1 ? 'it' : 'them'}, your net ${props.rValueMode ? 'R' : 'P&L'} would be ${fmt(summary.netWithoutAvoid)} instead of ${fmt(summary.netTotal)}.`
})

const height = computed(() => Math.max(200, assessment.value.hours.length * 28 + 56))

const COLORS = {
  avoid: () => chartLoss(),
  caution: () => chartWarn(),
  unclear: () => 'rgba(107, 114, 128, 0.7)',
  ok: () => chartGain(0.7),
  notEnoughData: () => 'rgba(156, 163, 175, 0.35)'
}
const VERDICT_TEXT = { avoid: 'Avoid', caution: 'Caution', unclear: 'Lost money, could be bad luck', ok: 'Made money', notEnoughData: 'Not enough data' }

const config = computed(() => assessmentBarConfig({
  rows: assessment.value.hours,
  hourLabel,
  fmt,
  unit: props.rValueMode ? 'Total R' : 'Total P&L',
  colorOf: x => COLORS[x.verdict]?.() ?? COLORS.notEnoughData(),
  verdictText: x => VERDICT_TEXT[x.verdict],
  side: 'loss'
}))
</script>
