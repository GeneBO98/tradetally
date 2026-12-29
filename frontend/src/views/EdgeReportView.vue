<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="page-header">
      <div>
        <h1 class="heading-page">Edge Report</h1>
        <p class="page-subtitle">
          A weekly read on what's working and what's costing you.
        </p>
      </div>
      <button class="btn-primary" :disabled="generating" @click="generateNow">
        {{ generating ? 'Generating...' : 'Generate latest report' }}
      </button>
    </div>

    <!-- Loading (initial only) -->
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Empty state -->
    <div v-else-if="reports.length === 0" class="text-center py-16">
      <DocumentChartBarIcon class="mx-auto h-6 w-6 text-gray-400" />
      <h3 class="heading-sub mt-2">No edge reports yet</h3>
      <p class="mt-1 mx-auto max-w-md text-sm text-gray-500 dark:text-gray-400">
        Reports are generated every Monday for the prior week when enabled in
        Settings, or you can generate one now for the most recent completed week.
      </p>
      <div class="mt-6 flex items-center justify-center gap-3">
        <button class="btn-primary" :disabled="generating" @click="generateNow">
          {{ generating ? 'Generating...' : 'Generate now' }}
        </button>
        <router-link to="/settings" class="btn-secondary">
          Enable weekly emails
        </router-link>
      </div>
      <p v-if="generateMessage" class="mt-4 text-sm text-gray-500 dark:text-gray-400">{{ generateMessage }}</p>
    </div>

    <div v-else class="space-y-6">
      <!-- Report picker -->
      <div v-if="reports.length > 1" class="flex flex-wrap gap-2">
        <button
          v-for="r in reports"
          :key="r.id"
          type="button"
          class="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
          :class="selectedId === r.id ? 'border-primary-600 bg-primary-700 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
          @click="selectedId = r.id"
        >
          {{ formatTradeDate(r.period_start, 'MMM dd') }} – {{ formatTradeDate(r.period_end, 'MMM dd') }}
        </button>
      </div>

      <template v-if="selected">
        <!-- Week summary -->
        <div class="card">
          <div class="card-body">
            <div class="flex items-baseline justify-between gap-4">
              <h2 class="heading-card">
                Week of {{ formatTradeDate(selected.period_start, 'MMM dd') }} – {{ formatTradeDate(selected.period_end, 'MMM dd, yyyy') }}
              </h2>
              <span class="text-xs text-gray-500 dark:text-gray-400">Generated {{ formatTradeDate(selected.created_at, 'MMM dd, yyyy') }}</span>
            </div>

            <div class="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div>
                <div class="text-label">Net P&L</div>
                <div class="stat-value stat-value-sm mt-1" :class="pnlClass(week.total_pnl)">
                  {{ formatSignedMoney(week.total_pnl) }}
                </div>
                <div v-if="deltas" class="text-xs text-gray-500 dark:text-gray-400">
                  {{ formatSignedMoney(deltas.total_pnl) }} vs prior week
                </div>
              </div>
              <div>
                <div class="text-label">Win Rate</div>
                <div class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white">
                  {{ formatPercent(week.win_rate) }}
                </div>
                <div v-if="deltas" class="text-xs text-gray-500 dark:text-gray-400">
                  {{ formatSignedPercent(deltas.win_rate) }} vs prior week
                </div>
              </div>
              <div>
                <div class="text-label">Trades</div>
                <div class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white">
                  {{ week.total_trades }}
                </div>
                <div class="text-xs text-gray-500 dark:text-gray-400">
                  {{ week.winning_trades }}W · {{ week.losing_trades }}L
                </div>
              </div>
              <div>
                <div class="text-label">Profit Factor</div>
                <div class="stat-value stat-value-sm mt-1 text-gray-900 dark:text-white" :title="profitFactorTitle(week.profit_factor)">
                  {{ formatProfitFactor(week.profit_factor) }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Edge and Leak -->
        <div class="grid gap-6 lg:grid-cols-2">
          <div class="card">
            <div class="card-body">
              <h3 class="heading-sub uppercase tracking-wider text-green-700 dark:text-green-400">Best this week</h3>
              <template v-if="report.edge">
                <p class="stat-value stat-value-sm mt-2 text-gray-900 dark:text-white">
                  {{ edgeLabel(report.edge) }}
                </p>
                <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
                  {{ report.edge.trades }} {{ report.edge.trades === 1 ? 'trade' : 'trades' }} · {{ formatPercent(report.edge.win_rate) }} win rate ·
                  <span :class="pnlClass(report.edge.total_pnl)">{{ formatSignedMoney(report.edge.total_pnl) }}</span>
                </p>
                <p v-if="report.edge.trades < 5" class="mt-1 text-sm text-gray-500 dark:text-gray-400" data-edge-small-sample>
                  {{ report.edge.trades === 1 ? 'One trade is' : `${report.edge.trades} trades is` }} too few to call this an edge yet.
                </p>
              </template>
              <p v-else class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                Nothing with at least 2 trades finished ahead this week.
              </p>
            </div>
          </div>

          <div class="card">
            <div class="card-body">
              <h3 class="heading-sub uppercase tracking-wider text-red-600 dark:text-red-400">Biggest drag this week</h3>
              <template v-if="report.leak">
                <p class="stat-value stat-value-sm mt-2 text-gray-900 dark:text-white">
                  {{ leakLabel(report.leak) }}
                </p>
                <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
                  {{ report.leak.description || `${report.leak.trades} ${report.leak.trades === 1 ? 'trade' : 'trades'}` }}
                  <span v-if="report.leak.total_pnl != null" :class="pnlClass(report.leak.total_pnl)">
                    · {{ formatSignedMoney(report.leak.total_pnl) }}
                  </span>
                </p>
              </template>
              <p v-else class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                No significant leak detected this week.
              </p>
            </div>
          </div>
        </div>

        <!-- Action item -->
        <div v-if="report.action_item" class="card border-primary-200 bg-primary-50/60 dark:border-primary-900/50 dark:bg-primary-900/10">
          <div class="card-body">
            <h3 class="heading-sub uppercase tracking-wider text-primary-700 dark:text-primary-300">This week's action item</h3>
            <p class="mt-2 text-sm text-gray-900 dark:text-gray-100">{{ report.action_item }}</p>
          </div>
        </div>

        <!-- Narrative -->
        <div v-if="selected.narrative" class="card">
          <div class="card-body">
            <h3 class="text-label">Coach's notes</h3>
            <p class="mt-2 whitespace-pre-line text-sm leading-relaxed text-gray-700 dark:text-gray-300">{{ selected.narrative }}</p>
          </div>
        </div>

        <!-- Playbook adherence -->
        <div v-if="report.playbook" class="card">
          <div class="card-body">
            <h3 class="text-label">Playbook adherence</h3>
            <div class="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div>
                <div class="text-xs text-gray-500 dark:text-gray-400">Reviewed trades</div>
                <div class="stat-value stat-value-sm mt-0.5 text-gray-900 dark:text-white">{{ report.playbook.reviewed_trade_count }}</div>
              </div>
              <div>
                <div class="text-xs text-gray-500 dark:text-gray-400">Followed plan</div>
                <div class="stat-value stat-value-sm mt-0.5 text-green-700 dark:text-green-400">{{ report.playbook.followed_trade_count }}</div>
              </div>
              <div>
                <div class="text-xs text-gray-500 dark:text-gray-400">Broke plan</div>
                <div class="stat-value stat-value-sm mt-0.5 text-red-600 dark:text-red-400">{{ report.playbook.broken_trade_count }}</div>
              </div>
              <div>
                <div class="text-xs text-gray-500 dark:text-gray-400">Avg adherence</div>
                <div class="stat-value stat-value-sm mt-0.5 text-gray-900 dark:text-white">{{ report.playbook.adherence_average }}</div>
              </div>
            </div>
          </div>
        </div>
      </template>

      <p v-if="generateMessage" class="text-sm text-gray-500 dark:text-gray-400">{{ generateMessage }}</p>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { DocumentChartBarIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import { useBackgroundTask } from '@/composables/useBackgroundTask'
import { formatTradeDate } from '@/utils/date'
import { formatDecimal, formatPercent as formatPercentBase, formatProfitFactor, profitFactorTitle } from '@/utils/formatters'
import { useNotification } from '@/composables/useNotification'

const { showError, showSuccess } = useNotification()

const reports = ref([])
const selectedId = ref(null)
const loading = ref(true)
const initialLoading = ref(true)
const generateMessage = ref('')

const selected = computed(() => reports.value.find(r => r.id === selectedId.value) || reports.value[0] || null)
const report = computed(() => selected.value?.report || {})
const week = computed(() => report.value.week || {})
const deltas = computed(() => report.value.deltas || null)

function pnlClass(value) {
  const parsed = parseFloat(value)
  if (!Number.isFinite(parsed) || parsed === 0) return 'text-gray-900 dark:text-white'
  return parsed > 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'
}

function formatSignedMoney(value) {
  const parsed = parseFloat(value)
  if (!Number.isFinite(parsed)) return '-'
  const abs = Math.abs(parsed).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${parsed < 0 ? '-' : '+'}$${abs}`
}

function formatPercent(value) {
  return formatPercentBase(value, { digits: 1 })
}

function formatSignedPercent(value) {
  const parsed = parseFloat(value)
  if (!Number.isFinite(parsed)) return '-'
  return `${formatDecimal(parsed, { digits: 1, showSign: true })}pp`
}

const TYPE_LABELS = {
  strategy: 'strategy',
  symbol: '',
  time_of_day: '',
  oversized_losses: 'Oversized losing trades',
  loss_streak: 'Consecutive losses'
}

function edgeLabel(edge) {
  if (edge.type === 'time_of_day') return `Trading around ${edge.name}`
  const suffix = TYPE_LABELS[edge.type]
  return suffix ? `${edge.name} ${suffix}` : edge.name
}

function leakLabel(leak) {
  if (leak.type === 'oversized_losses' || leak.type === 'loss_streak') {
    return TYPE_LABELS[leak.type]
  }
  const suffix = TYPE_LABELS[leak.type]
  return suffix ? `${leak.name} ${suffix}` : leak.name
}

async function fetchReports() {
  loading.value = true
  try {
    const response = await api.get('/edge-reports')
    reports.value = response.data.reports || []
    if (!selectedId.value && reports.value.length > 0) {
      selectedId.value = reports.value[0].id
    }
  } catch (error) {
    console.error('[EDGE-REPORT] Failed to load reports:', error)
    showError('Error', error.response?.data?.error || 'Failed to load edge reports')
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

const { running: generating, start: startReport, resume: resumeReport } = useBackgroundTask('edge_report', {
  async onDone({ report, message }) {
    if (!report) {
      generateMessage.value = message || 'No completed trades in the report period.'
      return
    }
    showSuccess('Edge report ready', 'Generated for the most recent completed week.')
    await fetchReports()
    selectedId.value = report.id || selectedId.value
  },
  onFailed(error) {
    console.error('[EDGE-REPORT] Generate failed:', error)
    showError('Error', error.response?.data?.error || 'Failed to generate the report')
  }
})

function generateNow() {
  generateMessage.value = ''
  return startReport('/edge-reports/generate')
}

onMounted(async () => {
  await fetchReports()
  resumeReport()
})
</script>
