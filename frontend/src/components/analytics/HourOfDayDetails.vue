<template>
  <div>
    <div class="overflow-x-auto">
      <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
        <thead class="table-head">
          <tr>
            <th
              v-for="col in columns"
              :key="col.key"
              scope="col"
              class="table-th px-4 py-2"
              :class="col.key === 'hour' ? 'text-left sticky left-0 z-10 bg-gray-50 dark:bg-gray-900' : 'text-right'"
              :aria-sort="ariaSort(col.key)"
            >
              <button
                type="button"
                class="inline-flex items-center gap-1 uppercase tracking-wider font-medium hover:text-gray-900 dark:hover:text-white"
                :title="col.title"
                :data-sort-key="col.key"
                @click="toggleSort(col.key)"
              >
                {{ col.label }}
                <span aria-hidden="true" class="w-3 inline-block">{{ sortKey === col.key ? (sortDir === 'asc' ? '▲' : '▼') : '' }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
          <tr v-for="row in sortedRows" :key="row.hour" data-testid="details-row">
            <td class="whitespace-nowrap px-4 py-3 sticky left-0 z-10 bg-white dark:bg-gray-800" data-testid="hour-cell">
              <span class="badge-primary">{{ hourLabel(row.hour) }}</span>
            </td>
            <td class="whitespace-nowrap text-right text-sm text-gray-900 dark:text-white px-4 py-3">
              {{ row.trades }}
            </td>
            <td v-if="showBreakeven" class="whitespace-nowrap text-right text-sm px-4 py-3">
              <span v-if="row.breakeven > 0" class="badge-neutral">{{ row.breakeven }}</span>
              <span v-else class="text-gray-400">-</span>
            </td>
            <td class="whitespace-nowrap text-right text-sm text-gray-900 dark:text-white px-4 py-3">
              <div class="flex flex-col">
                <span>{{ winRateInclBE(row.raw) }}%<span v-if="row.breakeven > 0" class="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">incl. BE</span></span>
                <span v-if="row.breakeven > 0" class="text-xs text-gray-500 dark:text-gray-400">{{ winRateExclBE(row.raw) }}% excl. BE</span>
              </div>
            </td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="pnlClass(row.avgWin)">{{ fmt(row.avgWin) }}</td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="pnlClass(row.avgLoss)">{{ fmt(row.avgLoss) }}</td>
            <td class="whitespace-nowrap text-right text-sm text-gray-900 dark:text-white px-4 py-3">
              {{ row.payoff === null ? '-' : row.payoff.toFixed(2) }}
            </td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3">
              <span v-if="row.breakEvenWinRate === null" class="text-gray-400">-</span>
              <span
                v-else
                :class="row.beatsBreakEven ? 'badge-success' : 'badge-danger'"
                :title="breakEvenLabel(row)"
              >
                {{ row.breakEvenWinRate.toFixed(0) }}%
                <span aria-hidden="true">{{ row.beatsBreakEven ? '✓' : '✗' }}</span>
                <span class="sr-only">{{ row.beatsBreakEven ? 'Beats break-even' : 'Below break-even' }}</span>
              </span>
            </td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="pnlClass(row.total)">{{ fmt(row.total) }}</td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="pnlClass(row.avg)">{{ fmt(row.avg) }}</td>
            <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="pnlClass(row.withoutTop2)">{{ fmt(row.withoutTop2) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="mt-3 text-xs text-gray-500 dark:text-gray-400">
      Break-even win rate = the win rate this hour needs, given its average win and loss sizes.
      "Without 2 best trades" shows how much an hour depends on a few big winners.
    </p>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { pnlClass } from '@/utils/metricTone'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatHourLabel } from '@/utils/hourOfDayChart'
import { winRateInclBE, winRateExclBE } from '@/utils/analyticsFormatters'
import { formatR } from '@/utils/rFormat'
import { buildHourDetails, sortDetails } from '@/utils/hourOfDayDetails'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false },
  calculationMethod: { type: String, default: 'Average' }
})

const { formatCurrency } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const rows = computed(() => buildHourDetails(props.stats, { rValueMode: props.rValueMode }))
const showBreakeven = computed(() => rows.value.some(r => r.breakeven > 0))

const sortKey = ref('hour')
const sortDir = ref('asc')
const sortedRows = computed(() => sortDetails(rows.value, sortKey.value, sortDir.value))

function toggleSort(key) {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortKey.value = key
    sortDir.value = key === 'hour' ? 'asc' : 'desc'
  }
}

function ariaSort(key) {
  if (sortKey.value !== key) return 'none'
  return sortDir.value === 'asc' ? 'ascending' : 'descending'
}

const fmt = v => {
  if (v === null || v === undefined) return '-'
  return props.rValueMode ? formatR(v) : formatCurrency(v)
}
const hourLabel = h => formatHourLabel(h, use12Hour.value)

function breakEvenLabel(row) {
  const verdict = row.beatsBreakEven ? 'Beats break-even' : 'Below break-even'
  const scope = row.breakeven > 0 ? 'of decided trades' : 'of the time'
  return `${verdict}: wins ${row.decidedWinRate.toFixed(0)}% ${scope}, needs ${row.breakEvenWinRate.toFixed(0)}%`
}

const unit = computed(() => (props.rValueMode ? ' (R)' : ''))

const columns = computed(() => {
  const cols = [
    { key: 'hour', label: 'Hour' },
    { key: 'trades', label: 'Trades' }
  ]
  if (showBreakeven.value) cols.push({ key: 'breakeven', label: 'Breakeven' })
  cols.push(
    { key: 'winRate', label: 'Win rate' },
    { key: 'avgWin', label: `Avg win${unit.value}` },
    { key: 'avgLoss', label: `Avg loss${unit.value}` },
    { key: 'payoff', label: 'Win ÷ loss', title: 'Average win divided by average loss size' },
    { key: 'breakEvenWinRate', label: 'Break-even win rate', title: 'The win rate needed to break even given average win and loss sizes' },
    { key: 'total', label: props.rValueMode ? 'Total R' : 'Total P&L' },
    { key: 'avg', label: `${props.calculationMethod} ${props.rValueMode ? 'R' : 'P&L'}` },
    { key: 'withoutTop2', label: `Without 2 best trades${unit.value}`, title: 'Total after removing the two largest winners' }
  )
  return cols
})
</script>
