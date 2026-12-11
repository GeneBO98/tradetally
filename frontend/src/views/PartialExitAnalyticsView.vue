<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="mb-8">
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="heading-page">Partial Exit Analytics</h1>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Analyze how each partial exit level performs across your trades.
          </p>
        </div>
      </div>
    </div>

    <StickyFilterBar
      v-model:overlay-open="filterOverlayOpen"
      :filters="filters"
      :anchor="filterCardRef"
      :extra-chips="partialChips"
      overlay
    />

    <!-- Filters -->
    <div ref="filterCardRef" class="card mb-6">
      <div class="card-body">
        <!-- Moves into the sticky bar's overlay while it is open
             (same instance, so filter state is shared) -->
        <Teleport defer :to="`#${FILTER_OVERLAY_TARGET}`" :disabled="!filterOverlayOpen">
          <TradeFilters @filter="handleFilter" />
        </Teleport>

        <!-- Partial-specific filters -->
        <div class="mt-4 border-t border-gray-200 dark:border-gray-700 pt-4">
          <div class="flex flex-wrap items-center gap-4">
            <div class="flex items-center gap-2">
              <label class="text-sm font-medium text-gray-700 dark:text-gray-300">Min Partials:</label>
              <div class="w-20">
                <BaseSelect v-model="minPartials" :options="partialsOptions" placeholder="Any" @change="loadData" />
              </div>
            </div>
            <div class="flex items-center gap-2">
              <label class="text-sm font-medium text-gray-700 dark:text-gray-300">Max Partials:</label>
              <div class="w-20">
                <BaseSelect v-model="maxPartials" :options="partialsOptions" placeholder="Any" @change="loadData" />
              </div>
            </div>
            <div class="flex items-center gap-2">
              <label class="text-sm font-medium text-gray-700 dark:text-gray-300">Min Eligible Trades:</label>
              <div class="w-20">
                <BaseSelect v-model="minEligibleTrades" :options="eligibleTradesOptions" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Full page spinner only on initial load -->
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <div v-else-if="error" class="card card-body text-center">
      <p class="text-danger mb-4">{{ error }}</p>
      <button @click="loadData" class="btn-primary">Retry</button>
    </div>

    <!-- Content -->
    <div v-else class="relative">
      <!-- Subtle refresh indicator -->
      <div v-if="loading" class="absolute top-0 right-0 z-10">
        <div class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700">
          <div class="spinner spinner-xs"></div>
          <span class="text-xs text-gray-600 dark:text-gray-400">Updating...</span>
        </div>
      </div>

      <!-- Summary stats -->
      <div class="grid grid-cols-2 md:grid-cols-3 gap-4 mb-6">
        <div class="card p-4 text-center">
          <div class="stat-value text-gray-900 dark:text-white">{{ analytics.total_trades }}</div>
          <div class="text-sm text-gray-600 dark:text-gray-400">Trades Analyzed</div>
        </div>
        <div class="card p-4 text-center">
          <div class="stat-value text-gray-900 dark:text-white">{{ analytics.max_partials }}</div>
          <div class="text-sm text-gray-600 dark:text-gray-400">Max Partial Levels</div>
        </div>
        <div class="card p-4 text-center">
          <div class="stat-value text-gray-900 dark:text-white">{{ filteredPartials.length }}</div>
          <div class="text-sm text-gray-600 dark:text-gray-400">Partial Indices</div>
        </div>
      </div>

      <!-- No data state -->
      <div v-if="filteredPartials.length === 0" class="card card-body text-center">
        <p class="text-gray-500 dark:text-gray-400">
          {{ analytics.partials?.length > 0 && minEligibleTrades > 0
            ? `No partial levels have ${minEligibleTrades}+ eligible trades. Try lowering the threshold.`
            : 'No partial exit data found. This analysis requires trades with at least 2 exit executions.' }}
        </p>
      </div>

      <!-- Analytics Table -->
      <div v-else class="card overflow-hidden">
        <div class="overflow-x-auto">
          <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead class="table-head">
              <tr>
                <th class="text-left table-th px-4 py-2">
                  Partial
                </th>
                <th class="text-center table-th px-4 py-2">
                  Eligible
                </th>
                <th class="text-center table-th px-4 py-2">
                  Abs. Hit %
                </th>
                <th class="text-center table-th px-4 py-2">
                  Cond. Hit %
                </th>
                <th class="text-center table-th px-4 py-2">
                  Profitable
                </th>
                <th class="text-center table-th px-4 py-2">
                  BE/Scratch
                </th>
                <th class="text-center table-th px-4 py-2">
                  Loss
                </th>
                <th class="text-right table-th px-4 py-2">
                  Avg Exit (pts)
                </th>
                <th class="text-right table-th px-4 py-2">
                  Avg Exit Profit (pts)
                </th>
                <th class="text-right table-th px-4 py-2">
                  Avg R
                </th>
                <th class="text-right table-th px-4 py-2">
                  Avg SL (pts)
                </th>
              </tr>
            </thead>
            <tbody class="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
              <tr
                v-for="partial in filteredPartials"
                :key="partial.index"
                class="hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <!-- Partial Label -->
                <td class="whitespace-nowrap px-4 py-3">
                  <div class="flex items-center gap-2">
                    <span class="badge bg-primary-100 text-primary-800 dark:bg-primary-900 dark:text-primary-200">
                      {{ partial.label }}
                    </span>
                    <span
                      v-if="partial.is_last"
                      class="badge-neutral"
                    >
                      last
                    </span>
                  </div>
                </td>

                <!-- Eligible Trades -->
                <td class="whitespace-nowrap text-center text-sm text-gray-900 dark:text-white px-4 py-3">
                  {{ partial.eligible_trades }}
                </td>

                <!-- Absolute Hit Rate -->
                <td class="whitespace-nowrap text-center text-sm font-medium px-4 py-3" :class="hitRateColor(partial.absolute_hit_rate)">
                  {{ partial.absolute_hit_rate }}%
                </td>

                <!-- Conditional Hit Rate -->
                <td class="whitespace-nowrap text-center text-sm px-4 py-3" :class="partial.conditional_hit_rate !== null ? hitRateColor(partial.conditional_hit_rate) : 'text-gray-400 dark:text-gray-500'">
                  {{ partial.conditional_hit_rate !== null ? partial.conditional_hit_rate + '%' : '--' }}
                </td>

                <!-- Profitable Count -->
                <td class="whitespace-nowrap text-center text-sm text-green-700 dark:text-green-400 px-4 py-3">
                  {{ partial.profitable_count }}
                </td>

                <!-- BE/Scratch Count -->
                <td class="whitespace-nowrap text-center text-sm text-gray-600 dark:text-gray-400 px-4 py-3">
                  {{ partial.be_scratch_count }}
                </td>

                <!-- Loss Count -->
                <td class="whitespace-nowrap text-center text-sm text-red-600 dark:text-red-400 px-4 py-3">
                  {{ partial.loss_count }}
                </td>

                <!-- Avg Exit Pts (all) -->
                <td class="whitespace-nowrap text-right text-sm font-medium px-4 py-3" :class="ptsColor(partial.avg_exit_pts)">
                  {{ formatPts(partial.avg_exit_pts) }}
                </td>

                <!-- Avg Exit Pts (profitable) -->
                <td class="whitespace-nowrap text-right text-sm px-4 py-3" :class="partial.avg_exit_pts_profitable !== null ? 'text-green-700 dark:text-green-400' : 'text-gray-400 dark:text-gray-500'">
                  {{ partial.avg_exit_pts_profitable !== null ? formatPts(partial.avg_exit_pts_profitable) : '--' }}
                </td>

                <!-- Avg R -->
                <td class="whitespace-nowrap text-right text-sm font-medium px-4 py-3" :class="partial.avg_r_at_exit !== null ? ptsColor(partial.avg_r_at_exit) : 'text-gray-400 dark:text-gray-500'">
                  {{ partial.avg_r_at_exit !== null ? formatR(partial.avg_r_at_exit) : '--' }}
                </td>

                <!-- Avg SL -->
                <td class="whitespace-nowrap text-right text-sm text-gray-900 dark:text-white px-4 py-3">
                  {{ partial.avg_sl_pts !== null ? formatPts(partial.avg_sl_pts) : '--' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Info note -->
      <div class="mt-4 text-xs text-gray-500 dark:text-gray-400 space-y-1">
        <p>Abs. Hit % = trades where this partial was profitable / total trades analyzed.</p>
        <p>Cond. Hit % = trades where this partial was profitable given the previous partial was also profitable.</p>
        <p>Only trades with 2+ exit executions are included. Trades without stop_loss show "--" for R and Avg SL columns.</p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import { ref, computed, onMounted, watch } from 'vue'
import api from '@/services/api'
import TradeFilters from '@/components/trades/TradeFilters.vue'
import StickyFilterBar, { FILTER_OVERLAY_TARGET } from '@/components/common/StickyFilterBar.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { formatDecimal } from '@/utils/formatters'
import { formatR as formatRBase } from '@/utils/rFormat'

const { selectedAccount } = useGlobalAccountFilter()

const partialsOptions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const eligibleTradesOptions = [
  { value: 0, label: 'Any' },
  { value: 2, label: '2' },
  { value: 3, label: '3' },
  { value: 5, label: '5' },
  { value: 10, label: '10' },
  { value: 15, label: '15' },
  { value: 20, label: '20' },
  { value: 25, label: '25' },
  { value: 50, label: '50' }
]

const loading = ref(false)
const initialLoading = ref(true)
const error = ref(null)
const analytics = ref({ partials: [], total_trades: 0, max_partials: 0 })
const filters = ref({})
const minPartials = ref('')
const maxPartials = ref('')
const minEligibleTrades = ref(0)

const filteredPartials = computed(() => {
  if (!analytics.value.partials) return []
  if (minEligibleTrades.value <= 0) return analytics.value.partials
  return analytics.value.partials.filter(p => p.eligible_trades >= minEligibleTrades.value)
})

const filterOverlayOpen = ref(false)
const filterCardRef = ref(null)

// The page's own partial-count controls, shown alongside the trade filters
const partialChips = computed(() => {
  const min = minPartials.value
  const max = maxPartials.value
  const chips = []
  if (min !== '' && min != null && max !== '' && max != null) chips.push(`Partials: ${min} to ${max}`)
  else if (min !== '' && min != null) chips.push(`Partials: ${min}+`)
  else if (max !== '' && max != null) chips.push(`Partials: up to ${max}`)
  if (Number(minEligibleTrades.value) > 0) chips.push(`Min ${minEligibleTrades.value} trades per level`)
  return chips
})

const handleFilter = (newFilters) => {
  filterOverlayOpen.value = false
  filters.value = newFilters
  loadData()
}

const loadData = async () => {
  loading.value = true
  error.value = null
  try {
    const params = resolveMonthlyFilterParams(filters.value)
    if (selectedAccount.value) {
      params.accounts = selectedAccount.value
    }
    if (minPartials.value) {
      params.minPartials = minPartials.value
    }
    if (maxPartials.value) {
      params.maxPartials = maxPartials.value
    }

    const response = await api.get('/trades/analytics/partial-exits', { params })
    analytics.value = response.data
  } catch (err) {
    console.error('[PARTIAL-EXIT] Error loading data:', err)
    error.value = err.response?.data?.error || 'Failed to load partial exit analytics'
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

const hitRateColor = (rate) => {
  if (rate >= 50) return 'text-green-700 dark:text-green-400'
  if (rate >= 25) return 'text-yellow-600 dark:text-yellow-400'
  return 'text-red-600 dark:text-red-400'
}

const ptsColor = (pts) => {
  if (pts > 0) return 'text-green-700 dark:text-green-400'
  if (pts < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-600 dark:text-gray-400'
}

const formatPts = (value) => {
  return formatDecimal(value, { showSign: true, nullValue: '--' })
}

const formatR = (value) => {
  if (value === null || value === undefined) return '--'
  return formatRBase(value)
}

watch(selectedAccount, () => {
  console.log('[PARTIAL-EXIT] Global account filter changed')
  loadData()
})

onMounted(() => {
  loadData()
})
</script>
