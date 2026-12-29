<template>
  <div v-if="conditions.length > 0" class="card" data-tour="trade-conditions">
    <div class="card-body">
      <h3 class="heading-card">Results by Trade Conditions</h3>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
        How your closed trades turned out depending on what the stock or option was doing when you got in.
      </p>

      <div class="mt-4 space-y-8">
        <section v-for="condition in conditions" :key="condition.key" :data-testid="`condition-${condition.key}`">
          <h4 class="heading-sub">{{ condition.title }}</h4>
          <p class="mt-0.5 text-sm text-gray-500 dark:text-gray-400">{{ condition.description }}</p>
          <p v-if="condition.finding" class="mt-2 text-sm text-gray-900 dark:text-white" data-testid="condition-finding">
            {{ condition.finding.text }}
          </p>

          <div class="mt-3 h-scroll-fade -mx-card">
            <table class="card-table min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead class="table-head">
                <tr>
                  <th class="table-th px-4 py-2 text-left">{{ condition.title }}</th>
                  <th class="table-th px-4 py-2 text-right">Trades</th>
                  <th class="table-th px-4 py-2 text-right">Win Rate</th>
                  <th class="table-th px-4 py-2 text-right">{{ rValueMode ? 'Total R' : 'Total P&L' }}</th>
                  <th class="table-th px-4 py-2 text-right">{{ rValueMode ? 'Average R' : 'Average P&L' }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                <tr v-for="bucket in condition.buckets" :key="bucket.label">
                  <td class="whitespace-nowrap px-4 py-3 text-sm text-gray-900 dark:text-white">{{ bucket.label }}</td>
                  <td class="whitespace-nowrap px-4 py-3 text-right text-sm text-gray-900 dark:text-white">{{ bucket.total_trades }}</td>
                  <td class="whitespace-nowrap px-4 py-3 text-right text-sm text-gray-900 dark:text-white">{{ winRateInclBE(bucket) }}%</td>
                  <td class="whitespace-nowrap px-4 py-3 text-right text-sm" :class="pnlClass(rValueMode ? bucket.total_r_value : bucket.total_pnl)">
                    {{ rValueMode ? `${formatNumber(bucket.total_r_value)}R` : formatCurrency(bucket.total_pnl) }}
                  </td>
                  <td class="whitespace-nowrap px-4 py-3 text-right text-sm" :class="pnlClass(rValueMode ? bucket.avg_r_value : bucket.avg_pnl)">
                    {{ rValueMode ? `${formatNumber(bucket.avg_r_value)}R` : formatCurrency(bucket.avg_pnl) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="condition.trades_without_data > 0" class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            {{ condition.trades_without_data }} {{ condition.trades_without_data === 1 ? 'trade is' : 'trades are' }} not counted because the market data is missing or the trade has not been graded yet.
          </p>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup>
import { pnlClass } from '@/utils/metricTone'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatNumber, winRateInclBE } from '@/utils/analyticsFormatters'

defineProps({
  conditions: { type: Array, default: () => [] },
  rValueMode: { type: Boolean, default: false }
})

const { formatCurrency } = useCurrencyFormatter()
</script>
