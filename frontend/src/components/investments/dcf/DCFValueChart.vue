<template>
  <section
    v-if="projection"
    class="mb-6 rounded-lg border border-gray-200 p-4 dark:border-gray-700 sm:p-6"
    aria-labelledby="dcf-value-chart-title"
  >
    <div class="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h3 id="dcf-value-chart-title" class="heading-card">What the future is worth today</h3>
        <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Money you receive later is worth less now. The discount rate sets how much less.
        </p>
      </div>
      <DCFScenarioSwitch v-model="scenario" :results="results" />
    </div>

    <div class="mb-6 grid grid-cols-1 gap-6 md:grid-cols-3">
      <!-- Discount rate -->
      <div>
        <div class="flex h-5 items-center justify-between gap-2">
          <label for="dcf-chart-rate" class="text-label">Discount rate</label>
          <button v-if="isAdjusted" type="button" class="btn-link shrink-0" @click="rateOverride = null">
            Reset to {{ formatRate(enteredRate) }}
          </button>
        </div>
        <p class="stat-value mt-1 text-gray-900 dark:text-white" data-testid="dcf-chart-rate">{{ formatRate(rate) }}</p>
        <input
          id="dcf-chart-rate"
          type="range"
          min="0"
          :max="maxRatePercent"
          step="0.1"
          :value="rate * 100"
          :aria-valuetext="formatRate(rate)"
          class="mt-2 w-full accent-primary-700 dark:accent-primary-500"
          @input="rateOverride = Number($event.target.value) / 100"
        />
        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Starts at your required annual return. Drag to try others. Your saved valuation does not change.
        </p>
      </div>

      <!-- Value today -->
      <div>
        <p class="text-label leading-5">Value today</p>
        <p class="stat-value mt-1 text-gray-900 dark:text-white" data-testid="dcf-chart-value">{{ money(discounted.total) }}</p>
        <p v-if="valueCaption" class="mt-2 text-sm text-gray-600 dark:text-gray-400" data-testid="dcf-chart-caption">
          {{ valueCaption }}
        </p>
      </div>

      <!-- Where the value comes from -->
      <div>
        <p class="text-label leading-5">Where it comes from</p>
        <div class="mt-3 flex h-2 gap-0.5" aria-hidden="true">
          <div class="rounded-full bg-primary-500" :style="{ width: `${cashFlowShare * 100}%` }"></div>
          <div class="flex-1 rounded-full bg-gray-400 dark:bg-gray-500"></div>
        </div>
        <dl class="mt-3 space-y-1 text-sm">
          <div class="flex items-center justify-between gap-3">
            <dt class="flex items-center gap-2 text-gray-600 dark:text-gray-400">
              <span class="h-2 w-2 shrink-0 rounded-full bg-primary-500" aria-hidden="true"></span>
              {{ yearCount === 1 ? 'Year 1' : `Years 1 to ${yearCount}` }}
            </dt>
            <dd class="font-medium text-gray-900 dark:text-white">{{ money(discounted.cash_flow_value) }}</dd>
          </div>
          <div class="flex items-center justify-between gap-3">
            <dt class="flex items-center gap-2 text-gray-600 dark:text-gray-400">
              <span class="h-2 w-2 shrink-0 rounded-full bg-gray-400 dark:bg-gray-500" aria-hidden="true"></span>
              Share price in year {{ yearCount }}
            </dt>
            <dd class="font-medium text-gray-900 dark:text-white">{{ money(discounted.terminal_value) }}</dd>
          </div>
        </dl>
      </div>
    </div>

    <ul class="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
      <li class="flex items-center gap-2">
        <span class="w-4 border-t-[3px] border-gray-900 dark:border-gray-100" aria-hidden="true"></span>
        {{ cashFlowName }} per share
      </li>
      <li class="flex items-center gap-2">
        <span class="h-3 w-4 rounded-sm bg-primary-500" aria-hidden="true"></span>
        Worth today at {{ formatRate(rate) }}
      </li>
      <li v-if="isAdjusted" class="flex items-center gap-2">
        <span class="w-4 border-t-2 border-dashed border-gray-500 dark:border-gray-400" aria-hidden="true"></span>
        Worth today at your {{ formatRate(enteredRate) }}
      </li>
    </ul>

    <div class="relative h-72 sm:h-80">
      <canvas ref="chartCanvas" role="img" :aria-label="chartDescription"></canvas>
    </div>

    <p class="mt-3 text-xs text-gray-500 dark:text-gray-400">
      The chart shows yearly amounts only. The rest of the value is the projected
      {{ money(projection.terminal_price) }} share price in year {{ yearCount }}, worth
      {{ money(discounted.terminal_value) }} today.
    </p>

    <details class="mt-3">
      <summary class="cursor-pointer text-sm font-medium text-primary-700 dark:text-primary-400">
        Show yearly numbers
      </summary>
      <div class="mt-3 overflow-x-auto">
        <table class="min-w-full text-sm">
          <thead class="table-head">
            <tr>
              <th scope="col" class="table-th px-3 py-2 text-left">Year</th>
              <th scope="col" class="table-th px-3 py-2 text-right">Per share</th>
              <th scope="col" class="table-th px-3 py-2 text-right">Worth today</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-200 tabular-nums text-gray-700 dark:divide-gray-700 dark:text-gray-300">
            <tr v-for="item in discounted.years" :key="item.year">
              <td class="px-3 py-2">Year {{ item.year }}</td>
              <td class="px-3 py-2 text-right">{{ money(item.cash_flow) }}</td>
              <td class="px-3 py-2 text-right">{{ money(item.present_value) }}</td>
            </tr>
            <tr>
              <td class="px-3 py-2">Share price in year {{ yearCount }}</td>
              <td class="px-3 py-2 text-right">{{ money(projection.terminal_price) }}</td>
              <td class="px-3 py-2 text-right">{{ money(discounted.terminal_value) }}</td>
            </tr>
            <tr class="font-semibold text-gray-900 dark:text-white">
              <td class="px-3 py-2" colspan="2">Value today</td>
              <td class="px-3 py-2 text-right">{{ money(discounted.total) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </section>

  <!-- Saved valuations keep the assumptions and results, not the yearly figures. -->
  <p
    v-else-if="results.projection_medium === undefined"
    class="mb-6 text-sm text-gray-500 dark:text-gray-400"
  >
    To see the charts for this saved valuation, select Calculate Fair Value. It uses the latest financials.
  </p>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Chart, chartAccent } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useDarkMode } from '@/composables/useDarkMode'
import { describeCashFlow, discountProjection, moneyAxisTick, resolveScenario } from '@/utils/dcfProjection'
import DCFScenarioSwitch from './DCFScenarioSwitch.vue'

const props = defineProps({
  results: {
    type: Object,
    required: true
  }
})

// Shared with the growth chart, so both always show the same scenario.
const scenario = defineModel('scenario', { type: String, default: 'medium' })

const { formatCurrency } = useCurrencyFormatter()
const { isDark } = useDarkMode()

const chartCanvas = ref(null)
const rateOverride = ref(null)
let chart = null

const activeKey = computed(() => resolveScenario(props.results, scenario.value))
const projection = computed(() => (activeKey.value ? props.results[`projection_${activeKey.value}`] : null))
const yearCount = computed(() => projection.value?.years.length ?? 0)
const enteredRate = computed(() => projection.value?.discount_rate ?? 0)
const rate = computed(() => rateOverride.value ?? enteredRate.value)
const isAdjusted = computed(() => Math.abs(rate.value - enteredRate.value) > 1e-9)
const maxRatePercent = computed(() => Math.max(25, Math.ceil(enteredRate.value * 100) + 10))

const discounted = computed(() => projection.value && discountProjection(projection.value, rate.value))
const entered = computed(() => projection.value && discountProjection(projection.value, enteredRate.value))
const cashFlowShare = computed(() => discounted.value.cash_flow_value / discounted.value.total)
const cashFlowName = computed(() => describeCashFlow(projection.value?.methods))

const valueCaption = computed(() => {
  if (isAdjusted.value) {
    return `${changeText(discounted.value.total, entered.value.total, 'Up', 'Down')} ${money(entered.value.total)} at your ${formatRate(enteredRate.value)}`
  }
  const price = props.results.inputs?.current_price
  if (!price) return ''
  return `${changeText(discounted.value.total, price, 'above', 'below')} the current price of ${money(price)}`
})

const chartDescription = computed(() => {
  const last = discounted.value.years[yearCount.value - 1]
  return `${cashFlowName.value} per share reaches ${money(last.cash_flow)} in year ${yearCount.value}, `
    + `worth ${money(last.present_value)} today at a ${formatRate(rate.value)} discount rate.`
})

function money(value, options = {}) {
  return formatCurrency(value, { currency: props.results.currency || undefined, ...options })
}

function formatRate(value) {
  return `${Number((value * 100).toFixed(2))}%`
}

function changeText(value, reference, higher, lower) {
  const percent = Math.abs(Math.round((value / reference - 1) * 100))
  if (percent === 0) return 'About the same as'
  const word = value >= reference ? higher : lower
  return word === 'Up' || word === 'Down' ? `${word} ${percent}% from` : `${percent}% ${word}`
}

function chartData() {
  const start = projection.value.base_cash_flow
  return {
    labels: ['Today', ...discounted.value.years.map(item => `Year ${item.year}`)],
    cash_flow: [start, ...discounted.value.years.map(item => item.cash_flow)],
    present_value: [start, ...discounted.value.years.map(item => item.present_value)],
    entered: isAdjusted.value ? [start, ...entered.value.years.map(item => item.present_value)] : []
  }
}

// Names each curve at its right-hand end. Labels are nudged apart when the
// curves nearly meet (very low discount rates).
const endLabels = {
  id: 'dcfEndLabels',
  afterDatasetsDraw(instance) {
    const last = yearCount.value
    const cashPoint = instance.getDatasetMeta(0).data[last]
    const valuePoint = instance.getDatasetMeta(1).data[last]
    if (!cashPoint || !valuePoint) return

    const { ctx, chartArea } = instance
    const lineHeight = 36
    const valueY = Math.min(Math.max(valuePoint.y, cashPoint.y + lineHeight), chartArea.bottom - 14)
    const cashY = Math.min(cashPoint.y, valueY - lineHeight)
    const item = discounted.value.years[last - 1]
    const family = Chart.defaults.font.family

    ctx.save()
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const [y, amount, caption] of [
      [cashY, item.cash_flow, `in year ${last}`],
      [valueY, item.present_value, 'worth today']
    ]) {
      ctx.fillStyle = isDark.value ? '#F9FAFB' : '#111827'
      ctx.font = `600 15px ${family}`
      ctx.fillText(money(amount), chartArea.right + 10, y - 7)
      ctx.fillStyle = isDark.value ? '#9CA3AF' : '#6B7280'
      ctx.font = `12px ${family}`
      ctx.fillText(caption, chartArea.right + 10, y + 10)
    }
    ctx.restore()
  }
}

// The undiscounted amount is always the wider label, so it sets the margin.
function endLabelWidth(ctx) {
  const last = projection.value.years[yearCount.value - 1]
  ctx.font = `600 15px ${Chart.defaults.font.family}`
  return Math.max(92, Math.ceil(ctx.measureText(money(last.cash_flow)).width) + 16)
}

function createChart() {
  chart?.destroy()
  chart = null
  if (!chartCanvas.value || !projection.value) return

  const data = chartData()
  const lineColor = isDark.value ? '#F3F4F6' : '#111827'
  const mutedColor = isDark.value ? '#9CA3AF' : '#6B7280'
  const tickEvery = yearCount.value <= 5 ? 1 : yearCount.value <= 10 ? 2 : 5
  const line = { pointRadius: 0, pointHoverRadius: 4, tension: 0 }

  const ctx = chartCanvas.value.getContext('2d')

  chart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: data.labels,
      datasets: [
        {
          ...line,
          label: `${cashFlowName.value} per share`,
          data: data.cash_flow,
          borderColor: lineColor,
          backgroundColor: isDark.value ? 'rgba(156, 163, 175, 0.14)' : 'rgba(107, 114, 128, 0.12)',
          pointBackgroundColor: lineColor,
          borderWidth: 3,
          fill: 1
        },
        {
          ...line,
          label: 'Worth today',
          data: data.present_value,
          borderColor: chartAccent(1),
          backgroundColor: chartAccent(0.75),
          pointBackgroundColor: chartAccent(1),
          borderWidth: 2,
          fill: 'origin'
        },
        {
          ...line,
          label: `Worth today at your ${formatRate(enteredRate.value)}`,
          data: data.entered,
          borderColor: mutedColor,
          pointBackgroundColor: mutedColor,
          borderWidth: 1.5,
          borderDash: [6, 4],
          fill: false,
          order: -1
        }
      ]
    },
    plugins: [endLabels],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      layout: { padding: { left: 0, right: endLabelWidth(ctx), top: 16, bottom: 0 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: { label: context => `${context.dataset.label}: ${money(context.raw)}` }
        }
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: {
            autoSkip: false,
            callback(value) {
              // Phones only have room for the ends and the middle.
              const last = yearCount.value
              const shown = this.chart.width < 480
                ? [0, last / 2, last].includes(value)
                : value % tickEvery === 0
              return shown ? this.getLabelForValue(value) : null
            }
          }
        },
        y: {
          beginAtZero: true,
          ticks: { maxTicksLimit: 6, callback: moneyAxisTick(money) }
        }
      }
    }
  })
}

// Dragging the rate only changes the two discounted curves.
function updateRate() {
  if (!chart) return
  const data = chartData()
  chart.data.datasets[1].data = data.present_value
  chart.data.datasets[2].data = data.entered
  chart.update('none')
}

// A new calculation or scenario starts again from the rate the user entered.
watch([() => props.results, activeKey], () => { rateOverride.value = null })
watch([projection, isDark, chartCanvas], createChart, { flush: 'post' })
watch(rate, updateRate, { flush: 'post' })

onBeforeUnmount(() => {
  chart?.destroy()
  chart = null
})
</script>
