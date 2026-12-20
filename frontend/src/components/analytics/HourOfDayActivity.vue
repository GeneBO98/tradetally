<template>
  <div class="space-y-4">
    <section v-if="activity.top.length">
      <h4 class="text-label mb-2">Busiest hours</h4>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div
          v-for="(h, i) in activity.top"
          :key="h.hour"
          :class="i === 0 ? 'callout-info' : 'card-dense card-dense-body'"
        >
          <div class="flex items-center justify-between">
            <span class="text-sm font-semibold text-gray-900 dark:text-white">{{ hourLabel(h.hour) }}</span>
            <span class="text-xs font-medium text-gray-500 dark:text-gray-400">#{{ i + 1 }}</span>
          </div>
          <div class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white">
            {{ h.trades }} {{ h.trades === 1 ? 'trade' : 'trades' }}
            <span class="text-sm font-normal text-gray-500 dark:text-gray-400">({{ h.share.toFixed(0) }}% of all)</span>
          </div>
          <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {{ h.wins }} wins · {{ h.losses }} losses · {{ h.breakeven }} breakeven
          </div>
          <div class="mt-1 text-sm font-semibold" :class="pnlClass(h.total)">{{ fmt(h.total) }}</div>
        </div>
      </div>
      <p class="mt-3 text-sm text-gray-700 dark:text-gray-300">{{ sentence }}</p>
    </section>

    <HourOfDayBarChart :config="config" :height="height" />
  </div>
</template>

<script setup>
import { computed } from 'vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'
import { chartGain, chartLoss } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR, formatRMagnitude } from '@/utils/rFormat'
import { pnlClass } from '@/utils/metricTone'
import { formatHourLabel } from '@/utils/hourOfDayChart'
import { rankByActivity } from '@/utils/hourOfDayStats'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false }
})

const { formatCurrency } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const activity = computed(() => rankByActivity(props.stats, { rValueMode: props.rValueMode }))
const height = computed(() => Math.max(200, activity.value.rows.length * 28 + 80))

const fmt = v => (props.rValueMode ? formatR(v) : formatCurrency(v))
const fmtMag = v => (props.rValueMode ? formatRMagnitude(v) : formatCurrency(Math.abs(v)))
const hourLabel = h => formatHourLabel(h, use12Hour.value)

const sentence = computed(() => {
  const a = activity.value
  const n = a.top.length
  if (!n) return ''
  let where
  if (n === 1) where = `in the ${hourLabel(a.top[0].hour)} hour`
  else if (a.topSpan.contiguous) where = `between ${hourLabel(a.topSpan.from)} and ${hourLabel((a.topSpan.to + 1) % 24)}`
  else where = `in ${a.top.map(h => hourLabel(h.hour)).join(', ')}`
  const made = a.topTotal >= 0 ? 'made' : 'lost'
  return `You place ${a.topShare.toFixed(0)}% of your trades ${where}, and ${n === 1 ? 'that hour' : 'those hours'} ${made} ${fmtMag(a.topTotal)}.`
})

const GRAY = 'rgba(156, 163, 175, 0.7)'

const config = computed(() => {
  const rows = activity.value.rows
  if (!rows.length) return null
  const labels = rows.map(x => hourLabel(x.hour))
  return {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Wins', data: rows.map(x => x.wins), backgroundColor: chartGain(), borderWidth: 0 },
        { label: 'Losses', data: rows.map(x => x.losses), backgroundColor: chartLoss(), borderWidth: 0 },
        { label: 'Breakeven', data: rows.map(x => x.breakeven), backgroundColor: GRAY, borderWidth: 0 }
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      datasets: { bar: { categoryPercentage: 0.9, barPercentage: 0.8 } },
      scales: {
        x: { stacked: true, beginAtZero: true, title: { display: true, text: 'Trades' }, ticks: { precision: 0 } },
        y: { stacked: true, grid: { display: false }, ticks: { autoSkip: false } }
      },
      plugins: {
        legend: { display: true, position: 'top', labels: { usePointStyle: true, boxWidth: 8 } },
        tooltip: {
          callbacks: {
            title: items => labels[items[0].dataIndex],
            afterBody: items => {
              const x = rows[items[0].dataIndex]
              return [`Total: ${x.trades} trades (${x.share.toFixed(1)}% of all)`, `${props.rValueMode ? 'Total R' : 'Total P&L'}: ${fmt(x.total)}`]
            }
          }
        }
      }
    }
  }
})
</script>
