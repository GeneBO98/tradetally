<template>
  <div class="card">
    <div class="card-body">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h3 class="heading-card">
          Health-Trading Correlations
        </h3>
        <div class="flex flex-wrap items-center gap-2">
          <BaseSelect
            v-model="selectedMetric"
            @change="updateChart"
            :options="[
              { value: 'heart_rate', label: 'Heart Rate' },
              { value: 'sleep_score', label: 'Sleep Quality' },
              { value: 'sleep_hours', label: 'Sleep Hours' },
              { value: 'stress_level', label: 'Stress Level' },
            ]"
          />
          <BaseSelect
            v-model="selectedPeriod"
            @change="loadCorrelationData"
            :options="[
              ...monthPresetOptions,
              { value: '7', label: 'Last 7 Days' },
              { value: '30', label: 'Last 30 Days' },
              { value: '90', label: 'Last 90 Days' },
              { value: 'all', label: 'All Time' },
            ]"
          />
          <label class="flex items-center text-sm text-gray-700 dark:text-gray-300">
            <input
              type="checkbox"
              v-model="removeOutliers"
              @change="updateChart"
              class="checkbox mr-2"
            />
            Remove Outliers
          </label>
        </div>
      </div>

      <p v-if="loading && !initialLoading" class="text-xs text-primary-700 mb-2" role="status">Updating...</p>
      <div v-if="initialLoading" class="flex justify-center py-12">
        <div class="spinner spinner-lg"></div>
      </div>

      <div v-else-if="correlationData.length === 0" class="text-center py-12">
        <ChartBarIcon class="mx-auto h-6 w-6 text-gray-400" />
        <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">
          No health data available for correlation analysis
        </p>
      </div>

      <div v-else>
        <!-- Scatter Plot Chart -->
        <div class="mb-6">
          <canvas ref="scatterChart" height="300"></canvas>
        </div>

        <!-- Correlation Statistics -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <div class="well p-4">
            <div class="text-xs text-gray-500 dark:text-gray-400">Correlation Coefficient</div>
            <div class="stat-value" :class="getCorrelationClass(statistics.correlation)">
              {{ formatDecimal(statistics.correlation, { digits: 3 }) }}
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-400 mt-1">
              {{ getCorrelationStrength(statistics.correlation) }}
            </div>
          </div>
          
          <div class="well p-4">
            <div class="text-xs text-gray-500 dark:text-gray-400">Average P&L Impact</div>
            <div class="stat-value text-mono-num" :class="pnlClass(statistics.avgImpact)">
              {{ formatSignedCurrency(statistics.avgImpact) }}
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-400 mt-1">
              Per {{ getMetricUnit(selectedMetric) }}
            </div>
          </div>

          <div class="well p-4">
            <div class="text-xs text-gray-500 dark:text-gray-400">Win Rate Impact</div>
            <div class="stat-value" :class="pnlClass(statistics.winRateImpact)">
              {{ formatDecimal(statistics.winRateImpact, { digits: 1, showSign: true }) }}%
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-400 mt-1">
              When {{ getMetricCondition(selectedMetric) }}
            </div>
          </div>
        </div>

        <!-- Insights -->
        <div v-if="insights.length > 0" class="space-y-3">
          <h4 class="heading-sub">Key Insights</h4>
          <div v-for="(insight, index) in insights" :key="index" 
               class="p-3 rounded-lg border"
               :class="getInsightClass(insight.type)">
            <div class="flex items-start">
              <component :is="insightIcon(insight.type)" class="h-5 w-5 mt-0.5 mr-2 shrink-0" />
              <div class="flex-1">
                <p class="text-sm">{{ insight.message }}</p>
                <p v-if="insight.recommendation" class="text-xs mt-1 opacity-75">
                  <LightBulbIcon class="inline-block w-4 h-4 mr-1" />
                  {{ insight.recommendation }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ChartBarIcon, LightBulbIcon, CheckCircleIcon, ExclamationTriangleIcon, InformationCircleIcon } from '@heroicons/vue/24/outline'
import { pnlClass } from '@/utils/metricTone'
import { resolveDatePreset, monthPresetOptions } from '@/utils/datePresets'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal, formatPercent } from '@/utils/formatters'
import { ref, onMounted, computed, watch, nextTick } from 'vue'
import { Chart } from '@/lib/chartSetup'
import api from '@/services/api'
import BaseSelect from '@/components/common/BaseSelect.vue'

const props = defineProps({
  userId: String
})

const { selectedAccount } = useGlobalAccountFilter()
const { formatSignedCurrency } = useCurrencyFormatter()
watch(selectedAccount, () => loadCorrelationData())

const loading = ref(false)
const initialLoading = ref(true)
const selectedMetric = ref('heart_rate')
const selectedPeriod = ref('30')
const removeOutliers = ref(false)
const correlationData = ref([])
const scatterChart = ref(null)
let chartInstance = null

const statistics = ref({
  correlation: 0,
  avgImpact: 0,
  winRateImpact: 0
})

const insights = ref([])

const insightIcon = (type) => ({ positive: CheckCircleIcon, warning: ExclamationTriangleIcon }[type] || InformationCircleIcon)

function getTradeHealthValue(trade, field) {
  const aliases = {
    heart_rate: ['heart_rate', 'heartRate'],
    sleep_score: ['sleep_score', 'sleepScore'],
    sleep_hours: ['sleep_hours', 'sleepHours'],
    stress_level: ['stress_level', 'stressLevel']
  }

  for (const key of aliases[field] || [field]) {
    if (trade[key] !== null && trade[key] !== undefined) {
      return trade[key]
    }
  }

  return null
}

async function loadCorrelationData() {
  loading.value = true
  try {
    // Get trades with health data for the selected period
    const preset = ['this_month', 'last_month', 'all'].includes(selectedPeriod.value)
      ? selectedPeriod.value : `${selectedPeriod.value}d`
    const range = resolveDatePreset(preset)
    const params = { limit: 1000 }
    if (range.start_date) params.startDate = range.start_date
    params.endDate = range.end_date || resolveDatePreset('today').end_date
    if (selectedAccount.value) params.accounts = selectedAccount.value

    const response = await api.get('/trades', {
      params: params
    })
    
    console.log('Total trades loaded:', response.data.trades.length)
    console.log('First trade sample:', response.data.trades[0])

    // Filter trades with health data
    const tradesWithHealth = response.data.trades.filter(trade => {
      return getTradeHealthValue(trade, selectedMetric.value) !== null
    })

    console.log('Trades with health data:', tradesWithHealth.length)
    if (tradesWithHealth.length > 0) {
      console.log('First trade with health:', tradesWithHealth[0])
    }

    correlationData.value = tradesWithHealth.map(trade => ({
      date: trade.trade_date,
      pnl: trade.pnl,
      winRate: trade.pnl > 0 ? 1 : 0,
      heart_rate: getTradeHealthValue(trade, 'heart_rate'),
      sleep_score: getTradeHealthValue(trade, 'sleep_score'),
      sleep_hours: getTradeHealthValue(trade, 'sleep_hours'),
      stress_level: getTradeHealthValue(trade, 'stress_level'),
      symbol: trade.symbol,
      side: trade.side
    }))

  } catch (error) {
    console.error('Error loading correlation data:', error)
  } finally {
    loading.value = false
    initialLoading.value = false

    // Calculate statistics and generate insights after data is loaded
    calculateStatistics()
    generateInsights()

    // Wait for DOM to render the canvas (after loading becomes false)
    await nextTick()
    updateChart()
  }
}

function calculateStatistics() {
  console.log('[Stats] calculateStatistics called', {
    correlationDataLength: correlationData.value.length,
    selectedMetric: selectedMetric.value
  })

  if (correlationData.value.length < 2) {
    statistics.value = { correlation: 0, avgImpact: 0, winRateImpact: 0 }
    return
  }

  const metric = selectedMetric.value

  // Filter out null/undefined values for the selected metric AND pnl
  const validData = correlationData.value.filter(d =>
    d[metric] !== null && d[metric] !== undefined && !isNaN(d[metric]) &&
    d.pnl !== null && d.pnl !== undefined && !isNaN(parseFloat(d.pnl))
  )

  console.log('[Stats] Valid data for metric', {
    metric,
    validDataLength: validData.length,
    sampleData: validData.slice(0, 3).map(d => ({
      metric: d[metric],
      pnl: d.pnl,
      pnlType: typeof d.pnl
    }))
  })

  if (validData.length < 2) {
    console.log('[Stats] Not enough valid data')
    statistics.value = { correlation: 0, avgImpact: 0, winRateImpact: 0 }
    return
  }

  const values = validData.map(d => parseFloat(d[metric]))
  const pnls = validData.map(d => {
    const parsed = parseFloat(d.pnl)
    if (isNaN(parsed)) {
      console.error('[Stats] NaN PnL detected:', d.pnl, 'Type:', typeof d.pnl, 'Full trade:', d)
    }
    return parsed
  })

  console.log('[Stats] Parsed values', {
    valuesLength: values.length,
    pnlsLength: pnls.length,
    sampleValues: values.slice(0, 5),
    samplePnls: pnls.slice(0, 5),
    nanCount: pnls.filter(p => isNaN(p)).length
  })

  // Calculate Pearson correlation coefficient
  const n = values.length
  const sumX = values.reduce((a, b) => a + b, 0)
  const sumY = pnls.reduce((a, b) => a + b, 0)
  const sumXY = values.reduce((total, x, i) => total + x * pnls[i], 0)
  const sumX2 = values.reduce((total, x) => total + x * x, 0)
  const sumY2 = pnls.reduce((total, y) => total + y * y, 0)

  console.log('[Stats] Correlation calculation inputs', {
    n, sumX, sumY, sumXY, sumX2, sumY2
  })

  const numerator = n * sumXY - sumX * sumY
  const denominator = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY))
  const correlation = numerator / denominator

  console.log('[Stats] Correlation result', {
    numerator,
    denominator,
    correlation,
    isNaN: isNaN(correlation)
  })

  statistics.value.correlation = isNaN(correlation) ? 0 : correlation
  
  // Calculate average impact
  const avgMetric = sumX / n
  const highMetric = validData.filter(d => parseFloat(d[metric]) > avgMetric)
  const lowMetric = validData.filter(d => parseFloat(d[metric]) <= avgMetric)

  console.log('[Stats] Metric groups', {
    avgMetric,
    highMetricLength: highMetric.length,
    lowMetricLength: lowMetric.length
  })

  const avgHighPnL = highMetric.length > 0 ?
    highMetric.reduce((sum, d) => sum + parseFloat(d.pnl), 0) / highMetric.length : 0
  const avgLowPnL = lowMetric.length > 0 ?
    lowMetric.reduce((sum, d) => sum + parseFloat(d.pnl), 0) / lowMetric.length : 0

  console.log('[Stats] Average P&L calculation', {
    avgHighPnL,
    avgLowPnL,
    impact: avgHighPnL - avgLowPnL
  })

  statistics.value.avgImpact = avgHighPnL - avgLowPnL

  // Calculate win rate impact
  const highWinRate = highMetric.length > 0 ?
    (highMetric.filter(d => parseFloat(d.pnl) > 0).length / highMetric.length) * 100 : 0
  const lowWinRate = lowMetric.length > 0 ?
    (lowMetric.filter(d => parseFloat(d.pnl) > 0).length / lowMetric.length) * 100 : 0
  
  statistics.value.winRateImpact = highWinRate - lowWinRate
}

function generateInsights() {
  insights.value = []
  const metric = selectedMetric.value
  const correlation = statistics.value.correlation
  
  // Strong correlation insights
  if (Math.abs(correlation) > 0.5) {
    const direction = correlation > 0 ? 'positive' : 'negative'
    const metricLabel = getMetricLabel(metric)
    
    insights.value.push({
      type: correlation > 0 ? 'positive' : 'warning',
      message: `Strong ${direction} correlation detected between ${metricLabel} and trading performance`,
      recommendation: correlation > 0 ? 
        `Maintain healthy ${metricLabel} levels for better trading outcomes` :
        `Monitor ${metricLabel} levels as they may negatively impact your trading`
    })
  }
  
  // Specific metric insights
  if (metric === 'sleep_hours') {
    const avgSleep = correlationData.value.reduce((sum, d) => sum + d.sleep_hours, 0) / correlationData.value.length
    if (avgSleep < 6) {
      insights.value.push({
        type: 'warning',
        message: 'Your average sleep duration is below recommended levels',
        recommendation: 'Aim for 7-9 hours of sleep for optimal trading performance'
      })
    }
  }
  
  if (metric === 'heart_rate') {
    const highHR = correlationData.value.filter(d => d.heart_rate > 85)
    if (highHR.length > correlationData.value.length * 0.3) {
      insights.value.push({
        type: 'warning',
        message: 'Elevated heart rate detected in over 30% of trades',
        recommendation: 'Consider stress management techniques before trading'
      })
    }
  }
  
  // Win rate impact insight
  if (Math.abs(statistics.value.winRateImpact) > 10) {
    insights.value.push({
      type: statistics.value.winRateImpact > 0 ? 'positive' : 'warning',
      message: `${getMetricCondition(metric)} shows ${formatPercent(statistics.value.winRateImpact, { abs: true })} ${statistics.value.winRateImpact > 0 ? 'higher' : 'lower'} win rate`,
      recommendation: statistics.value.winRateImpact > 0 ? 
        `Continue maintaining good ${getMetricLabel(metric)} habits` :
        `Improve ${getMetricLabel(metric)} to potentially increase win rate`
    })
  }
}

function removeOutliersFromData(data) {
  if (data.length < 4) return data // Need at least 4 points for IQR

  // Calculate IQR for P&L values
  const pnlValues = data.map(d => d.y).sort((a, b) => a - b)
  const q1Index = Math.floor(pnlValues.length * 0.25)
  const q3Index = Math.floor(pnlValues.length * 0.75)
  const q1 = pnlValues[q1Index]
  const q3 = pnlValues[q3Index]
  const iqr = q3 - q1

  // Define outlier bounds (1.5 * IQR is standard)
  const lowerBound = q1 - 1.5 * iqr
  const upperBound = q3 + 1.5 * iqr

  console.log('[Chart] Outlier detection', {
    q1, q3, iqr, lowerBound, upperBound,
    beforeCount: data.length
  })

  // Filter out outliers
  const filtered = data.filter(d => d.y >= lowerBound && d.y <= upperBound)

  console.log('[Chart] After outlier removal:', {
    afterCount: filtered.length,
    removed: data.length - filtered.length
  })

  return filtered
}

function updateChart() {
  console.log('[Chart] updateChart called', {
    hasCanvasRef: !!scatterChart.value,
    correlationDataLength: correlationData.value.length,
    selectedMetric: selectedMetric.value,
    removeOutliers: removeOutliers.value
  })

  if (!scatterChart.value) {
    console.error('[Chart] Canvas ref not available!')
    return
  }

  const ctx = scatterChart.value.getContext('2d')

  if (chartInstance) {
    chartInstance.destroy()
  }

  const metric = selectedMetric.value

  // Filter out any null/undefined values for the selected metric
  const validData = correlationData.value.filter(d =>
    d[metric] !== null && d[metric] !== undefined && !isNaN(d[metric])
  )

  console.log(`[Chart] Metric: ${metric}, Valid data points: ${validData.length}/${correlationData.value.length}`)

  let data = validData.map(d => ({
    x: parseFloat(d[metric]),
    y: parseFloat(d.pnl)
  }))

  // Remove outliers if checkbox is enabled
  if (removeOutliers.value) {
    data = removeOutliersFromData(data)
  }
  
  chartInstance = new Chart(ctx, {
    type: 'scatter',
    data: {
      datasets: [{
        label: 'Trades',
        data: data,
        backgroundColor: data.map(d => d.y >= 0 ? 'rgba(34, 197, 94, 0.5)' : 'rgba(239, 68, 68, 0.5)'),
        borderColor: data.map(d => d.y >= 0 ? 'rgb(34, 197, 94)' : 'rgb(239, 68, 68)'),
        borderWidth: 1,
        pointRadius: 5,
        pointHoverRadius: 7
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              return [
                `${getMetricLabel(metric)}: ${formatDecimal(context.parsed.x, { digits: 1 })} ${getMetricUnit(metric)}`,
                `P&L: ${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(context.parsed.y)}`
              ]
            }
          }
        }
      },
      scales: {
        x: {
          title: {
            display: true,
            text: `${getMetricLabel(metric)} (${getMetricUnit(metric)})`
          }
        },
        y: {
          title: {
            display: true,
            text: 'P&L ($)'
          }
        }
      }
    }
  })
}

// Helper functions
function getMetricLabel(metric) {
  const labels = {
    heart_rate: 'Heart Rate',
    sleep_score: 'Sleep Quality',
    sleep_hours: 'Sleep Duration',
    stress_level: 'Stress Level'
  }
  return labels[metric] || metric
}

function getMetricUnit(metric) {
  const units = {
    heart_rate: 'BPM',
    sleep_score: 'Score',
    sleep_hours: 'Hours',
    stress_level: '%'
  }
  return units[metric] || ''
}

function getMetricCondition(metric) {
  const conditions = {
    heart_rate: 'Higher heart rate',
    sleep_score: 'Better sleep quality',
    sleep_hours: 'More sleep',
    stress_level: 'Higher stress'
  }
  return conditions[metric] || 'Higher values'
}

function getCorrelationClass(correlation) {
  const abs = Math.abs(correlation)
  if (abs > 0.7) return correlation > 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'
  if (abs > 0.4) return correlation > 0 ? 'text-green-700 dark:text-green-400' : 'text-yellow-500'
  return 'text-gray-600'
}

function getCorrelationStrength(correlation) {
  const abs = Math.abs(correlation)
  if (abs > 0.7) return 'Strong correlation'
  if (abs > 0.4) return 'Moderate correlation'
  if (abs > 0.2) return 'Weak correlation'
  return 'No correlation'
}

function getInsightClass(type) {
  const classes = {
    positive: 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-800 dark:text-green-300',
    warning: 'bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800 text-yellow-800 dark:text-yellow-300',
    info: 'bg-primary-50 dark:bg-primary-900/20 border-primary-200 dark:border-primary-800 text-primary-800 dark:text-primary-300'
  }
  return classes[type] || classes.info
}

// Lifecycle
onMounted(async () => {
  // Wait for canvas to be rendered
  await nextTick()
  loadCorrelationData()
})

watch(selectedMetric, () => {
  calculateStatistics()
  generateInsights()
  updateChart()
})
</script>
