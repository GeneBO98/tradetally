<template>
  <div v-if="isTierResolved">
    <div v-if="isProUser" class="card" data-tour="prop-challenge-simulator">
      <div class="card-body">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 class="heading-card">Hypothetical Challenge</h2>
            <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              Test any evaluation's rules against your own trading days before you pay for it. Runs a Monte Carlo over
              your daily P&amp;L and replays your real history from every possible start day.
            </p>
          </div>
          <div class="flex items-start gap-3 sm:shrink-0">
            <div v-if="profiles.length && open" class="w-full sm:w-64">
              <label class="label">Copy rules from</label>
              <BaseSelect
                v-model="copyFromId"
                :options="profileOptions"
                placeholder="A rule profile"
              />
            </div>
            <CollapseToggle
              :open="open"
              label="Hypothetical Challenge"
              controls="prop-challenge-body"
              class="ml-auto"
              @toggle="toggle"
            />
          </div>
        </div>

        <div v-if="open" id="prop-challenge-body" class="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-5">
          <!-- Rules -->
          <form class="lg:col-span-2 space-y-4" @submit.prevent="runSimulation">
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="sim-account-size">Account size</label>
                <input id="sim-account-size" v-model.number="rules.account_size" type="number" min="1" step="1" class="input" required />
              </div>
              <div>
                <label class="label" for="sim-target">Profit target</label>
                <input id="sim-target" v-model.number="rules.profit_target" type="number" min="1" step="1" class="input" required />
              </div>
              <div>
                <label class="label" for="sim-daily">Max daily loss</label>
                <input id="sim-daily" v-model.number="rules.max_daily_loss" type="number" min="0" step="1" class="input" placeholder="None" />
              </div>
              <div>
                <label class="label" for="sim-dd">Max drawdown</label>
                <input id="sim-dd" v-model.number="rules.max_drawdown" type="number" min="0" step="1" class="input" placeholder="None" />
              </div>
            </div>

            <div>
              <span class="label">Drawdown type</span>
              <div class="flex gap-1.5">
                <button
                  type="button"
                  class="segment"
                  :class="rules.drawdown_mode === 'static' ? 'segment-active' : ''"
                  @click="rules.drawdown_mode = 'static'"
                >
                  Static
                </button>
                <button
                  type="button"
                  class="segment"
                  :class="rules.drawdown_mode === 'trailing' ? 'segment-active' : ''"
                  @click="rules.drawdown_mode = 'trailing'"
                >
                  Trailing (end of day)
                </button>
              </div>
              <label v-if="rules.drawdown_mode === 'trailing'" class="mt-2 flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input v-model="rules.trailing_locks_at_start" type="checkbox" class="checkbox" />
                Floor stops trailing at the starting balance
              </label>
            </div>

            <div class="grid grid-cols-3 gap-3">
              <div>
                <label class="label" for="sim-min-days">Min days</label>
                <input id="sim-min-days" v-model.number="rules.min_trading_days" type="number" min="0" step="1" class="input" placeholder="0" />
              </div>
              <div>
                <label class="label" for="sim-max-days">Max days</label>
                <input id="sim-max-days" v-model.number="rules.max_trading_days" type="number" min="1" step="1" class="input" placeholder="None" />
              </div>
              <div>
                <label class="label" for="sim-size">Size</label>
                <div class="relative">
                  <input id="sim-size" v-model.number="sizeMultiplier" type="number" min="0.1" max="100" step="0.1" class="input pr-7" />
                  <span class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-gray-500">x</span>
                </div>
              </div>
            </div>

            <div>
              <label class="label" for="sim-since">Use my trading days since</label>
              <BaseDatePicker id="sim-since" v-model="sinceDate" />
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {{ selectedAccount ? `Account ${selectedAccount} only (global account filter).` : 'All accounts. Use the global account filter to narrow it.' }}
                Leave the date empty to use your full history.
              </p>
            </div>

            <p v-if="formError" class="text-sm text-danger">{{ formError }}</p>

            <button type="submit" class="btn-primary w-full justify-center" :disabled="loading">
              {{ loading ? 'Simulating...' : 'Run simulation' }}
            </button>
          </form>

          <!-- Results -->
          <div class="lg:col-span-3">
            <div
              v-if="!response && !loading"
              class="flex h-full min-h-[16rem] items-center justify-center rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-6 text-center"
            >
              <p class="text-sm text-gray-500 dark:text-gray-400">
                Enter the evaluation's rules and run the simulation to see your odds of passing.
              </p>
            </div>

            <div v-else-if="loading && !response" class="flex h-full min-h-[16rem] items-center justify-center">
              <div class="spinner spinner-md"></div>
            </div>

            <div
              v-else-if="response && !response.result"
              class="flex h-full min-h-[16rem] flex-col items-center justify-center rounded-lg border border-dashed border-gray-200 dark:border-gray-700 px-6 text-center"
            >
              <p class="text-sm font-medium text-gray-900 dark:text-white">
                Need at least {{ response.min_days }} trading days to simulate
              </p>
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {{ response.trading_days }} trading days match the current account and date.
              </p>
            </div>

            <div v-else-if="result" class="relative" :class="loading ? 'opacity-60' : ''">
              <div
                v-if="response.sample_quality === 'limited'"
                class="mb-4 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3 text-xs text-gray-700 dark:text-gray-300"
              >
                Only {{ response.trading_days }} trading days in the sample. Odds from a short history are rough;
                {{ response.recommended_days }}+ days give a steadier read.
              </div>

              <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
                  <div class="text-label">Pass Probability</div>
                  <div class="mt-1 text-3xl font-semibold tabular-nums" :class="passClass(result.monte_carlo.pass_probability)">
                    {{ formatPercent(result.monte_carlo.pass_probability) }}
                  </div>
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    {{ result.inputs.simulations.toLocaleString() }} simulated attempts
                  </div>
                </div>
                <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
                  <div class="text-label">Typical Days to Pass</div>
                  <div class="mt-1 text-3xl font-semibold tabular-nums text-gray-900 dark:text-white">
                    {{ result.monte_carlo.days_to_pass ? result.monte_carlo.days_to_pass.p50 : '--' }}
                  </div>
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    <template v-if="result.monte_carlo.days_to_pass">
                      middle half: {{ result.monte_carlo.days_to_pass.p25 }}-{{ result.monte_carlo.days_to_pass.p75 }} trading days
                    </template>
                    <template v-else>no simulated passes</template>
                  </div>
                </div>
                <div class="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-4 py-3">
                  <div class="text-label">Your Real History</div>
                  <div class="mt-1 text-3xl font-semibold tabular-nums text-gray-900 dark:text-white">
                    {{ result.historical.resolved_starts > 0 ? formatPercent(result.historical.pass_probability) : '--' }}
                  </div>
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    <template v-if="result.historical.resolved_starts > 0">
                      passed from {{ historicalPassCount }} of {{ result.historical.resolved_starts }} start days
                    </template>
                    <template v-else>no start day reached a pass or fail yet</template>
                  </div>
                </div>
              </div>

              <!-- Outcome breakdown -->
              <div class="mt-6">
                <h3 class="heading-sub">How simulated attempts end</h3>
                <div class="mt-2 flex h-3 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                  <div
                    v-for="segment in outcomeSegments"
                    :key="segment.key"
                    :class="segment.barClass"
                    :style="{ width: `${segment.value * 100}%` }"
                    :title="`${segment.label}: ${formatPercent(segment.value)}`"
                  ></div>
                </div>
                <dl class="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
                  <div v-for="segment in outcomeSegments" :key="segment.key">
                    <dt class="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
                      <span class="inline-block h-2 w-2 rounded-full" :class="segment.barClass"></span>
                      {{ segment.label }}
                    </dt>
                    <dd class="text-sm font-medium tabular-nums text-gray-900 dark:text-white">{{ formatPercent(segment.value) }}</dd>
                  </div>
                </dl>
              </div>

              <!-- Sample -->
              <div class="mt-6 grid grid-cols-2 gap-x-6 gap-y-1 border-t border-gray-200 pt-4 text-xs dark:border-gray-700 sm:grid-cols-4">
                <div>
                  <div class="text-gray-500 dark:text-gray-400">Trading days</div>
                  <div class="tabular-nums text-gray-900 dark:text-white">{{ response.trading_days }}</div>
                </div>
                <div>
                  <div class="text-gray-500 dark:text-gray-400">Green days</div>
                  <div class="tabular-nums text-gray-900 dark:text-white">{{ formatPercent(result.sample.win_rate) }}</div>
                </div>
                <div>
                  <div class="text-gray-500 dark:text-gray-400">Avg day{{ result.inputs.size_multiplier !== 1 ? ` (${result.inputs.size_multiplier}x)` : '' }}</div>
                  <div class="tabular-nums" :class="pnlClass(result.sample.expectancy)">{{ formatSignedMoney(result.sample.expectancy) }}</div>
                </div>
                <div>
                  <div class="text-gray-500 dark:text-gray-400">Worst day</div>
                  <div class="tabular-nums" :class="pnlClass(result.sample.worst)">{{ formatSignedMoney(result.sample.worst) }}</div>
                </div>
              </div>

              <p class="mt-4 text-xs text-gray-500 dark:text-gray-400">
                Rules are checked against each day's closing P&amp;L. Firms that enforce limits intraday, or trail from
                unrealized highs, are stricter than this, so real pass odds are usually lower. Days are drawn
                independently at your historical size{{ result.inputs.size_multiplier !== 1 ? ` scaled ${result.inputs.size_multiplier}x` : '' }}.
                Check your firm's current rules before buying an evaluation.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <ProLockedSection
      v-else-if="showProLock"
      title="Hypothetical Challenge"
      description="Test any prop firm evaluation's rules against your own trading days and see your odds of passing before you pay for it."
    />
  </div>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { ref, reactive, computed, watch } from 'vue'
import api from '@/services/api'
import BaseSelect from '@/components/common/BaseSelect.vue'
import ProLockedSection from '@/components/common/ProLockedSection.vue'
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { useProAccess } from '@/composables/useProAccess'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'

const props = defineProps({
  profiles: {
    type: Array,
    default: () => []
  }
})

const { isProUser, isTierResolved, showProLock } = useProAccess()
const { selectedAccount } = useGlobalAccountFilter()
const { open, toggle } = useCollapsibleSection('prop-firm.hypothetical')

const rules = reactive({
  account_size: 50000,
  profit_target: 3000,
  max_daily_loss: 1000,
  max_drawdown: 2000,
  drawdown_mode: 'static',
  trailing_locks_at_start: false,
  min_trading_days: null,
  max_trading_days: null
})
const sizeMultiplier = ref(1)
const sinceDate = ref('')
const copyFromId = ref('')
const loading = ref(false)
const formError = ref('')
const response = ref(null)
let fetchSeq = 0

const result = computed(() => response.value?.result || null)

const profileOptions = computed(() =>
  props.profiles.map((profile) => ({
    value: profile.id,
    label: profile.label || profile.account_identifier
  }))
)

const historicalPassCount = computed(() => {
  const historical = result.value?.historical
  if (!historical) return 0
  return Math.round(historical.pass_probability * historical.resolved_starts)
})

const outcomeSegments = computed(() => {
  const mc = result.value?.monte_carlo
  if (!mc) return []
  const segments = [
    { key: 'passed', label: 'Passed', value: mc.pass_probability, barClass: 'bg-success' },
    { key: 'daily', label: 'Daily loss limit', value: mc.fail_daily_loss_probability, barClass: 'bg-warning' },
    { key: 'drawdown', label: 'Drawdown floor', value: mc.fail_drawdown_probability, barClass: 'bg-danger' }
  ]
  const unfinished = mc.timed_out_probability + mc.unresolved_probability
  segments.push({
    key: 'unfinished',
    label: result.value.rules?.max_trading_days ? 'Ran out of days' : 'Still going',
    value: unfinished,
    barClass: 'bg-gray-400 dark:bg-gray-500'
  })
  return segments
})

watch(copyFromId, (id) => {
  const profile = props.profiles.find((p) => p.id === id)
  if (!profile) return
  rules.account_size = Number(profile.account_size) || rules.account_size
  rules.profit_target = profile.profit_target != null ? Number(profile.profit_target) : rules.profit_target
  rules.max_daily_loss = profile.max_daily_loss != null ? Number(profile.max_daily_loss) : null
  rules.max_drawdown = profile.max_drawdown != null ? Number(profile.max_drawdown) : null
  rules.drawdown_mode = profile.drawdown_mode || 'static'
  rules.trailing_locks_at_start = false
  rules.min_trading_days = profile.min_trading_days != null ? Number(profile.min_trading_days) : null
  rules.max_trading_days = null
})

watch(selectedAccount, () => {
  if (response.value) runSimulation()
})

function formatPercent(value) {
  const num = Number(value) || 0
  if (num > 0 && num < 0.001) return '<0.1%'
  if (num < 1 && num > 0.999) return '>99.9%'
  return `${(num * 100).toFixed(num < 0.1 && num > 0 ? 1 : 0)}%`
}

function formatSignedMoney(value) {
  const num = Number(value) || 0
  const abs = Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })
  return `${num < 0 ? '-' : num > 0 ? '+' : ''}$${abs}`
}

function pnlClass(value) {
  const num = Number(value) || 0
  if (num > 0) return 'text-success'
  if (num < 0) return 'text-danger'
  return 'text-gray-900 dark:text-white'
}

function passClass(value) {
  if (value >= 0.5) return 'text-success'
  if (value >= 0.2) return 'text-warning'
  return 'text-danger'
}

function positiveOrNull(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : null
}

async function runSimulation() {
  formError.value = ''
  if (!positiveOrNull(rules.account_size)) {
    formError.value = 'Account size must be greater than zero.'
    return
  }
  if (!positiveOrNull(rules.profit_target)) {
    formError.value = 'Set a profit target.'
    return
  }
  if (!positiveOrNull(rules.max_daily_loss) && !positiveOrNull(rules.max_drawdown)) {
    formError.value = 'Set a max daily loss, a max drawdown, or both.'
    return
  }
  const minDays = positiveOrNull(rules.min_trading_days)
  const maxDays = positiveOrNull(rules.max_trading_days)
  if (minDays && maxDays && minDays > maxDays) {
    formError.value = 'Minimum days cannot exceed maximum days.'
    return
  }

  const seq = ++fetchSeq
  loading.value = true
  try {
    const payload = {
      rules: {
        account_size: Number(rules.account_size),
        profit_target: Number(rules.profit_target),
        max_daily_loss: positiveOrNull(rules.max_daily_loss),
        max_drawdown: positiveOrNull(rules.max_drawdown),
        drawdown_mode: rules.drawdown_mode,
        trailing_locks_at_start: rules.drawdown_mode === 'trailing' && rules.trailing_locks_at_start,
        min_trading_days: minDays ? Math.floor(minDays) : null,
        max_trading_days: maxDays ? Math.floor(maxDays) : null
      },
      size_multiplier: positiveOrNull(sizeMultiplier.value) || 1,
      filters: {}
    }
    if (selectedAccount.value) payload.filters.accounts = selectedAccount.value
    if (sinceDate.value) payload.filters.startDate = sinceDate.value

    const { data } = await api.post('/prop-firm/simulate', payload)
    if (seq !== fetchSeq) return
    response.value = data
  } catch (error) {
    if (seq !== fetchSeq) return
    console.error('[PROP-FIRM] Simulation failed:', error)
    formError.value = error.response?.data?.error === 'Validation Error'
      ? 'Check the rule values and try again.'
      : (error.response?.data?.error || 'Failed to run the simulation.')
  } finally {
    if (seq === fetchSeq) loading.value = false
  }
}
</script>
