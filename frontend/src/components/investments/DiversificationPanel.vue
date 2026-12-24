<template>
  <div>
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <div v-else-if="failed && !data" class="card text-center py-12 px-6">
      <h2 class="heading-sub">Diversification could not be loaded</h2>
      <button type="button" class="btn-secondary mt-4" @click="load">Try again</button>
    </div>

    <div v-else-if="data.status === 'empty'" class="card text-center py-12 px-6">
      <h2 class="heading-sub">No holdings yet</h2>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
        Add a position or connect an investment account to see how your money is spread across sectors.
      </p>
      <button type="button" class="btn-primary mt-4" @click="$emit('add-holding')">Add Position</button>
    </div>

    <template v-else>
      <div class="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-6 mb-6">
        <!-- Verdict and suggestions -->
        <section class="card overflow-hidden" data-testid="diversification-summary">
          <div class="px-6 py-5">
            <div class="flex flex-wrap items-center gap-3">
              <h2 class="heading-card">Sector Diversification</h2>
              <span v-if="concentration" :class="LEVELS[concentration.level].badge">{{ LEVELS[concentration.level].label }}</span>
              <span v-if="loading || updating" class="text-xs text-gray-500 dark:text-gray-400" role="status">Updating...</span>
            </div>
            <p class="mt-2 text-gray-700 dark:text-gray-300">{{ headline }}</p>
          </div>

          <div v-if="data.suggestions.length" class="border-t border-gray-200 dark:border-gray-700">
            <h3 class="px-6 pt-4 text-label">Sectors to look at next</h3>
            <ul class="divide-y divide-gray-200 dark:divide-gray-700">
              <li v-for="item in data.suggestions" :key="item.sector" class="px-6 py-4" data-testid="diversification-suggestion">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-medium text-gray-900 dark:text-white">{{ item.sector }}</span>
                  <span :class="VALUATIONS[item.valuation].badge">{{ VALUATIONS[item.valuation].label }}</span>
                </div>
                <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">{{ suggestionReason(item) }}</p>
              </li>
            </ul>
          </div>
        </section>

        <!-- Whole-market context -->
        <section class="card card-body" data-testid="market-valuation">
          <h2 class="heading-card">Market Valuation</h2>
          <template v-if="data.shiller_pe">
            <p class="text-label mt-4">Shiller P/E</p>
            <p class="stat-value text-gray-900 dark:text-white mt-1">{{ data.shiller_pe.ratio.toFixed(1) }}</p>
            <p class="text-sm text-gray-600 dark:text-gray-400 mt-1">{{ shillerNote }}</p>
          </template>
          <p v-else class="text-sm text-gray-600 dark:text-gray-400 mt-4">The Shiller P/E is unavailable right now.</p>
          <dl class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700 space-y-2 text-sm">
            <div class="flex justify-between">
              <dt class="text-gray-600 dark:text-gray-400">S&amp;P 500 forward P/E</dt>
              <dd class="text-mono-num text-gray-900 dark:text-white">{{ formatRatio(data.market.forward_pe) }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-gray-600 dark:text-gray-400">S&amp;P 500 trailing P/E</dt>
              <dd class="text-mono-num text-gray-900 dark:text-white">{{ formatRatio(data.market.trailing_pe) }}</dd>
            </div>
          </dl>
        </section>
      </div>

      <!-- Sector table -->
      <section class="card overflow-hidden mb-6">
        <div class="px-6 py-4 border-b border-gray-200 dark:border-gray-700">
          <h2 class="heading-card">Your Sectors and Their P/E Ratios</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Based on {{ formatWeight(data.coverage_percent) }} of your stock holdings by value.<span class="hidden sm:inline"> The vertical mark on each bar is the S&amp;P 500 weight.</span>
          </p>
        </div>
        <div class="overflow-x-auto">
          <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead class="table-head">
              <tr>
                <th scope="col" class="text-left table-th px-4 py-2">Sector</th>
                <th scope="col" class="text-left table-th px-4 py-2">Your weight</th>
                <th scope="col" class="text-right table-th px-4 py-2">S&amp;P 500</th>
                <th scope="col" class="text-right table-th px-4 py-2">Forward P/E</th>
                <th scope="col" class="text-right table-th px-4 py-2">Trailing P/E</th>
                <th scope="col" class="text-right table-th px-4 py-2">Price vs market</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
              <tr v-for="item in data.sectors" :key="item.sector" data-testid="sector-row">
                <td class="px-4 py-3 align-top">
                  <p class="text-sm font-medium text-gray-900 dark:text-white whitespace-nowrap">{{ item.sector }}</p>
                  <p v-if="item.holdings.length" class="text-xs text-gray-500 dark:text-gray-400 mt-0.5" :title="holdingsTitle(item)">
                    {{ holdingsLabel(item) }}
                  </p>
                </td>
                <td class="px-4 py-3 align-top">
                  <div class="flex items-center gap-3">
                    <span class="w-14 text-right text-sm text-mono-num text-gray-900 dark:text-white">{{ formatWeight(item.weight_percent) }}</span>
                    <div class="relative hidden sm:block h-2 w-40 2xl:w-64 rounded bg-gray-100 dark:bg-gray-700" aria-hidden="true">
                      <div class="h-2 rounded bg-primary-600" :style="{ width: barWidth(item.weight_percent) }"></div>
                      <div
                        v-if="item.benchmark_percent !== null"
                        class="absolute -top-1 h-4 w-0.5 bg-gray-700 dark:bg-gray-200"
                        :style="{ left: barWidth(item.benchmark_percent) }"
                      ></div>
                    </div>
                  </div>
                </td>
                <td class="px-4 py-3 align-top text-right text-sm text-mono-num text-gray-600 dark:text-gray-300">{{ formatWeight(item.benchmark_percent) }}</td>
                <td class="px-4 py-3 align-top text-right text-sm text-mono-num text-gray-900 dark:text-white">{{ formatRatio(item.forward_pe) }}</td>
                <td class="px-4 py-3 align-top text-right text-sm text-mono-num text-gray-600 dark:text-gray-300">{{ formatRatio(item.trailing_pe) }}</td>
                <td class="px-4 py-3 align-top text-right">
                  <span :class="VALUATIONS[item.valuation].badge">{{ VALUATIONS[item.valuation].label }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Holdings left out -->
      <section v-if="data.excluded.length" class="card overflow-hidden mb-6" data-testid="excluded-holdings">
        <div class="px-6 py-4 border-b border-gray-200 dark:border-gray-700">
          <h2 class="heading-card">Not Counted</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">These holdings are left out of the sector weights above.</p>
        </div>
        <ul class="divide-y divide-gray-200 dark:divide-gray-700">
          <li v-for="item in data.excluded" :key="`${item.symbol}-${item.reason}`" class="px-6 py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0">
              <p class="text-sm font-medium text-gray-900 dark:text-white">
                {{ item.symbol }}
                <span class="font-normal text-gray-500 dark:text-gray-400">{{ formatWeight(item.portfolio_percent) }} of portfolio</span>
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{{ REASONS[item.reason] }}</p>
            </div>
            <BaseSelect
              v-if="item.reason === 'no_sector' && item.holding_id"
              class="w-56"
              size="sm"
              :model-value="''"
              :options="sectorOptions"
              :disabled="savingHolding === item.holding_id"
              :aria-label="`Sector for ${item.symbol}`"
              placeholder="Set sector"
              :clearable="false"
              :searchable="false"
              @change="sector => setSector(item, sector)"
            />
          </li>
        </ul>
      </section>

      <!-- Sectors chosen by hand stay editable, so a wrong pick can be undone -->
      <section v-if="data.overrides.length" class="card overflow-hidden mb-6" data-testid="sector-overrides">
        <div class="px-6 py-4 border-b border-gray-200 dark:border-gray-700">
          <h2 class="heading-card">Sectors Set by Hand</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">These replace the detected sector. Clear one to detect it automatically.</p>
        </div>
        <ul class="divide-y divide-gray-200 dark:divide-gray-700">
          <li v-for="item in data.overrides" :key="item.holding_id" class="px-6 py-3 flex flex-wrap items-center justify-between gap-3">
            <p class="text-sm font-medium text-gray-900 dark:text-white">{{ item.symbol }}</p>
            <BaseSelect
              class="w-56"
              size="sm"
              :model-value="item.sector"
              :options="sectorOptions"
              :disabled="savingHolding === item.holding_id"
              :aria-label="`Sector for ${item.symbol}`"
              placeholder="Detect automatically"
              :searchable="false"
              @change="sector => setSector(item, sector)"
            />
          </li>
        </ul>
      </section>

      <p class="text-xs text-gray-500 dark:text-gray-400 max-w-4xl">
        Suggestions are sectors where you hold under three quarters of the S&amp;P 500 weight. Those with a forward P/E more than 10% below the index come first, then the largest gaps.
        Some sectors, such as Energy and Financials, usually trade below the market, so a low P/E is not a bargain on its own.
        S&amp;P 500 funds are spread across sectors by index weight, and total US market funds use the same weights as an estimate.
        <template v-if="data.market.as_of">Sector P/E ratios and weights are from State Street sector funds as of {{ formatDate(data.market.as_of) }}.</template>
        This is general information, not investment advice.
      </p>
    </template>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { format, parseISO } from 'date-fns'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useInvestmentsStore } from '@/stores/investments'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useNotification } from '@/composables/useNotification'
import { useVisibilityPolling } from '@/composables/useVisibilityPolling'

defineEmits(['add-holding'])

const LEVELS = {
  concentrated: { label: 'Concentrated', badge: 'badge-warning' },
  moderate: { label: 'Partly diversified', badge: 'badge-neutral' },
  diversified: { label: 'Diversified', badge: 'badge-success' }
}
const VALUATIONS = {
  below: { label: 'Below market', badge: 'badge-primary' },
  in_line: { label: 'In line', badge: 'badge-neutral' },
  above: { label: 'Above market', badge: 'badge-warning' },
  not_comparable: { label: 'Not comparable', badge: 'badge-neutral' },
  unknown: { label: 'No data', badge: 'badge-neutral' }
}
const REASONS = {
  no_sector: 'No single sector found. This is common for funds that hold several sectors.',
  currency: 'Currencies and metals do not belong to a stock sector.',
  non_stock_fund: 'Holds bonds, cash, metals or crypto rather than stocks.',
  crypto: 'Crypto does not belong to a stock sector.',
  contract: 'Options, futures and other contracts are not counted.',
  unpriced: 'No current price available.',
  awaiting_data: 'Waiting for S&P 500 sector weights.'
}
const MAX_POLLS = 15
const SHOWN_HOLDINGS = 4

const investmentsStore = useInvestmentsStore()
const { selectedAccount } = useGlobalAccountFilter()
const { showSuccess, showError } = useNotification()

const data = ref(null)
const loading = ref(false)
const initialLoading = ref(true)
const failed = ref(false)
const savingHolding = ref(null)
const polls = ref(0)
let requestId = 0

const concentration = computed(() => data.value?.concentration || null)
const updating = computed(() => Object.values(data.value?.updating || {}).some(Boolean) && polls.value < MAX_POLLS)
const sectorOptions = computed(() => data.value.sectors.map(item => item.sector).sort())
const barScale = computed(() => Math.max(1, ...data.value.sectors.flatMap(item => [item.weight_percent, item.benchmark_percent || 0])))

const headline = computed(() => {
  const { status, coverage_percent: coverage, suggestions, excluded } = data.value
  if (status === 'no_stocks') return 'You have no stock holdings to compare across sectors.'
  if (status === 'no_benchmark') {
    return updating.value
      ? 'Loading S&P 500 sector data. Suggestions will appear here shortly.'
      : 'S&P 500 sector data is unavailable right now, so there is nothing to compare your sectors against yet.'
  }
  if (status === 'low_coverage') {
    const missing = reason => excluded.filter(item => item.reason === reason).reduce((sum, item) => sum + item.portfolio_percent, 0)
    if (missing('unpriced') > missing('no_sector')) {
      return `Prices are missing for much of your portfolio, so only ${formatWeight(coverage)} of your stock holdings can be compared.`
    }
    return `Only ${formatWeight(coverage)} of your stock holdings could be matched to a sector, which is too little to base suggestions on.`
  }
  const top = concentration.value
  const lead = `${top.top_sector} is your largest sector at ${formatWeight(top.top_sector_percent)}, compared with ${formatWeight(top.top_sector_benchmark_percent)} of the S&P 500.`
  if (!suggestions.length) return `${lead} Your sector weights are close to the index.`
  if (top.level === 'concentrated') return `${lead} Your results depend heavily on a small part of the market. Consider spreading new money across other sectors.`
  if (top.level === 'moderate') return `${lead} You could still spread further.`
  return `${lead} You are spread across ${top.sectors_held} of 11 sectors.`
})

const shillerNote = computed(() => {
  const { ratio, long_run_average: average, as_of } = data.value.shiller_pe
  const multiple = ratio / average
  let note = 'That is close to its long-run average of about'
  if (multiple >= 1.15) note = `That is ${multiple.toFixed(1)} times its long-run average of about`
  else if (multiple <= 0.85) note = 'That is below its long-run average of about'
  const context = multiple >= 1.15 ? ' By this measure the whole US market is priced high, so "below market" does not mean cheap.' : ''
  return `${note} ${average}.${context} As of ${formatDate(as_of)}.`
})

function suggestionReason(item) {
  const held = item.weight_percent > 0 ? `You hold ${formatWeight(item.weight_percent)}` : 'You hold none'
  const gap = `${held}; the S&P 500 holds ${formatWeight(item.benchmark_percent)}.`
  if (item.forward_pe === null) return gap
  const ratio = `Forward P/E is ${formatRatio(item.forward_pe)}`
  if (item.valuation === 'not_comparable') return `${gap} ${ratio}, but P/E is a poor measure for property companies.`
  if (item.pe_vs_market_percent === null) return `${gap} ${ratio}.`
  if (item.pe_vs_market_percent === 0) return `${gap} ${ratio}, level with the index.`
  const direction = item.pe_vs_market_percent < 0 ? 'below' : 'above'
  return `${gap} ${ratio}, ${Math.abs(item.pe_vs_market_percent)}% ${direction} the index.`
}

const formatWeight = value => (value === null || value === undefined ? '—' : `${Number(value).toFixed(1)}%`)
const formatRatio = value => (value === null || value === undefined ? '—' : Number(value).toFixed(1))
const formatDate = value => format(parseISO(value), 'MMM d, yyyy')
const barWidth = value => `${Math.min(100, (value / barScale.value) * 100)}%`

function holdingsLabel(item) {
  const symbols = item.holdings.slice(0, SHOWN_HOLDINGS).map(holding => holding.symbol).join(', ')
  const more = item.holdings.length - SHOWN_HOLDINGS
  return more > 0 ? `${symbols} and ${more} more` : symbols
}
const holdingsTitle = item => item.holdings.map(holding => `${holding.symbol} ${formatWeight(holding.weight_percent)}`).join(', ')

async function load() {
  const id = ++requestId
  loading.value = true
  try {
    const params = selectedAccount.value ? { accounts: selectedAccount.value } : {}
    const result = await investmentsStore.fetchDiversification(params)
    if (id !== requestId) return
    data.value = result
    failed.value = false
  } catch (error) {
    if (id !== requestId) return
    console.error('[INVESTMENTS] Failed to load diversification:', error)
    failed.value = true
  } finally {
    if (id === requestId) {
      loading.value = false
      initialLoading.value = false
    }
  }
}

async function setSector(item, sector) {
  savingHolding.value = item.holding_id
  try {
    await investmentsStore.updateHolding(item.holding_id, { sector: sector || '' })
    showSuccess('Sector saved', sector ? `${item.symbol} now counts toward ${sector}.` : `${item.symbol} will be detected automatically.`)
    await reload()
  } catch {
    showError('Error', `Could not save the sector for ${item.symbol}.`)
  } finally {
    savingHolding.value = null
  }
}

// The first visit after an install or a new holding can arrive before the
// background lookups finish. Capped so a symbol nobody can price doesn't poll forever.
useVisibilityPolling(() => {
  polls.value++
  return load()
}, 4000, { enabled: updating })

function reload() {
  polls.value = 0
  return load()
}
defineExpose({ reload })

watch(selectedAccount, () => {
  // Another account's sectors must not stay on screen while this loads.
  data.value = null
  initialLoading.value = true
  reload()
})

onMounted(load)
onBeforeUnmount(() => { requestId++ })
</script>
