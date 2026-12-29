<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="page-header">
      <div>
        <h1 class="heading-page">Health Analytics</h1>
        <p class="page-subtitle">
          Analyze how your health metrics correlate with trading performance
        </p>
        <router-link
          v-if="wearablesAvailable"
          :to="{ name: 'integrations' }"
          class="mt-1 inline-block text-sm text-primary-700 hover:underline dark:text-primary-400"
        >
          Connect a wearable
        </router-link>
      </div>
      <button
        @click="correlateHealthWithTrades"
        :disabled="loadingCorrelation"
        class="btn btn-primary"
      >
        <span v-if="loadingCorrelation">Correlating...</span>
        <span v-else>Sync Health to Trades</span>
      </button>
    </div>

    <!-- Health Overview Cards -->
    <div class="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
      <div class="card">
        <div class="card-body">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-500 dark:text-gray-400">Avg Heart Rate</p>
              <p class="stat-value text-gray-900 dark:text-white">
                {{ healthSummary.avgHeartRate ? Math.round(healthSummary.avgHeartRate) : '--' }}
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400">BPM</p>
            </div>
            <HeartIcon class="w-6 h-6 text-red-600 dark:text-red-400" />
          </div>
          <div class="mt-3">
            <div class="flex items-center text-xs">
              <span v-if="healthSummary.heartRateTrend > 0" class="text-red-600 dark:text-red-400">
                ↑ {{ formatPercent(healthSummary.heartRateTrend, { abs: true }) }}
              </span>
              <span v-else-if="healthSummary.heartRateTrend < 0" class="text-green-700 dark:text-green-400">
                ↓ {{ formatPercent(healthSummary.heartRateTrend, { abs: true }) }}
              </span>
              <span v-else class="text-gray-500">No change</span>
              <span class="ml-1 text-gray-500">vs last period</span>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-500 dark:text-gray-400">Avg Sleep Score</p>
              <p class="stat-value text-gray-900 dark:text-white">
                {{ healthSummary.avgSleepScore ? Math.round(healthSummary.avgSleepScore) : '--' }}
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400">/ 100</p>
            </div>
            <MoonIcon class="w-6 h-6 text-primary-700 dark:text-primary-400" />
          </div>
          <div class="mt-3">
            <div class="flex items-center text-xs">
              <span v-if="healthSummary.sleepScoreTrend > 0" class="text-green-700 dark:text-green-400">
                ↑ {{ formatPercent(healthSummary.sleepScoreTrend, { abs: true }) }}
              </span>
              <span v-else-if="healthSummary.sleepScoreTrend < 0" class="text-red-600 dark:text-red-400">
                ↓ {{ formatPercent(healthSummary.sleepScoreTrend, { abs: true }) }}
              </span>
              <span v-else class="text-gray-500">No change</span>
              <span class="ml-1 text-gray-500">vs last period</span>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-500 dark:text-gray-400">Avg Sleep Hours</p>
              <p class="stat-value text-gray-900 dark:text-white">
                {{ healthSummary.avgSleepHours ? formatDecimal(healthSummary.avgSleepHours, { digits: 1 }) : '--' }}
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400">hours</p>
            </div>
            <ClockIcon class="w-6 h-6 text-primary-700 dark:text-primary-400" />
          </div>
          <div class="mt-3">
            <div class="flex items-center text-xs">
              <span v-if="healthSummary.sleepHoursTrend > 0" class="text-green-700 dark:text-green-400">
                ↑ {{ formatPercent(healthSummary.sleepHoursTrend, { abs: true }) }}
              </span>
              <span v-else-if="healthSummary.sleepHoursTrend < 0" class="text-red-600 dark:text-red-400">
                ↓ {{ formatPercent(healthSummary.sleepHoursTrend, { abs: true }) }}
              </span>
              <span v-else class="text-gray-500">No change</span>
              <span class="ml-1 text-gray-500">vs last period</span>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-500 dark:text-gray-400">Avg Stress Level</p>
              <p class="stat-value text-gray-900 dark:text-white">
                {{ healthSummary.avgStressLevel ? formatPercent(healthSummary.avgStressLevel, { multiplier: 100 }) : '--%' }}
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400">calculated</p>
            </div>
            <FaceSmileIcon class="w-6 h-6 text-yellow-500" />
          </div>
          <div class="mt-3">
            <div class="flex items-center text-xs">
              <span v-if="healthSummary.stressLevelTrend > 0" class="text-red-600 dark:text-red-400">
                ↑ {{ formatPercent(healthSummary.stressLevelTrend, { abs: true }) }}
              </span>
              <span v-else-if="healthSummary.stressLevelTrend < 0" class="text-green-700 dark:text-green-400">
                ↓ {{ formatPercent(healthSummary.stressLevelTrend, { abs: true }) }}
              </span>
              <span v-else class="text-gray-500">No change</span>
              <span class="ml-1 text-gray-500">vs last period</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Correlation Chart Component -->
    <HealthCorrelationChart :user-id="authStore.user?.id" />

    <!-- Performance by Health Condition -->
    <div class="card mt-6">
      <div class="card-header">
        <h3 class="heading-card">
          Performance by Health Condition
        </h3>
        </div>
        <div class="card-body-table">
        <div class="h-scroll-fade -mx-card">
          <table class="card-table min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead class="table-head">
              <tr>
                <th class="text-left table-th px-4 py-2">
                  Condition
                </th>
                <th class="text-left table-th px-4 py-2">
                  Trades
                </th>
                <th class="text-left table-th px-4 py-2">
                  Win Rate
                </th>
                <th class="text-left table-th px-4 py-2">
                  Avg P&L
                </th>
                <th class="text-left table-th px-4 py-2">
                  Total P&L
                </th>
              </tr>
            </thead>
            <tbody class="dark:bg-gray-900 divide-y divide-gray-200 dark:divide-gray-700">
              <tr v-for="condition in healthConditions" :key="condition.name">
                <td class="whitespace-nowrap px-4 py-3">
                  <div class="flex items-center">
                    <component :is="condition.icon" class="h-5 w-5 mr-3 shrink-0" :class="condition.iconColor" />
                    <div>
                      <div class="text-sm font-medium text-gray-900 dark:text-white">
                        {{ condition.name }}
                      </div>
                      <div class="text-xs text-gray-500 dark:text-gray-400">
                        {{ condition.description }}
                      </div>
                    </div>
                  </div>
                </td>
                <td class="whitespace-nowrap text-sm text-gray-900 dark:text-white px-4 py-3">
                  {{ condition.tradeCount }}
                </td>
                <td class="whitespace-nowrap px-4 py-3">
                  <div class="flex items-center">
                    <span class="text-sm font-medium" 
                          :class="condition.winRate >= 50 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'">
                      {{ formatPercent(condition.winRate) }}
                    </span>
                    <div class="ml-2 w-16 bg-gray-200 dark:bg-gray-700 rounded-full h-2">
                      <div class="h-2 rounded-full" 
                           :class="condition.winRate >= 50 ? 'bg-green-500' : 'bg-red-500'"
                           :style="`width: ${condition.winRate}%`"></div>
                    </div>
                  </div>
                </td>
                <td class="whitespace-nowrap text-sm text-mono-num px-4 py-3"
                    :class="pnlClass(condition.avgPnL)">
                  {{ formatSignedCurrency(condition.avgPnL) }}
                </td>
                <td class="whitespace-nowrap text-sm text-mono-num font-semibold px-4 py-3"
                    :class="pnlClass(condition.totalPnL)">
                  {{ formatSignedCurrency(condition.totalPnL) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Health Insights -->
    <div class="card mt-6">
      <div class="card-body">
        <div class="flex items-center justify-between mb-4">
          <h3 class="heading-card">
            Personalized Health Insights
          </h3>
          <button @click="refreshInsights" 
                  :disabled="loadingInsights"
                  class="btn-secondary">
            <span v-if="loadingInsights" class="spinner spinner-xs spinner-current mr-2"></span>
            Refresh Insights
          </button>
        </div>

        <div v-if="healthInsights.length === 0" class="text-center py-8">
          <LightBulbIcon class="mx-auto h-6 w-6 text-gray-400" />
          <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">
            Collecting health data to generate insights...
          </p>
        </div>

        <div v-else class="space-y-3">
          <div v-for="insight in healthInsights" :key="insight.id"
               class="p-4 rounded-lg border"
               :class="getInsightTypeClass(insight.insightType)">
            <div class="flex items-start">
              <div class="flex-shrink-0">
                <InformationCircleIcon class="h-5 w-5 mt-0.5" />
              </div>
              <div class="ml-3 flex-1">
                <h4 class="heading-sub">{{ insight.title }}</h4>
                <p class="mt-1 text-sm">{{ insight.description }}</p>
                <div class="mt-2 flex items-center justify-between">
                  <span v-if="evidenceLabel(insight.confidence)" class="text-xs opacity-75" data-health-evidence>
                    {{ evidenceLabel(insight.confidence) }}
                  </span>
                  <span v-if="insight.isActionable" class="badge-primary">
                    Actionable
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import {
  ClockIcon,
  FaceSmileIcon,
  HeartIcon,
  InformationCircleIcon,
  LightBulbIcon,
  MoonIcon,
  FaceFrownIcon
} from '@heroicons/vue/24/outline'
import { pnlClass } from '@/utils/metricTone'
import { ref, onMounted, computed, watch, shallowRef } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useNotification } from '@/composables/useNotification'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal, formatPercent } from '@/utils/formatters'
import api from '@/services/api'
import { useBackgroundTask } from '@/composables/useBackgroundTask'
import HealthCorrelationChart from '@/components/health/HealthCorrelationChart.vue'

const authStore = useAuthStore()
const { selectedAccount } = useGlobalAccountFilter()
const { formatSignedCurrency } = useCurrencyFormatter()
const { showSuccessModal, showCriticalError } = useNotification()

const healthSummary = ref({
  avgHeartRate: null,
  avgSleepScore: null,
  avgSleepHours: null,
  avgStressLevel: null,
  heartRateTrend: 0,
  sleepScoreTrend: 0,
  sleepHoursTrend: 0,
  stressLevelTrend: 0
})

const healthConditions = shallowRef([])
const healthInsights = ref([])
const loadingCorrelation = ref(false)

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

function getSleepQualityValue(metadata = {}) {
  const value = metadata.sleep_quality ?? metadata.sleepQuality ?? metadata.quality
  if (value === null || value === undefined) return null

  const parsed = parseFloat(value)
  if (Number.isNaN(parsed)) return null

  return parsed > 1 ? parsed / 100 : parsed
}

async function loadHealthSummary() {
  try {
    // Get health data from health_data table
    // Get 90 days of data to include older sleep data
    const healthEndDate = new Date()
    const healthStartDate = new Date()
    healthStartDate.setDate(healthStartDate.getDate() - 90)

    // Get sleep data first (should be much less data)
    const sleepDataResponse = await api.get('/health/data', {
      params: {
        startDate: healthStartDate.toISOString().split('T')[0],
        endDate: healthEndDate.toISOString().split('T')[0],
        dataType: 'sleep',
        limit: 100
      }
    })

    // Then get heart rate data
    const heartRateDataResponse = await api.get('/health/data', {
      params: {
        startDate: healthStartDate.toISOString().split('T')[0],
        endDate: healthEndDate.toISOString().split('T')[0],
        dataType: 'heart_rate',
        limit: 900
      }
    })

    // Combine both datasets
    const healthData = [
      ...(sleepDataResponse.data.data || []),
      ...(heartRateDataResponse.data.data || [])
    ]

    console.log('Sleep data received:', sleepDataResponse.data.data?.length || 0)
    console.log('Heart rate data received:', heartRateDataResponse.data.data?.length || 0)
    console.log('Health data received:', healthData.length, 'items')
    console.log('Data types:', [...new Set(healthData.map(d => d.data_type))])

    // Calculate averages from health_data
    if (healthData.length > 0) {
      const heartRateData = healthData.filter(d => d.data_type === 'heart_rate')
      const sleepData = healthData.filter(d => d.data_type === 'sleep')

      console.log('Filtered data - Heart rate:', heartRateData.length, 'Sleep:', sleepData.length)

      if (heartRateData.length > 0) {
        healthSummary.value.avgHeartRate = heartRateData.reduce((sum, d) => sum + parseFloat(d.value), 0) / heartRateData.length
      }

      if (sleepData.length > 0) {
        const sleepHours = sleepData.map(d => parseFloat(d.value))
        const sleepQuality = sleepData
          .map(d => getSleepQualityValue(d.metadata))
          .filter(value => value !== null)

        healthSummary.value.avgSleepHours = sleepHours.length > 0 ?
          sleepHours.reduce((a, b) => a + b, 0) / sleepHours.length : null
        healthSummary.value.avgSleepScore = sleepQuality.length > 0 ?
          (sleepQuality.reduce((a, b) => a + b, 0) / sleepQuality.length) * 100 : null

        console.log('Sleep data processed:', {
          count: sleepData.length,
          avgHours: healthSummary.value.avgSleepHours,
          avgScore: healthSummary.value.avgSleepScore
        })
      }
    }

    // Get trades for correlation
    const endDate = new Date()
    const startDate = new Date()
    startDate.setDate(startDate.getDate() - 30)

    const tradeParams = {
      startDate: startDate.toISOString().split('T')[0],
      endDate: endDate.toISOString().split('T')[0],
      limit: 1000
    }
    if (selectedAccount.value) {
      tradeParams.accounts = selectedAccount.value
    }

    const response = await api.get('/trades', {
      params: tradeParams
    })

    const trades = response.data.trades

    console.log('Trades loaded:', trades.length)

    // Check if any trades have health data
    const tradesWithHealth = trades.filter(t =>
      getTradeHealthValue(t, 'sleep_hours') !== null ||
      getTradeHealthValue(t, 'heart_rate') !== null ||
      getTradeHealthValue(t, 'stress_level') !== null
    )
    console.log('Trades with health data:', tradesWithHealth.length)

    if (tradesWithHealth.length === 0) {
      console.log('No trades have health data. Click "Sync Health to Trades" to correlate.')
    } else {
      console.log('Sample trade with health:', tradesWithHealth[0])
    }

    // Calculate average stress level from trades
    const tradesWithStress = trades.filter(t => {
      const stressLevel = getTradeHealthValue(t, 'stress_level')
      return stressLevel !== null && stressLevel !== undefined
    })

    if (tradesWithStress.length > 0) {
      const stressLevels = tradesWithStress.map(t => parseFloat(getTradeHealthValue(t, 'stress_level')))
      healthSummary.value.avgStressLevel = stressLevels.reduce((a, b) => a + b, 0) / stressLevels.length
      console.log('Avg stress level calculated:', healthSummary.value.avgStressLevel, 'from', tradesWithStress.length, 'trades')
    }

    // Calculate health condition performance
    calculateHealthConditions(trades)

  } catch (error) {
    console.error('Error loading health summary:', error)
  }
}

function calculateHealthConditions(trades) {
  const conditions = [
    {
      name: 'Well Rested',
      icon: MoonIcon,
      iconColor: 'text-primary-500',
      description: 'Sleep > 7 hours',
      filter: t => {
        const sleepHours = getTradeHealthValue(t, 'sleep_hours')
        return sleepHours && parseFloat(sleepHours) >= 7
      }
    },
    {
      name: 'Sleep Deprived',
      icon: ClockIcon,
      iconColor: 'text-yellow-500',
      description: 'Sleep < 6 hours',
      filter: t => {
        const sleepHours = getTradeHealthValue(t, 'sleep_hours')
        return sleepHours && parseFloat(sleepHours) < 6
      }
    },
    {
      name: 'Low Stress',
      icon: FaceSmileIcon,
      iconColor: 'text-green-700 dark:text-green-400',
      description: 'Stress < 30%',
      filter: t => {
        const stressLevel = getTradeHealthValue(t, 'stress_level')
        return stressLevel !== null && stressLevel !== undefined && parseFloat(stressLevel) < 0.3
      }
    },
    {
      name: 'High Stress',
      icon: FaceFrownIcon,
      iconColor: 'text-red-600 dark:text-red-400',
      description: 'Stress > 60%',
      filter: t => {
        const stressLevel = getTradeHealthValue(t, 'stress_level')
        return stressLevel !== null && stressLevel !== undefined && parseFloat(stressLevel) > 0.6
      }
    },
    {
      name: 'Normal Heart Rate',
      icon: HeartIcon,
      iconColor: 'text-green-700 dark:text-green-400',
      description: '60-80 BPM',
      filter: t => {
        const heartRate = getTradeHealthValue(t, 'heart_rate')
        return heartRate && parseFloat(heartRate) >= 60 && parseFloat(heartRate) <= 80
      }
    },
    {
      name: 'Elevated Heart Rate',
      icon: HeartIcon,
      iconColor: 'text-red-600 dark:text-red-400',
      description: '> 80 BPM',
      filter: t => {
        const heartRate = getTradeHealthValue(t, 'heart_rate')
        return heartRate && parseFloat(heartRate) > 80
      }
    }
  ]
  
  healthConditions.value = conditions.map(condition => {
    const matchingTrades = trades.filter(condition.filter)
    const wins = matchingTrades.filter(t => parseFloat(t.pnl) > 0).length
    const totalPnL = matchingTrades.reduce((sum, t) => sum + parseFloat(t.pnl || 0), 0)
    
    return {
      ...condition,
      tradeCount: matchingTrades.length,
      winRate: matchingTrades.length > 0 ? (wins / matchingTrades.length) * 100 : 0,
      avgPnL: matchingTrades.length > 0 ? totalPnL / matchingTrades.length : 0,
      totalPnL: totalPnL
    }
  }).filter(c => c.tradeCount > 0)
}

async function loadHealthInsights() {
  try {
    const response = await api.get('/health/insights')
    healthInsights.value = response.data.insights
  } catch (error) {
    console.error('Error loading health insights:', error)
  }
}

async function correlateHealthWithTrades() {
  loadingCorrelation.value = true
  try {
    const response = await api.post('/health/correlate-trades')
    console.log('Health correlation result:', response.data)

    const { updatedCount, heartRateSamples, tradesProcessed } = response.data

    showSuccessModal(
      'Health Data Synced',
      `Successfully updated ${updatedCount} trade${updatedCount !== 1 ? 's' : ''} with health data.\n\nProcessed ${tradesProcessed} trade${tradesProcessed !== 1 ? 's' : ''} with ${heartRateSamples} heart rate sample${heartRateSamples !== 1 ? 's' : ''}.`
    )

    // Reload the page to show updated data
    await loadHealthSummary()
  } catch (error) {
    console.error('Error correlating health with trades:', error)
    showCriticalError(
      'Sync Failed',
      'Failed to correlate health data with trades. Please try again.'
    )
  } finally {
    loadingCorrelation.value = false
  }
}

const { running: loadingInsights, start: startInsights, resume: resumeInsights } = useBackgroundTask('health_insights', {
  onDone: loadHealthInsights,
  onFailed(error) {
    console.error('Error refreshing insights:', error)
    showCriticalError('Refresh Failed', 'Failed to refresh your health insights. Please try again.')
  }
})

function refreshInsights() {
  return startInsights('/health/analyze', {
    startDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    endDate: new Date().toISOString().split('T')[0]
  })
}

// Confidence is set from how the comparison was graded on the server:
// 0.8 strong, 0.5 limited, 0 for the not-enough-data note.
function evidenceLabel(confidence) {
  const value = Number(confidence)
  if (!(value > 0)) return ''
  return value >= 0.75 ? 'Clear in your data so far' : 'Limited evidence, could be chance'
}

function getInsightTypeClass(type) {
  const classes = {
    'sleep_quality': 'bg-primary-50 dark:bg-primary-900/20 border-primary-200 dark:border-primary-800 text-primary-800 dark:text-primary-300',
    'heart_rate': 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-300',
    'stress': 'bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800 text-yellow-800 dark:text-yellow-300',
    'composure': 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-800 dark:text-green-300',
    'overall': 'bg-primary-50 dark:bg-primary-900/20 border-primary-200 dark:border-primary-800 text-primary-800 dark:text-primary-300'
  }
  return classes[type] || classes.overall
}

// Watch for global account filter changes
watch(selectedAccount, () => {
  console.log('[HEALTH-ANALYTICS] Global account filter changed to:', selectedAccount.value || 'All Accounts')
  loadHealthSummary()
})

// Oura/WHOOP sync is only offered when the server has provider credentials.
const wearablesAvailable = ref(false)
async function loadWearablesAvailability() {
  try {
    const response = await api.get('/wearables/status')
    wearablesAvailable.value = response.data?.enabled === true
  } catch {
    wearablesAvailable.value = false
  }
}

onMounted(() => {
  loadHealthSummary()
  loadHealthInsights()
  resumeInsights()
  loadWearablesAvailability()
})
</script>
