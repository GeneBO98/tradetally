<template>
  <div class="relative" :style="{ height: `${chartHeight}px` }">
    <canvas ref="canvasRef" class="absolute inset-0 w-full h-full"></canvas>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { Chart, chartGain, chartLoss } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { formatR } from '@/utils/rFormat'
import { rankHours, formatHourLabel } from '@/utils/hourOfDayChart'

const props = defineProps({
  stats: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false }
})

const { formatCurrency, currencySymbol } = useCurrencyFormatter()
const { use12Hour } = useUserTimezone()

const canvasRef = ref(null)
let chart = null

const rows = computed(() => rankHours(props.stats, { rValueMode: props.rValueMode }))
// ~28px per bar plus room for the axis; never cramped
const chartHeight = computed(() => Math.max(200, rows.value.length * 28 + 56))

function formatValue(v) {
  return props.rValueMode ? formatR(v) : formatCurrency(v)
}

function render() {
  if (!canvasRef.value) return
  if (chart) {
    chart.destroy()
    chart = null
  }
  const series = rows.value
  if (series.length === 0) return

  const labels = series.map(p => formatHourLabel(p.hour, use12Hour.value))
  const totals = series.map(p => p.total)
  const totalLabel = props.rValueMode ? 'Total R-Multiple' : 'Total P&L'

  chart = new Chart(canvasRef.value.getContext('2d'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          label: totalLabel,
          data: totals,
          backgroundColor: totals.map(v => (v >= 0 ? chartGain() : chartLoss())),
          borderWidth: 1,
          categoryPercentage: 0.9,
          barPercentage: 0.8
        }
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: {
          beginAtZero: true,
          title: {
            display: true,
            text: props.rValueMode ? 'Total R-Multiple' : `Total P&L (${currencySymbol.value})`
          },
          grid: {
            color: ctx => (ctx.tick.value === 0 ? '#9ca3af' : Chart.defaults.borderColor),
            lineWidth: ctx => (ctx.tick.value === 0 ? 2 : 1)
          }
        },
        y: { grid: { display: false }, ticks: { autoSkip: false } }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: items => labels[items[0].dataIndex],
            label: ctx => `${totalLabel}: ${formatValue(series[ctx.dataIndex].total)}`,
            afterBody: items => {
              const p = series[items[0].dataIndex]
              return [
                `Trades: ${p.trades}`,
                `Win rate: ${p.winRate.toFixed(0)}%`,
                `Avg ${props.rValueMode ? 'R' : 'P&L'}: ${formatValue(p.avg)}`
              ]
            }
          }
        }
      }
    }
  })
}

onMounted(render)
watch(() => [props.stats, props.rValueMode, use12Hour.value], render, { deep: true })
onBeforeUnmount(() => {
  if (chart) chart.destroy()
  chart = null
})
</script>
