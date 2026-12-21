<template>
  <div class="space-y-4">
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <section v-for="group in groups" :key="group.title" v-show="group.items.length">
        <h4 class="text-label mb-2">{{ group.title }}</h4>
        <div class="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3 gap-2">
          <div
            v-for="(h, i) in group.items"
            :key="h.hour"
            :class="i === 0 ? group.callout : 'card-dense card-dense-body'"
          >
            <div class="flex items-center justify-between">
              <span class="text-sm font-semibold text-gray-900 dark:text-white">{{ hourLabel(h.hour) }}</span>
              <span class="text-xs font-medium text-gray-500 dark:text-gray-400">#{{ i + 1 }}</span>
            </div>
            <div class="stat-value stat-value-sm mt-1" :class="group.tone">{{ h.winRate.toFixed(0) }}%</div>
            <div class="text-xs text-gray-500 dark:text-gray-400">
              {{ group.bound === 'lower' ? `likely at least ${h.lower.toFixed(0)}%` : `likely at most ${h.upper.toFixed(0)}%` }}
            </div>
            <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {{ h.trades }} {{ h.trades === 1 ? 'trade' : 'trades' }} · {{ h.wins }} wins / {{ h.losses }} losses ·
              <span :class="pnlClass(rValueMode ? h.totalR : h.total)">{{ fmt(rValueMode ? h.totalR : h.total) }}</span>
            </div>
            <div v-if="payoffFor(h.hour)" class="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="payoff-line">
              Avg win {{ fmtMag(payoffFor(h.hour).avgWin) }} vs avg loss {{ fmtMag(payoffFor(h.hour).avgLoss) }} ·
              <template v-if="payoffFor(h.hour).breakeven > 0">wins {{ payoffFor(h.hour).decidedWinRate.toFixed(0) }}% of decided trades, </template>needs {{ payoffFor(h.hour).breakEvenWinRate.toFixed(0) }}% to break even
              <span :class="payoffFor(h.hour).beatsBreakEven ? GAIN : LOSS" aria-hidden="true">{{ payoffFor(h.hour).beatsBreakEven ? '✓' : '✗' }}</span>
              <span class="sr-only">{{ payoffFor(h.hour).beatsBreakEven ? '(beats break-even)' : '(below break-even)' }}</span>
            </div>
          </div>
        </div>
      </section>
    </div>

    <p v-if="ranking.best.length" class="text-sm text-gray-700 dark:text-gray-300">
      Your overall win rate is {{ ranking.overall.toFixed(0) }}%. Best: {{ hourLabel(ranking.best[0].hour) }} at
      {{ ranking.best[0].winRate.toFixed(0) }}% ({{ ranking.best[0].trades }} trades, likely at least {{ ranking.best[0].lower.toFixed(0) }}%).
    </p>
    <p v-else class="text-sm text-gray-700 dark:text-gray-300">
      Your overall win rate is {{ ranking.overall.toFixed(0) }}%. No hour has enough trades to rank yet.
    </p>
    <p class="text-xs text-gray-500 dark:text-gray-400">
      Hours with fewer than {{ ranking.minSample }} trades aren't ranked
      <span v-if="ranking.hasSmall">— shown in gray on the chart.</span><span v-else>.</span>
      Win rate counts breakeven trades as non-wins.
    </p>
    <p class="text-xs text-gray-500 dark:text-gray-400">
      Best and lowest are ranked by the Wilson score interval, so an hour with only a few trades can't top the list on a lucky streak.
    </p>

    <HourOfDayBarChart :config="config" :height="height" />
  </div>
</template>

<script setup>
import { computed } from 'vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'
import { Chart, chartGain, chartLoss } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR, formatRMagnitude } from '@/utils/rFormat'
import { pnlClass, GAIN, LOSS } from '@/utils/metricTone'
import { formatHourLabel } from '@/utils/hourOfDayChart'
import { rankByWinRate } from '@/utils/hourOfDayStats'
import { buildHourDetails } from '@/utils/hourOfDayDetails'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false }
})

const { formatCurrency } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const ranking = computed(() => rankByWinRate(props.stats))
const detailsByHour = computed(() => new Map(buildHourDetails(props.stats, { rValueMode: props.rValueMode }).map(d => [d.hour, d])))
const payoffFor = hour => {
  const d = detailsByHour.value.get(hour)
  return d && d.breakEvenWinRate !== null ? d : null
}
const height = computed(() => Math.max(200, ranking.value.rows.length * 28 + 56))

const fmt = v => (props.rValueMode ? formatR(v) : formatCurrency(v))
const fmtMag = v => (props.rValueMode ? formatRMagnitude(v) : formatCurrency(Math.abs(v)))
const hourLabel = h => formatHourLabel(h, use12Hour.value)

const groups = computed(() => [
  { title: 'Best win rate', items: ranking.value.best, tone: GAIN, bound: 'lower', callout: 'callout-success' },
  { title: 'Lowest win rate', items: ranking.value.worst, tone: LOSS, bound: 'upper', callout: 'callout-danger' }
])

const GRAY = 'rgba(156, 163, 175, 0.55)'

const config = computed(() => {
  const r = ranking.value
  const rows = r.rows
  if (!rows.length) return null
  const labels = rows.map(x => `${hourLabel(x.hour)}${x.small ? ` (n=${x.trades})` : ''}`)
  const overall = r.overall
  // Vertical dashed reference line at the overall win rate (no annotation plugin registered).
  const overallLine = {
    id: 'overallWinRate',
    afterDatasetsDraw(chart) {
      const { ctx, chartArea, scales } = chart
      const x = scales.x.getPixelForValue(overall)
      ctx.save()
      ctx.setLineDash([6, 4])
      ctx.lineWidth = 2
      ctx.strokeStyle = Chart.defaults.color
      ctx.beginPath()
      ctx.moveTo(x, chartArea.top)
      ctx.lineTo(x, chartArea.bottom)
      ctx.stroke()
      ctx.setLineDash([])
      ctx.fillStyle = Chart.defaults.color
      ctx.font = '11px sans-serif'
      ctx.textAlign = x > chartArea.right - 90 ? 'right' : 'left'
      ctx.fillText(`Overall ${overall.toFixed(0)}%`, x + (ctx.textAlign === 'right' ? -4 : 4), chartArea.top + 10)
      ctx.restore()
    }
  }
  return {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        label: 'Win rate',
        data: rows.map(x => x.winRate),
        backgroundColor: rows.map(x => (x.small ? GRAY : x.winRate >= overall ? chartGain() : chartLoss())),
        borderWidth: 1,
        categoryPercentage: 0.9,
        barPercentage: 0.8
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { min: 0, max: 100, title: { display: true, text: 'Win rate (%)' }, ticks: { callback: v => `${v}%` } },
        y: { grid: { display: false }, ticks: { autoSkip: false } }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: items => labels[items[0].dataIndex],
            label: ctx => `Win rate: ${rows[ctx.dataIndex].winRate.toFixed(1)}%`,
            afterBody: items => {
              const x = rows[items[0].dataIndex]
              const lines = [
                `${x.trades} trades · ${x.wins} wins / ${x.losses} losses${x.breakeven ? ` / ${x.breakeven} BE` : ''}`,
                `Overall win rate: ${overall.toFixed(1)}%`
              ]
              if (x.small) lines.push(`Only ${x.trades} trades — too few to rank`)
              return lines
            }
          }
        }
      }
    },
    plugins: [overallLine]
  }
})
</script>
