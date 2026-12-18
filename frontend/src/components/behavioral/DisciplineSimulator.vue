<template>
  <section class="space-y-5 text-sm text-gray-900 dark:text-gray-100 tabular-nums" aria-labelledby="simulator-title">
    <div class="card">
      <div class="card-body space-y-5">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="simulator-title" class="heading-card">What-If Simulator</h2>
            <p class="text-data-secondary mt-1">Replay your closed trades with different limits. Your journal stays unchanged.</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn-tint btn-sm" @click="preset('recommended')">Recommended (2-Loss + 3x Stop)</button>
            <button type="button" class="btn-secondary btn-sm" @click="preset('fomo')">FOMO Filter Only</button>
            <button type="button" class="btn-ghost btn-sm" @click="preset('reset')">Reset</button>
          </div>
        </div>
        <div class="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
          <div v-for="rule in controls" :key="rule.key" class="space-y-2">
            <label class="flex cursor-pointer items-center justify-between gap-2 font-medium">
              {{ rule.label }}
              <input v-model="enabled[rule.key]" class="peer sr-only" type="checkbox" role="switch" :aria-label="rule.label" />
              <span aria-hidden="true" class="switch-track"></span>
            </label>
            <select v-if="rule.values" v-model="limits[rule.key]" :aria-label="rule.label + ' limit'"
              class="input input-sm w-full disabled:opacity-50" :disabled="!enabled[rule.key]">
              <option v-for="value in rule.values" :key="value" :value="value">{{ rule.describe(value) }}</option>
            </select>
            <p v-else class="text-data-secondary">Skip symbols traded just once or twice in this period.</p>
            <p v-if="rule.key === 'stopCapMultiplier' && enabled[rule.key] && data?.ready && !loading && !error" class="text-data-secondary">
              {{ data.rules.stop_cap_amount == null ? 'No losses to cap' : 'Limit per trade ' + money(data.rules.stop_cap_amount) }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <p v-if="loading" role="status" class="text-data-secondary flex items-center justify-center gap-2 py-8">
      <span class="spinner spinner-sm"></span> Replaying your trades…
    </p>
    <div v-else-if="error" class="callout-danger flex items-center justify-between gap-3" role="alert">
      Couldn’t load the simulation. <button type="button" class="btn-link" @click="load">Retry</button>
    </div>
    <div v-else-if="!data?.ready" class="card card-body text-center" role="status">
      <h3 class="heading-card">Build your first comparison</h3>
      <p class="text-data-secondary mt-2">You need at least 5 closed trades. We found {{ data?.trade_count ?? 0 }}. Try a wider date range or another account.</p>
    </div>
    <template v-else>
      <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-live="polite">
        <div v-for="kpi in kpis" :key="kpi.label" class="card">
          <div class="card-body space-y-2">
            <h3 class="heading-sub">{{ kpi.label }}</h3>
            <p class="stat-value break-words" :class="tone(kpi.value)">{{ kpi.text }}</p>
            <p class="text-data-secondary">{{ kpi.detail }}</p>
            <span v-if="kpi.flipped" class="badge-success">Flips Profitable!</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="heading-card">Cumulative P&amp;L</h3>
            <span class="text-data-secondary">{{ data.trade_count }} trades · {{ data.trading_days }} trading days</span>
          </div>
          <div class="relative mt-3 h-64 sm:h-80">
            <Line :data="chartData" :options="chartOptions" aria-label="Actual and simulated cumulative P&L by trading day" />
          </div>
          <div class="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700">
            <h3 class="heading-sub">Individual Rule Impact</h3>
            <p class="text-data-secondary mt-1">Each change is measured on its own against your actual P&amp;L. The effects can overlap.</p>
            <div class="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div v-for="item in impacts" :key="item.label" class="rounded-lg bg-gray-50 px-4 py-3 dark:bg-gray-900/50">
                <p class="font-medium">{{ item.label }}</p>
                <p class="text-data-secondary">{{ item.setting }}</p>
                <p class="stat-value stat-value-sm mt-2 break-words" :class="tone(item.delta)">{{ signed(item.delta) }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div>
        <h2 class="heading-section">Your Hidden Profit Levers</h2>
        <p class="text-data-secondary mt-1">These patterns come from your actual trades before applying any rules.</p>
      </div>
      <div class="grid gap-5 lg:grid-cols-2">
        <article class="card min-w-0">
          <div class="card-body">
            <h3 class="heading-card">Same-Day Tilt Spiral</h3>
            <p class="text-data-secondary mt-1">Compare entries by consecutive losses. The daily lockout counts all losses that day.</p>
            <div class="mt-4 overflow-x-auto">
              <table class="w-full text-right text-sm">
                <thead class="table-head">
                  <tr>
                    <th class="table-th px-3 py-2 text-left">Prior result</th>
                    <th class="table-th px-3 py-2">Trades</th>
                    <th class="table-th px-3 py-2">Win rate</th>
                    <th class="table-th px-3 py-2">Avg P&amp;L</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                  <tr v-for="{ label, stats } in streaks" :key="label">
                    <th scope="row" class="table-th px-3 py-2 text-left">{{ label }}</th>
                    <td class="px-3 py-2">{{ stats.trades }}</td>
                    <td class="px-3 py-2">{{ rate(stats.win_rate, stats.trades) }}</td>
                    <td class="px-3 py-2" :class="tone(stats.avg_pnl)">{{ stats.trades ? money(stats.avg_pnl) : '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </article>
        <article class="card min-w-0">
          <div class="card-body">
            <h3 class="heading-card">Ticker Focus</h3>
            <p class="text-data-secondary mt-1">{{ focus.unique_symbols }} unique symbols · Top 3 account for {{ focus.top_three_share_pct }}% of trades</p>
            <div v-for="group in tickerGroups" :key="group.label" class="mt-5">
              <div class="flex flex-wrap justify-between gap-2 font-medium">
                <span>{{ group.label }}</span>
                <span :class="tone(group.pnl)">{{ group.trades ? money(group.pnl) : '—' }}</span>
              </div>
              <div class="my-2 h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                <div class="h-full rounded-full bg-primary-600 dark:bg-primary-400" :style="{ width: group.rate + '%' }"></div>
              </div>
              <p class="text-data-secondary">{{ group.trades }} trades · {{ rate(group.rate, group.trades) }} win rate</p>
            </div>
          </div>
        </article>
        <article class="card">
          <div class="card-body space-y-4">
            <h3 class="heading-card">Tail Risk</h3>
            <div>
              <p class="text-data-secondary">Worst Loss ÷ Biggest Win</p>
              <p class="stat-value my-1" :class="riskTone">{{ riskRatio == null ? '—' : riskRatio + '×' }}</p>
              <p>{{ money(tail.worst_loss) }} ÷ {{ money(tail.biggest_win) }}</p>
            </div>
            <p class="border-t border-gray-200 pt-4 dark:border-gray-700">
              <strong>{{ tail.outlier_loss_count }}</strong> {{ tail.outlier_loss_count === 1 ? 'loss' : 'losses' }} exceeded
              3× your median loss of {{ money(summary.median_loss) }}, accounting for
              <strong>{{ tail.outlier_loss_share_pct }}%</strong> of gross losses.
            </p>
          </div>
        </article>
        <article class="card">
          <div class="card-body">
            <h3 class="heading-card">Green-to-Red &amp; Journaling Balance</h3>
            <template v-if="green.available">
              <p class="text-data-secondary mt-1">Maximum favorable excursion (MFE) across {{ green.losing_trades_analyzed }} losing stock trades</p>
              <dl class="mt-3 space-y-2">
                <div v-for="step in funnel" :key="step.label" class="flex justify-between gap-2">
                  <dt>{{ step.label }}</dt><dd class="font-medium">{{ step.count }} ({{ step.pct }}%)</dd>
                </div>
              </dl>
            </template>
            <p v-else class="text-data-secondary mt-2">MFE enrichment on at least 5 losing stock trades unlocks the green-to-red breakdown.</p>
            <div class="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700">
              <h4 class="heading-sub">Win rate by journal activity</h4>
              <p class="mt-2">With notes ({{ notes.noted_trades }}) · <strong>{{ rate(notes.noted_win_rate, notes.noted_trades) }}</strong></p>
              <p>Without notes ({{ notes.unnoted_trades }}) · <strong>{{ rate(notes.unnoted_win_rate, notes.unnoted_trades) }}</strong></p>
              <p v-if="notes.loss_note_bias" class="callout-info mt-3">You mostly write notes after losses — log your top winning setups too so you can repeat what works.</p>
            </div>
          </div>
        </article>
      </div>
      <footer class="text-data-secondary">This simulation uses historical closed trades. It excludes slippage and cannot guarantee future execution or results.</footer>
    </template>
  </section>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import { Line } from 'vue-chartjs'
import { chartAccent, chartGain } from '@/lib/chartSetup'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import api from '@/services/api'

const props = defineProps({ filters: { type: Object, default: () => ({}) } })
const controls = [
  { key: 'lockoutLosses', label: 'Daily Loss Lockout', values: [1, 2, 3, 4], describe: n => n + (n === 1 ? ' loss/day' : ' losses/day') },
  { key: 'stopCapMultiplier', label: 'Blowup Loss Cap', values: [1.5, 2, 3, 4], describe: n => n + '× median loss' },
  { key: 'excludeOneOffTickers', label: 'Exclude 1–2× One-Off Tickers' },
  { key: 'maxTradesPerDay', label: 'Daily Trade Cap', values: [3, 5, 10], describe: n => n + ' trades/day' }
]
const defaults = { lockoutLosses: 2, stopCapMultiplier: 3, maxTradesPerDay: 5 }
const limits = reactive({ ...defaults })
const enabled = reactive({})
function preset(name) {
  Object.assign(limits, defaults)
  enabled.lockoutLosses = enabled.stopCapMultiplier = name === 'recommended'
  enabled.excludeOneOffTickers = name === 'fomo'
  enabled.maxTradesPerDay = false
}
preset('recommended')

const data = ref(null)
const loading = ref(true)
const error = ref(false)
const currency = ref()
const params = computed(() => {
  const { startDate, endDate, accounts } = resolveMonthlyFilterParams(props.filters)
  return {
    startDate: startDate || undefined,
    endDate: endDate || undefined,
    accounts: (Array.isArray(accounts) ? accounts.join(',') : accounts) || undefined,
    lockoutLosses: enabled.lockoutLosses ? limits.lockoutLosses : 0,
    stopCapMultiplier: enabled.stopCapMultiplier ? limits.stopCapMultiplier : 0,
    excludeOneOffTickers: enabled.excludeOneOffTickers,
    maxTradesPerDay: enabled.maxTradesPerDay ? limits.maxTradesPerDay : 0
  }
})
let requestId = 0
async function load() {
  const id = ++requestId
  loading.value = true
  error.value = false
  try {
    const response = await api.get('/behavioral-analytics/discipline-simulator', { params: params.value })
    if (id !== requestId) return
    data.value = response.data.data
    currency.value = response.data.display_currency
  } catch {
    if (id === requestId) error.value = true
  } finally {
    if (id === requestId) loading.value = false
  }
}
watch(params, load, { immediate: true })

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const money = value => formatCurrency(value, { currency: currency.value })
const signed = value => formatSignedCurrency(value, { currency: currency.value })
const rate = (pct, count) => count ? pct + '%' : '—'
const gain = 'text-green-700 dark:text-green-400'
const loss = 'text-red-600 dark:text-red-400'
const tone = value => value > 0 ? gain : value < 0 ? loss : ''
const summary = computed(() => data.value.summary)
const kpis = computed(() => {
  const s = summary.value
  return [
    { label: 'Actual Net P&L', value: s.actual_pnl, text: money(s.actual_pnl), detail: s.actual_win_rate + '% win rate' },
    { label: 'Simulated Net P&L', value: s.simulated_pnl, text: money(s.simulated_pnl), flipped: s.flipped_profitable,
      detail: s.trades_removed === data.value.trade_count ? 'No trades retained' : s.simulated_win_rate + '% win rate' },
    { label: 'Simulated Improvement', value: s.delta_pnl, text: signed(s.delta_pnl),
      detail: `Profit Factor ${s.actual_profit_factor ?? '—'} → ${s.simulated_profit_factor ?? '—'}` },
    { label: 'Trades Affected', text: s.trades_affected, detail: `${s.trades_removed} skipped · ${s.losses_capped} capped` }
  ]
})
const impacts = computed(() => {
  const r = data.value.individual_rules
  return [r.daily_loss_lockout, r.hard_stop_cap, r.exclude_one_off_tickers, r.daily_trade_cap]
    .map((rule, i) => ({
      label: controls[i].label,
      setting: controls[i].describe?.(rule.enabled_value) ?? `${rule.unique_one_off_symbols} symbols`,
      delta: rule.delta_pnl
    })).sort((a, b) => b.delta - a.delta)
})

const chartData = computed(() => {
  const { actual_equity_curve: actual, simulated_equity_curve: simulated } = data.value
  const series = (label, points, color) => ({
    label, data: points.map(p => p.cumulative_pnl), borderColor: color, backgroundColor: color,
    pointRadius: points.length > 30 ? 0 : 3, tension: 0
  })
  return {
    labels: actual.map(p => p.date),
    datasets: [
      { ...series('Actual', actual, chartAccent(1)), borderDash: [5, 4] },
      series('Simulated', simulated, chartGain(1))
    ]
  }
})
const chartOptions = {
  responsive: true, maintainAspectRatio: false, animation: false,
  interaction: { mode: 'index', intersect: false },
  scales: {
    x: {
      grid: { display: false },
      ticks: {
        maxTicksLimit: 8,
        callback(value) {
          const date = this.getLabelForValue(value)
          return this.chart.width < 500 ? date.slice(5) : date
        }
      }
    },
    y: { ticks: { callback: value => money(value) } }
  },
  plugins: { tooltip: { callbacks: { label: ctx => ctx.dataset.label + ' ' + money(ctx.parsed.y) } } }
}

const diagnostics = computed(() => data.value.diagnostics)
const streaks = computed(() => Object.entries({
  fresh_day: 'Fresh Day', after_win: 'After Win', after_one_loss: 'After 1 Loss', after_two_plus_losses: 'After 2+ Consecutive Losses'
}).map(([key, label]) => ({ label, stats: diagnostics.value.tilt_spiral[key] })))
const focus = computed(() => diagnostics.value.ticker_focus)
const tickerGroups = computed(() => [
  { label: 'Core (5+ trades)', trades: focus.value.core_trades, rate: focus.value.core_win_rate, pnl: focus.value.core_pnl },
  { label: 'One-Offs (1–2 trades)', trades: focus.value.one_off_trades, rate: focus.value.one_off_win_rate, pnl: focus.value.one_off_pnl }
])
const tail = computed(() => diagnostics.value.tail_risk)
const riskRatio = computed(() => tail.value.worst_loss_to_best_win_ratio)
const riskTone = computed(() => riskRatio.value == null ? '' : riskRatio.value <= 1 ? gain
  : riskRatio.value <= 1.5 ? 'text-yellow-700 dark:text-yellow-400' : loss)
const notes = computed(() => diagnostics.value.journaling_balance)
const green = computed(() => diagnostics.value.green_to_red)
const funnel = computed(() => [
  { label: 'Went green', count: green.value.went_green_count, pct: green.value.went_green_pct },
  { label: 'Gained half the eventual loss', count: green.value.reached_half_loss_count, pct: green.value.reached_half_loss_pct },
  { label: 'Gained as much as the eventual loss', count: green.value.reached_full_r_count, pct: green.value.reached_full_r_pct }
])
</script>
