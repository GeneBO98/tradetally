<template>
  <!-- Stats + Top Symbols side by side -->
  <div class="grid grid-cols-1 gap-8 xl:grid-cols-3">
    <!-- Stats -->
    <div class="card xl:col-span-2">
      <div class="card-body">
        <div class="flex items-center justify-between mb-4">
          <h3 class="heading-card">Stats</h3>
          <span
            v-if="overview.position_grouping"
            class="text-xs font-normal text-primary-700 dark:text-primary-400"
          >whole trade</span>
        </div>

        <!-- Core stats (available to all users) -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-8">
          <div
            v-for="row in freeStatRows"
            :key="row.label"
            class="flex items-center justify-between gap-3 py-2.5 border-b border-gray-100 dark:border-gray-800"
            :data-stat="row.label"
          >
            <span class="text-sm text-gray-500 dark:text-gray-400">{{ row.label }}</span>
            <span
              class="text-sm font-semibold whitespace-nowrap"
              :class="row.class || 'text-gray-900 dark:text-white'"
              :title="row.tip"
            >{{ row.display }}</span>
          </div>
        </div>

        <!-- Advanced metrics (Pro) -->
        <div class="relative mt-6 pt-6 border-t border-gray-200 dark:border-gray-700">
          <p class="text-label mb-3">Advanced Metrics</p>

          <!-- Pro Tier Overlay for Free Users -->
          <div v-if="isLocked && showProLock" class="absolute inset-0 z-10 flex items-center justify-center bg-white/60 dark:bg-gray-900/60 backdrop-blur-sm rounded-lg">
            <div role="dialog" aria-modal="true" class="modal-panel text-center p-6 max-w-md">
              <svg class="mx-auto h-12 w-12 text-primary-700 dark:text-primary-400 mb-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              <h3 class="modal-title mb-2">Pro Feature</h3>
              <p class="text-gray-600 dark:text-gray-400 mb-6">
                Unlock advanced trading metrics including SQN, Kelly Criterion, K-Ratio, MAE/MFE, and more with Pro.
              </p>
              <router-link
                :to="advancedPricingLink"
                class="btn-primary py-3"
                @click="trackAdvancedClick"
              >
                {{ advancedCtaLabel }}
              </router-link>
            </div>
          </div>

          <div
            class="grid grid-cols-1 sm:grid-cols-2 gap-x-8"
            :class="{ 'filter blur-sm pointer-events-none select-none': isLocked }"
            :aria-hidden="isLocked ? 'true' : undefined"
          >
            <div
              v-for="row in advancedStatRows"
              :key="row.label"
              class="flex items-center justify-between gap-3 py-2.5 border-b border-gray-100 dark:border-gray-800"
              :title="row.tip"
            >
              <span class="text-sm text-gray-500 dark:text-gray-400 cursor-help">{{ row.label }}</span>
              <span
                class="text-sm font-semibold whitespace-nowrap"
                :class="row.class || 'text-gray-900 dark:text-white'"
              >{{ row.display }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Top Symbols -->
    <div class="card xl:col-span-1">
      <div class="card-body">
        <h3 class="heading-card mb-4">Top Performing Symbols</h3>
        <ProUpgradePrompt
          v-if="isLocked && showProLock"
          variant="compact"
          feature="advanced_analytics"
          description="See your best and worst performing symbols with Pro."
        />
        <div v-else-if="isLocked || symbolStats.length === 0" class="text-center py-4 text-gray-500 dark:text-gray-400">
          No data available
        </div>
        <div v-else>
          <!-- Header and rows share one grid template so columns stay aligned
               and long symbols (broker-prefixed FX pairs, CUSIPs) truncate
               instead of spilling into the trades column. -->
          <div class="grid grid-cols-[2rem_minmax(0,1fr)_3.5rem_7rem_3rem] items-center gap-x-2 pb-2 mb-2 border-b border-gray-200 dark:border-gray-700">
            <span aria-hidden="true"></span>
            <span class="table-th">Symbol</span>
            <span class="table-th text-right">Trades</span>
            <span class="table-th text-right">P&L</span>
            <span class="table-th text-right">Win %</span>
          </div>

          <!-- Data Rows -->
          <div class="space-y-1">
            <div
              v-for="symbol in symbolStats.slice(0, 10)"
              :key="symbol.symbol"
              class="grid grid-cols-[2rem_minmax(0,1fr)_3.5rem_7rem_3rem] items-center gap-x-2 hover:bg-gray-50 dark:hover:bg-gray-800 rounded p-1 -m-1 cursor-pointer transition-colors"
              @click="$emit('navigate-symbol', symbol.symbol)"
            >
                <StockLogo
                  :symbol="symbol.symbol"
                  size-class="w-8 h-8"
                />
                <span
                  class="truncate font-medium text-gray-900 dark:text-white hover:text-primary-800 dark:hover:text-primary-400"
                  :title="symbol.symbol"
                >{{ symbol.symbol }}</span>
                <span class="text-xs text-gray-500 dark:text-gray-400 text-right tabular-nums">
                  {{ symbol.total_trades }}
                </span>
                <div class="text-sm font-medium text-right whitespace-nowrap tabular-nums" :class="[
                  pnlClass(symbol.total_pnl)
                ]">
                  {{ formatCurrency(symbol.total_pnl) }}
                </div>
                <div class="text-right">
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    {{ formatPercent(symbol.winning_trades / symbol.total_trades * 100) }}
                  </div>
                  <div
                    v-if="(Number(symbol.breakeven_trades) || 0) > 0"
                    class="text-xs text-gray-400 dark:text-gray-500 leading-tight"
                    :title="`Excludes ${symbol.breakeven_trades} breakeven trade${Number(symbol.breakeven_trades) === 1 ? '' : 's'}`"
                  >
                    {{ winRateExclBERounded(symbol) }}% BE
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
import { pnlClass, FLAT } from '@/utils/metricTone'
import { computed } from 'vue'
import StockLogo from '@/components/common/StockLogo.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useProAccess } from '@/composables/useProAccess'
import { useProUpgradeCta } from '@/composables/useProUpgradeCta'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { winRateExclBERounded } from '@/utils/analyticsFormatters'
import { formatPercent, formatProfitFactor, profitFactorTitle } from '@/utils/formatters'

const props = defineProps({
  overview: { type: Object, default: () => ({}) },
  calculationMethod: { type: String, default: 'Average' },
  symbolStats: { type: Array, default: () => [] },
  isFreeTier: { type: Boolean, default: false },
  monthlyPricePerMonthLabel: { type: String, default: '' }
})

defineEmits(['navigate-symbol'])

const { formatCurrency } = useCurrencyFormatter()
const { isProUser, showProLock } = useProAccess()

// Locked when the parent says free tier OR the shared gate has not confirmed
// Pro yet. Locked rows render placeholders, never the real values, so SQN /
// Kelly / K-Ratio cannot be read from the DOM by removing the blur.
const isLocked = computed(() => props.isFreeTier || !isProUser.value)

// Shared upgrade CTA: trial-aware label, /pricing?feature=&redirect= link and
// upgrade_prompt_* analytics for the advanced-metrics overlay.
const {
  ctaLabel: advancedCtaLabel,
  pricingLink: advancedPricingLink,
  trackClick: trackAdvancedClick
} = useProUpgradeCta({
  feature: 'advanced_analytics',
  placement: 'locked_section',
  variant: 'blur_overlay',
  visible: computed(() => isLocked.value && showProLock.value)
})
const LOCKED_PLACEHOLDER = '--'

const POSITIVE_CLASS = 'text-green-700 dark:text-green-400'
const NEGATIVE_CLASS = 'text-red-600 dark:text-red-400'
const NEUTRAL_CLASS = 'text-gray-900 dark:text-white'

// Shown instead of a number when the stat has no trades behind it (e.g. a
// "Largest Loss" for an account with no losing trades).
const EMPTY_DISPLAY = '—'

// A win/loss extreme or average is only real when there is at least one trade
// on that side with the matching sign. Otherwise the payload carries a fallback
// (0, or MIN(pnl) of an all-winning account) that must not read as a loss.
function sidedStat(value, count, side) {
  const n = Number(value)
  const has = (Number(count) || 0) > 0 && Number.isFinite(n) && (side === 'win' ? n > 0 : n < 0)
  if (!has) return { display: EMPTY_DISPLAY, class: FLAT, tip: side === 'win' ? 'No winning trades' : 'No losing trades' }
  return { display: formatCurrency(n), class: side === 'win' ? POSITIVE_CLASS : NEGATIVE_CLASS }
}

function signClass(value) {
  return (Number(value) || 0) >= 0 ? POSITIVE_CLASS : NEGATIVE_CLASS
}

// Whole-number thousands separator for counts/volume in the stats table
function formatCount(value) {
  return (Number(value) || 0).toLocaleString('en-US')
}

// Human-readable hold time from a minutes value (Tradervue-style)
function formatHoldDuration(minutes) {
  const m = Number(minutes) || 0
  if (m <= 0) return '—'
  if (m < 1) return 'less than a minute'
  if (m < 60) {
    const mins = Math.round(m)
    return `${mins} minute${mins === 1 ? '' : 's'}`
  }
  if (m < 1440) {
    const hours = m / 60
    const h = hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10
    return `${h} hour${h === 1 ? '' : 's'}`
  }
  const days = m / 1440
  const d = days >= 10 ? Math.round(days) : Math.round(days * 10) / 10
  return `${d} day${d === 1 ? '' : 's'}`
}

// Free-tier stats shown to every user in the unified "Stats" table
const freeStatRows = computed(() => {
  const o = props.overview || {}
  const m = props.calculationMethod
  const total = Number(o.total_trades) || 0
  const winPct = formatPercent(total > 0 ? (Number(o.winning_trades) / total) * 100 : 0)
  const lossPct = formatPercent(total > 0 ? (Number(o.losing_trades) / total) * 100 : 0)
  return [
    { label: 'Total Gain/Loss', display: formatCurrency(o.total_pnl ?? 0), class: signClass(o.total_pnl) },
    { label: 'Largest Gain', ...sidedStat(o.best_trade, o.winning_trades, 'win') },
    { label: 'Largest Loss', ...sidedStat(o.worst_trade, o.losing_trades, 'loss') },

    { label: 'Average Daily Gain/Loss', display: formatCurrency(o.avg_daily_pnl ?? 0), class: signClass(o.avg_daily_pnl) },
    { label: 'Average Daily Volume', display: formatCount(Math.round(o.avg_daily_volume ?? 0)) },
    { label: `${m} Per-share Gain/Loss`, display: formatCurrency(o.avg_per_share_pnl ?? 0), class: signClass(o.avg_per_share_pnl) },

    { label: `${m} Trade Gain/Loss`, display: formatCurrency(o.avg_pnl ?? 0), class: signClass(o.avg_pnl) },
    { label: `${m} Winning Trade`, ...sidedStat(o.avg_win, o.winning_trades, 'win') },
    { label: `${m} Losing Trade`, ...sidedStat(o.avg_loss, o.losing_trades, 'loss') },

    { label: 'Total Number of Trades', display: formatCount(o.total_trades ?? 0) },
    { label: 'Number of Winning Trades', display: `${formatCount(o.winning_trades ?? 0)} (${winPct})`, class: POSITIVE_CLASS },
    { label: 'Number of Losing Trades', display: `${formatCount(o.losing_trades ?? 0)} (${lossPct})`, class: NEGATIVE_CLASS },

    { label: 'Average Hold Time (scratch trades)', display: formatHoldDuration(o.avg_hold_scratch_minutes) },
    { label: 'Average Hold Time (winning trades)', display: formatHoldDuration(o.avg_hold_win_minutes) },
    { label: 'Average Hold Time (losing trades)', display: formatHoldDuration(o.avg_hold_loss_minutes) },

    { label: 'Number of Scratch Trades', display: formatCount(o.breakeven_trades ?? 0) },
    { label: 'Max Consecutive Wins', display: formatCount(o.max_consecutive_wins ?? 0), class: POSITIVE_CLASS },
    { label: 'Max Consecutive Losses', display: formatCount(o.max_consecutive_losses ?? 0), class: NEGATIVE_CLASS },

    { label: 'Profit Factor', display: formatProfitFactor(o.profit_factor ?? 0), tip: profitFactorTitle(o.profit_factor) }
  ]
})

// Advanced stats gated behind Pro (single overlay, matching existing behavior)
const advancedStatRows = computed(() => {
  const rows = buildAdvancedStatRows()
  if (!isLocked.value) return rows
  return rows.map(row => ({ ...row, display: LOCKED_PLACEHOLDER, class: NEUTRAL_CLASS }))
})

function buildAdvancedStatRows() {
  const o = props.overview || {}
  const m = props.calculationMethod
  const mae = (o.avg_mae === 'N/A' || o.avg_mae == null) ? 'N/A' : formatCurrency(o.avg_mae)
  const mfe = (o.avg_mfe === 'N/A' || o.avg_mfe == null) ? 'N/A' : formatCurrency(o.avg_mfe)
  return [
    { label: 'Trade P&L Standard Deviation', display: formatCurrency(o.pnl_std_dev ?? 0), tip: 'Spread of individual trade results around the average. Lower means more consistent trades.' },
    { label: 'System Quality Number (SQN)', display: o.sqn ?? '0.00', tip: `(${m} Trade / Standard Deviation) × √Number of Trades. Higher values indicate a more consistent system.` },
    { label: 'Probability of Random Chance', display: o.probability_random ?? 'N/A', tip: 'Likelihood your results occurred by random chance. Lower is more statistically significant.' },

    { label: 'Kelly Percentage', display: `${o.kelly_percentage ?? '0.00'}%`, tip: 'Optimal fraction of capital to risk per trade for long-term growth, from win rate and avg win/loss.' },
    { label: 'K-Ratio', display: o.k_ratio ?? '0.00', tip: 'Consistency of the equity curve over time. Requires 3+ equity entries.' },
    { label: 'Total Commissions', display: formatCurrency(o.total_commissions ?? 0), class: NEGATIVE_CLASS },

    { label: 'Total Fees', display: formatCurrency(o.total_fees ?? 0), class: NEGATIVE_CLASS },
    { label: `${m} Position MAE`, display: mae, class: mae === 'N/A' ? NEUTRAL_CLASS : NEGATIVE_CLASS, tip: 'Maximum Adverse Excursion — largest unrealized loss during the trade (estimated).' },
    { label: `${m} Position MFE`, display: mfe, class: mfe === 'N/A' ? NEUTRAL_CLASS : POSITIVE_CLASS, tip: 'Maximum Favorable Excursion — largest unrealized profit during the trade (estimated).' }
  ]
}
</script>
