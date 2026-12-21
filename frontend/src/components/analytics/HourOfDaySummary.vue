<template>
  <div v-if="summary.worst.length || summary.best.length" class="space-y-4">
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <section v-if="summary.worst.length">
        <h4 class="text-label mb-2">
          Worst hours
        </h4>
        <div class="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3 gap-2">
          <div
            v-for="(h, i) in summary.worst"
            :key="h.hour"
            :class="i === 0 ? 'callout-danger' : 'card-dense card-dense-body'"
          >
            <div class="flex items-center justify-between">
              <span class="text-sm font-semibold text-gray-900 dark:text-white">{{ hourLabel(h.hour) }}</span>
              <span class="text-xs font-medium text-gray-500 dark:text-gray-400">#{{ i + 1 }}</span>
            </div>
            <div class="stat-value stat-value-sm mt-1" :class="pnlClass(h.total)">
              {{ fmt(h.total) }}
            </div>
            <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ subLine(h) }}</div>
          </div>
        </div>
      </section>

      <section v-if="summary.best.length">
        <h4 class="text-label mb-2">
          Best hours
        </h4>
        <div class="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3 gap-2">
          <div
            v-for="(h, i) in summary.best"
            :key="h.hour"
            :class="i === 0 ? 'callout-success' : 'card-dense card-dense-body'"
          >
            <div class="flex items-center justify-between">
              <span class="text-sm font-semibold text-gray-900 dark:text-white">{{ hourLabel(h.hour) }}</span>
              <span class="text-xs font-medium text-gray-500 dark:text-gray-400">#{{ i + 1 }}</span>
            </div>
            <div class="stat-value stat-value-sm mt-1" :class="pnlClass(h.total)">
              {{ fmt(h.total) }}
            </div>
            <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ subLine(h) }}</div>
          </div>
        </div>
      </section>
    </div>

    <p v-if="summary.worst.length" class="text-sm text-gray-700 dark:text-gray-300">
      {{ worstSentence }}
    </p>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR, formatRMagnitude } from '@/utils/rFormat'
import { pnlClass } from '@/utils/metricTone'
import { summarizeHours, formatHourLabel } from '@/utils/hourOfDayChart'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false }
})

const { formatCurrency } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const summary = computed(() => summarizeHours(props.stats, { rValueMode: props.rValueMode }))

function fmt(v) {
  return props.rValueMode ? formatR(v) : formatCurrency(v)
}
function hourLabel(hour) {
  return formatHourLabel(hour, use12Hour.value)
}
function subLine(h) {
  return `${h.trades} ${h.trades === 1 ? 'trade' : 'trades'} · ${Math.round(h.winRate)}% win rate · avg ${fmt(h.avg)}`
}

const worstSentence = computed(() => {
  const s = summary.value
  const n = s.worst.length
  const subject = n === 1 ? 'Your worst hour' : `Your ${n} worst hours`
  const lost = props.rValueMode ? formatRMagnitude(s.worstTotal) : fmt(Math.abs(s.worstTotal))
  return `${subject} lost ${lost} in total. Without ${n === 1 ? 'it' : 'them'}, your net ${props.rValueMode ? 'R' : 'P&L'} for this period would be ${fmt(s.netWithoutWorst)} instead of ${fmt(s.netTotal)}.`
})
</script>
