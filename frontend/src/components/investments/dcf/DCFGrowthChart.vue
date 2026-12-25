<template>
  <section
    v-if="needed !== null"
    class="mb-6 rounded-lg border border-gray-200 p-4 dark:border-gray-700 sm:p-6"
    aria-labelledby="dcf-growth-chart-title"
  >
    <div class="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h3 id="dcf-growth-chart-title" class="heading-card">What today's price assumes</h3>
        <p class="mt-1 text-sm text-gray-500 dark:text-gray-400" data-testid="dcf-growth-summary">{{ summary }}</p>
      </div>
      <DCFScenarioSwitch v-model="scenario" :results="results" />
    </div>

    <div class="mb-6 grid grid-cols-1 gap-6 sm:grid-cols-3">
      <div>
        <p class="text-label leading-5">Growth the price needs</p>
        <p class="stat-value mt-1 text-gray-900 dark:text-white" data-testid="dcf-growth-needed">{{ percent(needed) }}</p>
        <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">a year for {{ yearsText }}</p>
      </div>
      <div>
        <p class="text-label leading-5">Your {{ scenarioLabel }} growth</p>
        <p class="stat-value mt-1 text-gray-900 dark:text-white" data-testid="dcf-growth-entered">{{ percent(projection.growth_rate) }}</p>
        <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">{{ gapText }}</p>
      </div>
      <div v-if="history.length">
        <p class="text-label leading-5">Actual revenue growth</p>
        <dl class="mt-2 space-y-1 text-sm">
          <div v-for="item in history" :key="item.label" class="flex justify-between gap-3">
            <dt class="text-gray-600 dark:text-gray-400">{{ item.label }}</dt>
            <dd class="font-medium text-gray-900 dark:text-white">{{ percent(item.growth) }}</dd>
          </div>
        </dl>
      </div>
    </div>

    <!-- Phones have no room for this label beside the chart. -->
    <p class="mb-2 flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400 sm:hidden">
      <span class="w-4 border-t-2 border-dashed border-gray-500 dark:border-gray-400" aria-hidden="true"></span>
      Today's price, {{ money(price) }}
    </p>

    <div class="relative h-72 sm:h-80">
      <canvas ref="chartCanvas" role="img" :aria-label="`Fair value by yearly revenue growth. ${summary}`"></canvas>
    </div>

    <p class="mt-3 text-xs text-gray-500 dark:text-gray-400">
      Only growth changes along the line. Your {{ scenarioLabel }} margins, exit multiple and required return stay the same.
      <template v-if="offChart.length">Not drawn because it is too far from the rest: {{ offChart.join(', ') }}.</template>
    </p>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Chart, chartAccent } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useDarkMode } from '@/composables/useDarkMode'
import {
  DCF_SCENARIOS,
  fairValueAtGrowth,
  impliedGrowth,
  moneyAxisTick,
  resolveScenario
} from '@/utils/dcfProjection'
import DCFScenarioSwitch from './DCFScenarioSwitch.vue'

const props = defineProps({
  results: {
    type: Object,
    required: true
  },
  metrics: {
    type: Object,
    default: null
  }
})

// Shared with the discounting chart, so both always show the same scenario.
const scenario = defineModel('scenario', { type: String, default: 'medium' })

const { formatCurrency } = useCurrencyFormatter()
const { isDark } = useDarkMode()

const chartCanvas = ref(null)
let chart = null

const activeKey = computed(() => resolveScenario(props.results, scenario.value))
const scenarioLabel = computed(() => DCF_SCENARIOS.find(item => item.key === activeKey.value)?.label)
const projection = computed(() => (activeKey.value ? props.results[`projection_${activeKey.value}`] : null))
const price = computed(() => props.results.inputs?.current_price)
const needed = computed(() => (projection.value ? impliedGrowth(projection.value, price.value) : null))

const history = computed(() => [
  { label: '1 year', growth: props.metrics?.revenue_growth_1yr },
  { label: '5 years', growth: props.metrics?.revenue_growth_5yr },
  { label: '10 years', growth: props.metrics?.revenue_growth_10yr }
].filter(item => Number.isFinite(item.growth)))

const yearsText = computed(() => {
  const count = projection.value.years.length
  return count === 1 ? '1 year' : `${count} years`
})

const summary = computed(() => {
  const change = needed.value < 0
    ? `revenue could shrink ${percent(-needed.value)} a year for ${yearsText.value} and still earn`
    : `revenue would need to grow ${percent(needed.value)} a year for ${yearsText.value} to earn`
  return `At ${money(price.value)}, ${change} your ${percent(projection.value.discount_rate)} required return.`
})

const gapText = computed(() => {
  const points = Math.round((projection.value.growth_rate - needed.value) * 1000) / 10
  if (points === 0) return 'the same as the price needs'
  const unit = Math.abs(points) === 1 ? 'point' : 'points'
  return `${Math.abs(points)} ${unit} ${points > 0 ? 'above' : 'below'} what the price needs`
})

// Fit the two rates that matter, and past growth when it is close enough not
// to squash them (a 200% year would flatten everything else).
const range = computed(() => {
  if (needed.value === null) return null
  const core = [needed.value, projection.value.growth_rate]
  const reach = [Math.min(...core) - 0.15, Math.max(...core) + 0.15]
  const past = history.value.map(item => item.growth)
  const all = [...core, ...past.filter(growth => growth >= reach[0] && growth <= reach[1])]
  const min = Math.max(-0.99, Math.floor((Math.min(...all) - 0.03) * 100) / 100)
  const max = Math.ceil((Math.max(...all) + 0.03) * 100) / 100
  return { min, max, drawn: history.value.filter(item => item.growth >= min && item.growth <= max) }
})

const offChart = computed(() => history.value
  .filter(item => !range.value.drawn.includes(item))
  .map(item => `${item.label} (${percent(item.growth)})`))

function money(value, options = {}) {
  return formatCurrency(value, { currency: props.results.currency || undefined, ...options })
}

function percent(value) {
  // `|| 0` keeps a tiny negative from showing as "-0%".
  return `${Number((value * 100).toFixed(1)) || 0}%`
}

const ink = () => (isDark.value ? '#F9FAFB' : '#111827')
const muted = () => (isDark.value ? '#9CA3AF' : '#6B7280')
const surface = () => (isDark.value ? '#1F2937' : '#FFFFFF')
const font = (size, weight = 400) => `${weight} ${size}px ${Chart.defaults.font.family}`

// Text with a background-coloured edge, so guide lines never run through it.
function haloText(ctx, text, x, y) {
  ctx.lineJoin = 'round'
  ctx.lineWidth = 5
  ctx.strokeStyle = surface()
  ctx.strokeText(text, x, y)
  ctx.fillText(text, x, y)
}

// On a phone the side label, axis title and past growth would cover the curve.
// All three are written out above the chart.
const isNarrow = instance => instance.width < 480

// Draws the price line, past growth and the two marked rates over the curve.
const annotations = {
  id: 'dcfGrowthAnnotations',
  afterDatasetsDraw(instance) {
    const { ctx, chartArea, scales } = instance
    const narrow = isNarrow(instance)
    const position = growth => ({
      x: scales.x.getPixelForValue(growth * 100),
      y: scales.y.getPixelForValue(fairValueAtGrowth(projection.value, growth))
    })
    ctx.save()
    ctx.textBaseline = 'middle'

    // Past growth: a hairline up to the curve, labelled along the bottom on
    // the first row with room.
    const rowEnds = []
    const pastLabels = []
    ctx.font = font(12)
    ctx.lineWidth = 1
    for (const item of narrow ? [] : [...range.value.drawn].sort((a, b) => a.growth - b.growth)) {
      const { x, y } = position(item.growth)
      const label = `Past ${item.label}`
      const width = ctx.measureText(label).width
      const start = x + 5 + width > chartArea.right ? x - 5 - width : x + 5
      let row = rowEnds.findIndex(end => start > end + 8)
      if (row === -1) row = rowEnds.length
      rowEnds[row] = Math.max(start + width, x)
      ctx.strokeStyle = muted()
      ctx.beginPath()
      ctx.moveTo(x, chartArea.bottom)
      ctx.lineTo(x, y)
      ctx.stroke()
      pastLabels.push([label, start, chartArea.bottom - 11 - row * 16])
    }
    ctx.fillStyle = muted()
    pastLabels.forEach(args => haloText(ctx, ...args))

    // Today's price, named in the right margin.
    const priceY = scales.y.getPixelForValue(price.value)
    ctx.strokeStyle = muted()
    ctx.lineWidth = 1.5
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    ctx.moveTo(chartArea.left, priceY)
    ctx.lineTo(chartArea.right, priceY)
    ctx.stroke()
    ctx.setLineDash([])
    if (!narrow) {
      ctx.fillStyle = ink()
      ctx.font = font(15, 600)
      ctx.fillText(money(price.value), chartArea.right + 10, priceY - 7)
      ctx.fillStyle = muted()
      ctx.font = font(12)
      ctx.fillText("today's price", chartArea.right + 10, priceY + 10)
    }

    // The curve always rises, so the space above-left of the higher point and
    // below-right of the lower one is free: the two labels cannot meet.
    const entered = projection.value.growth_rate
    const marks = [
      { growth: needed.value, label: `Price needs ${percent(needed.value)}`, color: ink() },
      { growth: entered, label: `Your ${scenarioLabel.value} ${percent(entered)}`, color: chartAccent(1) }
    ].sort((a, b) => a.growth - b.growth)
    ctx.font = font(13, 600)
    marks.forEach((mark, index) => {
      const { x, y } = position(mark.growth)
      ctx.beginPath()
      ctx.arc(x, y, 6, 0, Math.PI * 2)
      ctx.fillStyle = mark.color
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = surface()
      ctx.stroke()
      ctx.fillStyle = ink()
      const width = ctx.measureText(mark.label).width
      const start = index === 0 ? x + 10 : x - 10 - width
      const lastStart = chartArea.right - width
      haloText(ctx, mark.label, Math.max(chartArea.left + 4, Math.min(start, lastStart)), index === 0 ? y + 15 : y - 15)
    })
    ctx.restore()
  }
}

function createChart() {
  chart?.destroy()
  chart = null
  if (!chartCanvas.value || needed.value === null) return

  const { min, max } = range.value
  const steps = 60
  const points = Array.from({ length: steps + 1 }, (_, index) => {
    const growth = min + (max - min) * index / steps
    return { x: growth * 100, y: fairValueAtGrowth(projection.value, growth) }
  })
  const ctx = chartCanvas.value.getContext('2d')
  ctx.font = font(15, 600)
  const priceWidth = Math.max(92, Math.ceil(ctx.measureText(money(price.value)).width) + 16)

  chart = new Chart(ctx, {
    type: 'line',
    data: {
      datasets: [{
        label: 'Fair value',
        data: points,
        borderColor: ink(),
        pointBackgroundColor: ink(),
        borderWidth: 3,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0
      }]
    },
    plugins: [annotations],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      layout: { padding: ({ chart: instance }) => ({ left: 0, right: isNarrow(instance) ? 12 : priceWidth, top: 16, bottom: 0 }) },
      plugins: {
        legend: { display: false },
        tooltip: {
          displayColors: false,
          callbacks: {
            title: items => (items.length ? `${percent(items[0].parsed.x / 100)} growth a year` : ''),
            label: context => `Fair value: ${money(context.parsed.y)}`
          }
        }
      },
      scales: {
        x: {
          type: 'linear',
          min: min * 100,
          max: max * 100,
          grid: { display: false },
          title: { display: true, text: 'Revenue growth a year' },
          ticks: { maxTicksLimit: 8, includeBounds: false, callback: value => `${Number(value.toFixed(1))}%` }
        },
        y: {
          beginAtZero: true,
          title: { display: ({ chart: instance }) => !isNarrow(instance), text: 'Fair value per share' },
          ticks: { maxTicksLimit: 6, callback: moneyAxisTick(money) }
        }
      }
    }
  })
}

watch([projection, price, range, isDark, chartCanvas], createChart, { flush: 'post' })

onBeforeUnmount(() => {
  chart?.destroy()
  chart = null
})
</script>
