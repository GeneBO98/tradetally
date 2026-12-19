<template>
  <canvas ref="canvas" />
</template>

<script setup>
// Command-center equity curve for the dashboard's equity-and-calendar section.
// Owns its full Chart.js lifecycle (create/update/destroy) so the parent view
// doesn't have to manage a canvas ref or a createCharts()/setTimeout flow.
// Data comes in via props; day clicks are emitted up for navigation.
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import { Chart } from '@/lib/chartSetup'
import { formatTradeDate } from '@/utils/date'
import { dailyAxisLabels, sortByTradeDate } from '@/utils/dashboardDates'

const props = defineProps({
  dailyPnL: {
    type: Array,
    default: () => []
  },
  currencySymbol: {
    type: String,
    default: '$'
  }
})

const emit = defineEmits(['select-date'])

const canvas = ref(null)
let chartInstance = null

function renderChart() {
  if (chartInstance) {
    chartInstance.destroy()
    chartInstance = null
  }
  if (!canvas.value) return

  const ctx = canvas.value.getContext('2d')
  const dailyData = sortByTradeDate(props.dailyPnL)
  if (dailyData.length === 0) return

  const pnlValues = dailyData.map(d => parseFloat(d.cumulative_pnl) || 0)
  const positiveColor = 'rgba(21, 128, 61, 1)'
  const negativeColor = 'rgba(220, 38, 38, 1)'
  const positiveFill = 'rgba(21, 128, 61, 0.12)'
  const negativeFill = 'rgba(220, 38, 38, 0.12)'

  try {
    chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        // Labels include the year when the range spans more than one.
        labels: dailyAxisLabels(dailyData.map(d => d.trade_date)),
        datasets: [{
          label: 'Cumulative P&L',
          data: pnlValues,
          fill: {
            target: 'origin',
            above: positiveFill,
            below: negativeFill
          },
          segment: {
            borderColor: c => (c.p1.parsed.y >= 0 ? positiveColor : negativeColor)
          },
          borderWidth: 2,
          tension: 0.15,
          pointRadius: 0,
          pointHoverRadius: 4,
          pointHoverBackgroundColor: '#F0812A',
          pointHoverBorderColor: '#F0812A'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: false },
        onClick: (_event, elements) => {
          if (elements.length > 0) {
            emit('select-date', dailyData[elements[0].index].trade_date)
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(17, 24, 39, 0.95)',
            titleColor: '#fff',
            bodyColor: '#e5e7eb',
            padding: 8,
            displayColors: false,
            callbacks: {
              title: items => (items.length ? formatTradeDate(dailyData[items[0].dataIndex]?.trade_date, 'MMM d, yyyy') : ''),
              label: ctx => `${props.currencySymbol}${Number(ctx.parsed.y).toLocaleString()}`
            }
          }
        },
        scales: {
          y: {
            beginAtZero: false,
            grid: { color: 'rgba(156, 163, 175, 0.08)' },
            ticks: {
                            callback: v => props.currencySymbol + Number(v).toLocaleString()
            }
          },
          x: {
            grid: { display: false },
            ticks: {
                            maxRotation: 0,
              autoSkipPadding: 24
            }
          }
        }
      }
    })
  } catch (error) {
    console.error('[DASHBOARD] equity curve chart create failed:', error)
  }
}

onMounted(renderChart)
watch(() => [props.dailyPnL, props.currencySymbol], renderChart)
onBeforeUnmount(() => {
  if (chartInstance) {
    chartInstance.destroy()
    chartInstance = null
  }
})
</script>
