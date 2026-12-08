<template>
  <div class="mt-4 text-sm text-gray-700 dark:text-gray-300" data-testid="first-analytics-guide">
    <template v-if="closedTrades > 0 && hasMetrics">
      <p class="font-medium">Based on {{ closedTrades }} closed {{ closedTrades === 1 ? 'trade' : 'trades' }} across your journal (sample trades excluded)</p>
      <dl class="mt-2 grid gap-3 sm:grid-cols-3">
        <div>
          <dt class="font-semibold">Net P&amp;L</dt>
          <dd>{{ formatCurrency(netPnl) }} after trading costs recorded in your journal.</dd>
        </div>
        <div>
          <dt class="font-semibold">Win rate</dt>
          <dd>{{ percent.format(summary.winRate / 100) }} of closed trades counted as wins. Trades marked break-even don’t count as wins. It tells you how often you win, not how much you make.</dd>
        </div>
        <div>
          <dt class="font-semibold">Profit factor</dt>
          <dd v-if="summary.worstTrade < 0">{{ ratio.format(summary.profitFactor) }}×. Above 1 means your winners added up to more than your losers.</dd>
          <dd v-else>No trades with negative net P&L yet, so there is no loss total to compare with your gains.</dd>
        </div>
      </dl>
      <p class="mt-3"><strong>What to review:</strong> {{ takeaway }}</p>
      <p v-if="closedTrades < 20" class="mt-1">This is a starting point for review, not enough to establish a pattern.</p>
    </template>
    <p v-else-if="summary?.totalTrades === 0">
      No closed trades in your journal yet. Return after a position closes. Until then, there's no realized result to interpret.
    </p>
    <p v-else>When your own closed trades are available here, start with net P&amp;L, win rate, and how your total gains compare with your total losses.</p>
    <RouterLink :to="{ name: 'metrics' }" class="mt-2 inline-block font-semibold text-primary-700 underline dark:text-primary-300">
      Explore Analytics
    </RouterLink>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const props = defineProps({
  summary: { type: Object, default: null }
})

const { formatCurrency } = useCurrencyFormatter()
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 })
const ratio = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
const closedTrades = computed(() => props.summary?.totalTrades ?? 0)
const netPnl = computed(() => props.summary?.totalNetPnL ?? props.summary?.totalPnL)
const hasMetrics = computed(() => [netPnl.value, props.summary?.winRate, props.summary?.worstTrade]
  .every(Number.isFinite) && (props.summary.worstTrade >= 0 || Number.isFinite(props.summary.profitFactor)))
const takeaway = computed(() => {
  if (netPnl.value < 0 && props.summary.winRate > 50) {
    return 'Review your largest loss. You won more often than you lost, but the losses outweighed the wins in this history. Check the position size and exit against your plan.'
  }
  if (props.summary.worstTrade < 0) {
    return 'Review your largest loss alongside your best trade. Note whether you followed the same sizing and exit rules on both.'
  }
  return 'Pick one closed trade and note what drove your entry and exit. Keep logging trades before drawing conclusions about what works.'
})
</script>
