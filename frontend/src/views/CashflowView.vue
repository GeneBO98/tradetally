<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="page-header">
      <div>
        <h1 class="heading-page">Account & Cashflow</h1>
        <p class="page-subtitle">
          Track your brokerage accounts and daily cash movement
        </p>
      </div>
      <!-- The form sits beside the ledger on wide screens. Narrower ones stack
           it far below, so there it opens from here instead. -->
      <button
        v-if="hasAccounts"
        type="button"
        class="btn-primary lg:hidden"
        @click="showTransactionModal = true"
      >
        Add transaction
      </button>
    </div>

    <!-- Loading State -->
    <div v-if="loading && !hasAccounts" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Main Content -->
    <div v-else class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <!-- Left Side: Cashflow Table (2/3 width on large screens) -->
      <div class="lg:col-span-2 space-y-6">
        <!-- Date Filter -->
        <div class="card">
          <div class="card-body">
            <div class="grid grid-cols-2 items-end gap-4 sm:flex sm:flex-wrap">
              <div v-if="accounts.length > 1" class="col-span-2 flex flex-col gap-2 sm:w-full sm:flex-row sm:items-end sm:gap-4">
                <div class="min-w-0 sm:w-72">
                  <label class="label" for="cashflow-account">Account</label>
                  <BaseSelect
                    id="cashflow-account"
                    :model-value="selectedAccountId"
                    :options="accounts"
                    value-key="id"
                    label-key="accountName"
                    placeholder="Select account"
                    @update:model-value="selectAccount"
                  />
                </div>
                <p v-if="!followsGlobalAccount" class="text-sm text-gray-500 dark:text-gray-400 sm:pb-3" data-testid="cashflow-scope-note">
                  Cashflow shows one account at a time.
                </p>
              </div>
              <div class="col-span-2 min-w-0 sm:min-w-[160px]">
                <label class="label" for="cashflow-period">Period</label>
                <BaseSelect id="cashflow-period" v-model="selected_date_preset" :searchable="false"
                  :options="[{ value: 'custom', label: 'Custom Range' }, ...monthPresetOptions]" @change="applyDateFilter" />
              </div>
              <div class="min-w-0 sm:min-w-[140px] sm:flex-1">
                <label class="label">Start Date</label>
                <BaseDatePicker
                  v-model="startDate"
                  @change="selected_date_preset = 'custom'" />
              </div>
              <div class="min-w-0 sm:min-w-[140px] sm:flex-1">
                <label class="label">End Date</label>
                <BaseDatePicker
                  v-model="endDate"
                  @change="selected_date_preset = 'custom'" />
              </div>
              <div class="col-span-2 flex gap-2">
                <button @click="applyDateFilter" class="btn-primary">
                  Apply
                </button>
                <button @click="resetDateFilter" class="btn-secondary">
                  Reset
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Cashflow Summary Cards -->
        <div v-if="cashflow" class="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-6">
          <!-- YTD Deposits / Withdrawals -->
          <div class="card card-body flex flex-col gap-4">
            <div>
              <div class="text-label">YTD Deposits</div>
              <div class="stat-value stat-value-sm mt-1 whitespace-nowrap text-green-700 dark:text-green-400">
                {{ formatSignedCurrency(cashflow.summary.ytdDeposits) }}
              </div>
            </div>
            <div>
              <div class="text-label">YTD Withdrawals</div>
              <div class="stat-value stat-value-sm mt-1 whitespace-nowrap text-red-600 dark:text-red-400">
                {{ formatSignedCurrency(-cashflow.summary.ytdWithdrawals) }}
              </div>
            </div>
          </div>
          <!-- Total Inflow / Outflow -->
          <div class="card card-body flex flex-col gap-4">
            <div>
              <div class="text-label">Total Inflow</div>
              <div class="stat-value stat-value-sm mt-1 whitespace-nowrap text-green-700 dark:text-green-400">
                {{ formatSignedCurrency(cashflow.summary.totalInflow) }}
              </div>
            </div>
            <div>
              <div class="text-label">Total Outflow</div>
              <div class="stat-value stat-value-sm mt-1 whitespace-nowrap text-red-600 dark:text-red-400">
                {{ formatSignedCurrency(-cashflow.summary.totalOutflow) }}
              </div>
            </div>
          </div>
          <!-- Current Balance -->
          <div class="card card-body order-first col-span-2 flex flex-col justify-center sm:order-none sm:col-span-1">
            <div class="text-label">Current Balance</div>
            <div class="stat-value mt-1 whitespace-nowrap" :class="balanceClass">
              {{ formatCurrency(cashflow.summary.currentBalance) }}
            </div>
            <div class="mt-1 truncate text-xs text-gray-500 dark:text-gray-400" data-testid="cashflow-balance-account">{{ cashflow.account?.accountName }}</div>
          </div>
        </div>

        <BalanceEquityCurve ref="balanceEquityCurve" />

        <PlaidReviewQueue
          :account-id="selectedAccountId"
          @changed="handlePlaidReviewChanged"
        />

        <!-- Cashflow Table -->
        <div class="card">
          <div class="card-header">
            <div class="flex items-center justify-between">
              <div class="min-w-0">
                <h3 class="heading-card">Daily Cashflow</h3>
                <p v-if="cashflow?.account" class="mt-1 truncate text-sm text-gray-500 dark:text-gray-400">{{ cashflow.account.accountName }}</p>
              </div>
              <div v-if="cashflow" class="shrink-0 text-sm text-gray-500 dark:text-gray-400">
                {{ cashflow.cashflow.length }} trading days
              </div>
            </div>
          </div>
          <div class="card-body-table">

            <div v-if="!cashflow || cashflow.cashflow.length === 0" class="text-center py-8">
              <p class="text-gray-500 dark:text-gray-400">
                {{ selectedAccountId ? 'No cashflow data available for this date range' : 'Select an account to view cashflow' }}
              </p>
            </div>

            <div v-else class="h-scroll-fade -mx-card">
              <table class="card-table min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead class="table-head">
                  <tr>
                    <th class="text-left table-th px-4 py-2">Date</th>
                    <th class="hidden text-right table-th px-4 py-2 sm:table-cell">Inflow</th>
                    <th class="hidden text-right table-th px-4 py-2 sm:table-cell">Outflow</th>
                    <th class="text-right table-th px-4 py-2">Net</th>
                    <th class="text-right table-th px-4 py-2">Balance</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                  <template v-for="row in paginatedCashflow" :key="row.date">
                    <tr
                      class="hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer"
                      :class="expandedDate === row.date ? 'bg-gray-50 dark:bg-gray-800' : ''"
                      @click="toggleDayDetail(row.date)"
                    >
                      <td class="text-sm text-gray-900 dark:text-white whitespace-nowrap px-4 py-3">
                        <button
                          type="button"
                          class="flex items-center gap-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                          :aria-expanded="expandedDate === row.date"
                          @click.stop="toggleDayDetail(row.date)"
                        >
                          <ChevronRightIcon class="h-4 w-4 text-gray-400 transition-transform" :class="{ 'rotate-90': expandedDate === row.date }" />
                          {{ formatDate(row.date) }}
                        </button>
                      </td>
                      <td class="hidden text-sm text-right text-green-700 dark:text-green-400 whitespace-nowrap px-4 py-3 sm:table-cell">
                        <span v-if="row.inflow > 0">{{ formatSignedCurrency(row.inflow) }}</span>
                        <span v-else class="text-gray-400">-</span>
                      </td>
                      <td class="hidden text-sm text-right text-red-600 dark:text-red-400 whitespace-nowrap px-4 py-3 sm:table-cell">
                        <span v-if="row.outflow > 0">{{ formatSignedCurrency(-row.outflow) }}</span>
                        <span v-else class="text-gray-400">-</span>
                      </td>
                      <td class="text-sm text-right font-medium whitespace-nowrap px-4 py-3" :class="pnlClass(row.net)">
                        {{ formatSignedCurrency(row.net) }}
                      </td>
                      <td class="text-sm text-right font-semibold text-gray-900 dark:text-white whitespace-nowrap px-4 py-3">
                        {{ formatCurrency(row.balance) }}
                      </td>
                    </tr>

                    <!-- Expanded day detail -->
                    <tr v-if="expandedDate === row.date" class="bg-gray-50 dark:bg-gray-800/40">
                      <td colspan="5" class="px-4 py-3">
                        <dl class="mb-4 grid grid-cols-2 gap-4 text-sm sm:hidden">
                          <div>
                            <dt class="text-label">Inflow</dt>
                            <dd class="mt-1 text-mono-num text-green-700 dark:text-green-400">{{ formatSignedCurrency(row.inflow) }}</dd>
                          </div>
                          <div>
                            <dt class="text-label">Outflow</dt>
                            <dd class="mt-1 text-mono-num text-red-600 dark:text-red-400">{{ formatSignedCurrency(-row.outflow) }}</dd>
                          </div>
                        </dl>
                        <div v-if="dayActivityLoading && !expandedActivity" class="py-2 text-sm text-gray-500 dark:text-gray-400">
                          Loading details…
                        </div>
                        <div v-else-if="expandedActivity">
                          <div
                            v-if="expandedActivity.trades.length === 0 && expandedActivity.transactions.length === 0"
                            class="py-2 text-sm text-gray-500 dark:text-gray-400"
                          >
                            No itemized trades or transfers recorded for this day.
                          </div>
                          <div v-else class="space-y-4">
                            <!-- Trades -->
                            <div v-if="expandedActivity.trades.length">
                              <div class="text-label mb-2">
                                Trades
                              </div>
                              <ul class="space-y-1.5">
                                <li
                                  v-for="(t, i) in expandedActivity.trades"
                                  :key="`t-${t.id}-${t.eventType}-${i}`"
                                  class="flex items-center justify-between gap-3 text-sm"
                                >
                                  <div class="flex items-center gap-2 min-w-0">
                                    <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="t.direction === 'inflow' ? 'bg-green-500' : 'bg-red-500'"></span>
                                    <span class="font-medium text-gray-900 dark:text-white">{{ t.symbol }}</span>
                                    <span class="text-gray-500 dark:text-gray-400 truncate">
                                      {{ tradeActionLabel(t) }} {{ formatQuantity(t.quantity) }} @ {{ formatCurrency(t.price) }}
                                    </span>
                                    <span v-if="t.commission" class="shrink-0 text-xs text-gray-400 dark:text-gray-500">
                                      fee {{ formatCurrency(t.commission) }}
                                    </span>
                                  </div>
                                  <div class="shrink-0 whitespace-nowrap text-right">
                                    <span :class="t.direction === 'inflow' ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'">
                                      {{ formatSignedCurrency(t.direction === 'inflow' ? t.grossAmount : -t.grossAmount) }}
                                    </span>
                                    <span
                                      v-if="t.eventType === 'exit' && t.pnl !== null"
                                      class="ml-2 text-xs"
                                      :class="pnlClass(t.pnl)"
                                    >
                                      ({{ formatSignedCurrency(t.pnl) }} P&L)
                                    </span>
                                  </div>
                                </li>
                              </ul>
                            </div>

                            <!-- Deposits & Withdrawals -->
                            <div v-if="expandedActivity.transactions.length">
                              <div class="text-label mb-2">
                                Deposits &amp; Withdrawals
                              </div>
                              <ul class="space-y-1.5">
                                <li
                                  v-for="tx in expandedActivity.transactions"
                                  :key="tx.id"
                                  class="flex items-center justify-between gap-3 text-sm"
                                >
                                  <div class="flex items-center gap-2 min-w-0">
                                    <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="tx.transactionType === 'deposit' ? 'bg-green-500' : 'bg-red-500'"></span>
                                    <span class="font-medium capitalize text-gray-900 dark:text-white">{{ tx.transactionType }}</span>
                                    <span v-if="tx.description" class="truncate text-gray-500 dark:text-gray-400">{{ tx.description }}</span>
                                    <span
                                      v-if="tx.sourceType === 'plaid'"
                                      class="badge bg-primary-100 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300"
                                    >
                                      Plaid
                                    </span>
                                  </div>
                                  <span class="shrink-0 whitespace-nowrap" :class="tx.transactionType === 'deposit' ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'">
                                    {{ formatSignedCurrency(tx.transactionType === 'deposit' ? tx.amount : -tx.amount) }}
                                  </span>
                                </li>
                              </ul>
                            </div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>

            <!-- Pagination -->
            <div v-if="cashflowTotalPages > 1" class="card-footer -mx-card flex items-center justify-between">
              <div class="text-sm text-gray-700 dark:text-gray-300">
                Showing {{ cashflowRangeStart }} to {{ cashflowRangeEnd }} of {{ reversedCashflow.length }} days
              </div>
              <div class="flex items-center space-x-2">
                <button
                  @click="goToCashflowPage(cashflowPage - 1)"
                  :disabled="cashflowPage <= 1"
                  class="btn-secondary"
                >
                  Previous
                </button>
                <span class="text-sm text-gray-500 dark:text-gray-400">
                  Page {{ cashflowPage }} of {{ cashflowTotalPages }}
                </span>
                <button
                  @click="goToCashflowPage(cashflowPage + 1)"
                  :disabled="cashflowPage >= cashflowTotalPages"
                  class="btn-secondary text-sm"
                >
                  Next
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Right Side: Account Setup Panel (1/3 width on large screens) -->
      <div class="space-y-6">
        <!-- Hidden when the server has no Plaid credentials, unless old
             connections still need to be shown or removed. -->
        <PlaidFundingPanel
          v-if="plaidStore.configured !== false || plaidStore.connections.length > 0"
          :accounts="accounts"
          @refresh="refreshPlaidConnections"
        />

        <!-- Accounts List -->
        <div class="card">
          <div class="card-header flex items-center justify-between gap-3">
            <h3 class="heading-card">Accounts</h3>
            <button @click="openAddAccountModal" class="btn-secondary btn-sm">
              Add Account
            </button>
          </div>
          <div class="card-body">
            <div v-if="accounts.length === 0" class="text-center py-4">
              <p class="text-gray-500 dark:text-gray-400">No accounts configured</p>
              <p class="text-xs text-gray-500 dark:text-gray-400 mt-1">
                Create an account to start tracking cashflow
              </p>
            </div>

            <div v-else class="space-y-3">
              <div
                v-for="account in accounts"
                :key="account.id"
                class="relative p-3 border rounded-lg transition-colors"
                :class="selectedAccountId === account.id ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20' : 'border-gray-200 hover:border-gray-400 dark:border-gray-700 dark:hover:border-gray-500'"
              >
                <div class="flex items-start justify-between">
                  <div class="flex-1 min-w-0">
                    <div class="font-medium text-gray-900 dark:text-white truncate">
                      <button
                        type="button"
                        class="link-cover"
                        :aria-pressed="selectedAccountId === account.id"
                        @click="selectAccount(account.id)"
                      >{{ account.accountName }}</button>
                      <span v-if="account.isPrimary" class="badge-neutral ml-1">Primary</span>
                    </div>
                    <div v-if="account.broker" class="text-sm text-gray-500 dark:text-gray-400">
                      {{ account.broker }}
                    </div>
                    <div class="text-sm text-gray-500 dark:text-gray-400">
                      Initial: {{ formatCurrency(account.initialBalance) }}
                    </div>
                    <div v-if="account.tradeCount > 0" class="text-xs text-gray-400 dark:text-gray-500 mt-1">
                      {{ account.tradeCount }} linked trade{{ account.tradeCount !== 1 ? 's' : '' }}
                    </div>
                  </div>
                  <div class="relative z-10 flex items-center space-x-2 ml-2">
                    <button
                      @click.stop="editAccount(account)"
                      class="btn-ghost btn-sm"
                      title="Edit account"
                    >
                      <PencilIcon class="h-4 w-4" />
                    </button>
                    <button
                      @click.stop="confirmDeleteAccount(account)"
                      class="btn-ghost btn-sm text-red-600 dark:text-red-400"
                      title="Delete account"
                    >
                      <TrashIcon class="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Transaction Entry -->
        <div class="card hidden lg:block">
          <div class="card-header">
            <h3 class="heading-card">Add Transaction</h3>
          </div>
          <div class="card-body">
            <TransactionForm
              v-model="transactionForm"
              :accounts="accounts"
              :submitting="submitting"
              @submit="submitTransaction"
            />
          </div>
        </div>

        <!-- Recent Transactions -->
        <div v-if="transactions.length > 0" class="card">
          <div class="card-body">
            <h3 class="heading-card mb-4">Recent Transactions</h3>
            <div class="space-y-2">
              <div
                v-for="tx in transactions.slice(0, 5)"
                :key="tx.id"
                class="flex items-center justify-between p-2 well"
              >
                <div>
                  <div class="text-sm font-medium" :class="tx.transactionType === 'deposit' ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'">
                    {{ formatSignedCurrency(tx.transactionType === 'deposit' ? tx.amount : -tx.amount) }}
                  </div>
                  <div class="text-xs text-gray-500 dark:text-gray-400">
                    {{ formatDate(tx.transactionDate) }}
                    <span v-if="tx.description" class="ml-1">- {{ tx.description }}</span>
                  </div>
                  <div v-if="tx.sourceType === 'plaid'" class="mt-1 text-xs uppercase tracking-wide text-primary-700 dark:text-primary-400">
                    Imported from Plaid
                  </div>
                </div>
                <button
                  @click="removeTransaction(tx.id)"
                  class="text-gray-400 hover:text-red-600"
                  title="Delete transaction"
                >
                  <XMarkIcon class="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <BaseModal v-model="showTransactionModal" title="Add transaction">
      <TransactionForm
        v-model="transactionForm"
        :accounts="accounts"
        :submitting="submitting"
        @submit="submitTransaction"
      />
    </BaseModal>

    <!-- Account Modal -->
    <AccountModal
      v-if="showAccountModal"
      :account="editingAccount"
      @close="closeAccountModal"
      @save="saveAccount"
    />
  </div>
</template>

<script setup>
import { ChevronRightIcon, PencilIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { pnlClass } from '@/utils/metricTone'
import { resolveDatePreset, monthPresetOptions } from '@/utils/datePresets'
import { ref, computed, watch, onMounted } from 'vue'
import { useAccountsStore } from '@/stores/accounts'
import { useTradesStore } from '@/stores/trades'
import { usePlaidFundingStore } from '@/stores/plaidFunding'
import { useNotification } from '@/composables/useNotification'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import AccountModal from '@/components/accounts/AccountModal.vue'
import BaseModal from '@/components/common/BaseModal.vue'
import TransactionForm from '@/components/cashflow/TransactionForm.vue'
import BalanceEquityCurve from '@/components/cashflow/BalanceEquityCurve.vue'
import PlaidFundingPanel from '@/components/accounts/PlaidFundingPanel.vue'
import PlaidReviewQueue from '@/components/accounts/PlaidReviewQueue.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatQuantity } from '@/utils/formatters'

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()

const store = useAccountsStore()
const tradesStore = useTradesStore()
const plaidStore = usePlaidFundingStore()
const { showSuccess, showError, showWarning, showDangerConfirmation } = useNotification()
const { selectedAccount, setAccount, clearAccount, fetchAccounts: refreshGlobalAccounts } = useGlobalAccountFilter()

// State
const selectedAccountId = ref('')
const balanceEquityCurve = ref(null)
const showAccountModal = ref(false)
const showTransactionModal = ref(false)
const editingAccount = ref(null)
const submitting = ref(false)

// Date filter state
const selected_date_preset = ref('custom')
const startDate = ref('')
const endDate = ref('')

const transactionForm = ref({
  accountId: '',
  type: 'deposit',
  amount: '',
  date: new Date().toISOString().split('T')[0],
  description: ''
})

// Computed
const loading = computed(() => store.loading)
const accounts = computed(() => store.accounts)
const hasAccounts = computed(() => store.hasAccounts)
const cashflow = computed(() => store.cashflow)
const transactions = computed(() => store.transactions)

const reversedCashflow = computed(() =>
  cashflow.value?.cashflow ? [...cashflow.value.cashflow].reverse() : []
)

// Client-side pagination for the daily cashflow table. The running balance is
// computed server-side across every row, so we paginate the full ordered list
// rather than re-fetching per page.
const CASHFLOW_PAGE_SIZE = 25
const cashflowPage = ref(1)

const cashflowTotalPages = computed(() =>
  Math.max(1, Math.ceil(reversedCashflow.value.length / CASHFLOW_PAGE_SIZE))
)

const paginatedCashflow = computed(() => {
  const start = (cashflowPage.value - 1) * CASHFLOW_PAGE_SIZE
  return reversedCashflow.value.slice(start, start + CASHFLOW_PAGE_SIZE)
})

const cashflowRangeStart = computed(() =>
  reversedCashflow.value.length === 0 ? 0 : (cashflowPage.value - 1) * CASHFLOW_PAGE_SIZE + 1
)
const cashflowRangeEnd = computed(() =>
  Math.min(cashflowPage.value * CASHFLOW_PAGE_SIZE, reversedCashflow.value.length)
)

function goToCashflowPage(page) {
  if (page >= 1 && page <= cashflowTotalPages.value) {
    cashflowPage.value = page
  }
}

// Day drill-down: lazy-load the trades/transactions behind a single day's
// inflow/outflow when a row is expanded, cached by date string.
const expandedDate = ref(null)
const dayActivityCache = ref({})
const dayActivityLoading = ref(false)

const expandedActivity = computed(() =>
  expandedDate.value ? dayActivityCache.value[expandedDate.value] || null : null
)

async function toggleDayDetail(date) {
  if (expandedDate.value === date) {
    expandedDate.value = null
    return
  }

  expandedDate.value = date
  if (dayActivityCache.value[date] || !selectedAccountId.value) return

  dayActivityLoading.value = true
  try {
    const data = await store.fetchDayActivity(selectedAccountId.value, date)
    dayActivityCache.value = { ...dayActivityCache.value, [date]: data }
  } catch (err) {
    showError('Error', 'Failed to load day details')
    expandedDate.value = null
  } finally {
    dayActivityLoading.value = false
  }
}

// "Buy" / "Sell short" / "Sell" / "Buy to cover" depending on side + event.
function tradeActionLabel(t) {
  const isLong = t.side === 'long' || t.side === 'buy'
  if (t.eventType === 'entry') return isLong ? 'Buy' : 'Sell short'
  return isLong ? 'Sell' : 'Buy to cover'
}

// Reset to the first page whenever the dataset changes (account switch, date
// range change, refresh) so the view never lands on an out-of-range page, and
// drop any cached day detail since it belongs to the previous dataset.
watch(reversedCashflow, () => {
  cashflowPage.value = 1
  expandedDate.value = null
  dayActivityCache.value = {}
})

const balanceClass = computed(() => {
  if (!cashflow.value) return 'text-gray-900 dark:text-white'
  const diff = cashflow.value.summary.currentBalance - cashflow.value.summary.initialBalance
  return pnlClass(diff)
})

// Methods

function formatDate(dateStr) {
  if (!dateStr) return ''
  // Handle various date formats
  let date
  if (typeof dateStr === 'string') {
    // If it's already a full ISO string, parse directly
    if (dateStr.includes('T')) {
      date = new Date(dateStr)
    } else {
      // Assume YYYY-MM-DD format
      date = new Date(dateStr + 'T00:00:00')
    }
  } else if (dateStr instanceof Date) {
    date = dateStr
  } else {
    return String(dateStr)
  }

  if (isNaN(date.getTime())) {
    return String(dateStr) // Return original if parsing failed
  }

  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

/**
 * Smart redaction for account identifiers
 * Only redacts strings that look like actual account numbers (mostly digits)
 * Does NOT redact descriptive text like "Margin +", "Trading Account", "Cash", etc.
 */
function redactAccountId(accountId) {
  if (!accountId) return null
  const str = String(accountId).trim()

  // Don't redact short strings
  if (str.length <= 4) return str

  // Check if this looks like an actual account number
  // Account numbers are typically: mostly digits, may have dashes/dots/spaces as separators
  // Examples to redact: "12345678", "1234-5678", "U1234567", "DU123456"
  // Examples to NOT redact: "Margin +", "Trading Account", "Cash", "Individual"

  // Remove common separators to count digits
  const withoutSeparators = str.replace(/[-.\s]/g, '')
  const digitCount = (withoutSeparators.match(/\d/g) || []).length
  const letterCount = (withoutSeparators.match(/[a-zA-Z]/g) || []).length
  const totalAlphanumeric = digitCount + letterCount

  // Consider it an account number if:
  // 1. More than 50% digits, OR
  // 2. Starts with 1-2 letters followed by mostly digits (like "U1234567" or "DU123456")
  const isAccountNumber = totalAlphanumeric > 0 && (
    (digitCount / totalAlphanumeric) > 0.5 ||
    /^[A-Za-z]{1,2}\d{4,}/.test(withoutSeparators)
  )

  if (isAccountNumber) {
    return '****' + str.slice(-4)
  }

  // Not an account number - return as-is (e.g., "Margin +", "Trading Account")
  return str
}

// The filter in the sidebar holds an account's identifier, or its name when it
// has none. See getAccountFilterValue in useGlobalAccountFilter.
const globalValueOf = (account) => (account?.accountIdentifier || account?.accountName || '').trim() || null

const currentAccount = computed(() => accounts.value.find(a => a.id === selectedAccountId.value) || null)
const followsGlobalAccount = computed(() =>
  Boolean(selectedAccount.value) && globalValueOf(currentAccount.value) === selectedAccount.value
)

function accountFromGlobalFilter() {
  if (!selectedAccount.value) return null
  return accounts.value.find(a => globalValueOf(a) === selectedAccount.value) || null
}

function selectAccount(accountId) {
  if (accountId === selectedAccountId.value) return
  selectedAccountId.value = accountId
  loadCashflow()

  // With one account chosen for the whole app, picking another here moves that
  // too, so the sidebar and this page never name different accounts. "All
  // Accounts" is left alone.
  const globalValue = globalValueOf(currentAccount.value)
  if (selectedAccount.value && globalValue) setAccount(globalValue)
}

watch(selectedAccount, () => {
  const account = accountFromGlobalFilter()
  if (!account || account.id === selectedAccountId.value) return
  selectedAccountId.value = account.id
  loadCashflow()
})

function applyDateFilter() {
  loadCashflow()
}

function resetDateFilter() {
  selected_date_preset.value = 'custom'
  startDate.value = ''
  endDate.value = ''
  loadCashflow()
}

async function loadCashflow() {
  if (selected_date_preset.value !== 'custom') {
    const range = resolveDatePreset(selected_date_preset.value)
    startDate.value = range.start_date
    endDate.value = range.end_date
  }
  if (!selectedAccountId.value) {
    await plaidStore.fetchReviewQueue('')
    return
  }

  try {
    const options = {}
    if (startDate.value) options.startDate = startDate.value
    if (endDate.value) options.endDate = endDate.value

    await store.fetchCashflow(selectedAccountId.value, options)
    await store.fetchTransactions(selectedAccountId.value, options)
    await plaidStore.fetchReviewQueue(selectedAccountId.value)
    // Update transaction form to use selected account
    transactionForm.value.accountId = selectedAccountId.value
  } catch (error) {
    showError('Error', 'Failed to load cashflow data')
  }
}

function openAddAccountModal() {
  editingAccount.value = null
  showAccountModal.value = true
}

function editAccount(account) {
  editingAccount.value = account
  showAccountModal.value = true
}

function closeAccountModal() {
  showAccountModal.value = false
  editingAccount.value = null
}

async function saveAccount(accountData) {
  try {
    if (editingAccount.value) {
      await store.updateAccount(editingAccount.value.id, accountData)
      showSuccess('Success', 'Account updated successfully')
    } else {
      await store.createAccount(accountData)
      showSuccess('Success', 'Account created successfully')
    }
    closeAccountModal()

    // If this is the first account, auto-select it
    if (accounts.value.length === 1) {
      selectedAccountId.value = accounts.value[0].id
      await loadCashflow()
    }
  } catch (error) {
    showError('Error', error.message || 'Failed to save account')
  }
}

function confirmDeleteAccount(account) {
  showDangerConfirmation(
    'Delete Account',
    `Are you sure you want to delete "${account.accountName}"? The account configuration and cashflow transactions will be removed. Investment holdings will remain.`,
    async (deleteTrades) => {
      let result
      try {
        result = await store.deleteAccount(account.id, { delete_trades: deleteTrades })
      } catch (error) {
        showError('Error', 'Failed to delete account')
        return false
      }

      // Deletion succeeded from here on; refresh failures are non-fatal.
      showSuccess('Success', 'Account deleted successfully')

      const wasSelected = selectedAccountId.value === account.id
      if (wasSelected) {
        selectedAccountId.value = ''
        store.clearCashflow()
      }
      if (selectedAccount.value === account.accountIdentifier) {
        clearAccount()
      }

      try {
        await refreshAfterAccountDelete(account, {
          wasSelected,
          accountRefreshFailed: result?.refreshFailed === true
        })
      } catch (error) {
        console.error('Failed to refresh after account deletion:', error)
        offerDataRefresh(account, wasSelected)
      }

      return true
    },
    {
      checkboxLabel: account.accountIdentifier
        ? 'Also permanently delete all trades associated with this account.'
        : null,
      asyncConfirmation: true,
      pendingText: 'Deleting...'
    }
  )
}

async function refreshAfterAccountDelete(account, { wasSelected = false, accountRefreshFailed = false } = {}) {
  const tasks = [
    refreshGlobalAccounts({ force: true }),
    tradesStore.fetchTrades(),
    tradesStore.fetchAnalytics()
  ]
  if (wasSelected) {
    tasks.push(plaidStore.fetchReviewQueue(''))
  }

  const results = await Promise.allSettled(tasks)
  if (accountRefreshFailed || results.some(result => result.status === 'rejected')) {
    offerDataRefresh(account, wasSelected)
  }
}

function offerDataRefresh(account, wasSelected = false) {
  showWarning('Account deleted', 'Some related data could not be refreshed.', {
    actions: [
      {
        label: 'Refresh',
        style: 'primary',
        onClick: () => {
          refreshAfterAccountDelete(account, { wasSelected }).catch(() => offerDataRefresh(account, wasSelected))
        }
      }
    ]
  })
}

async function submitTransaction() {
  if (!transactionForm.value.accountId || !transactionForm.value.amount) return

  submitting.value = true

  try {
    await store.addTransaction(transactionForm.value.accountId, {
      transactionType: transactionForm.value.type,
      amount: parseFloat(transactionForm.value.amount),
      transactionDate: transactionForm.value.date,
      description: transactionForm.value.description
    })

    showSuccess('Success', 'Transaction added successfully')
    showTransactionModal.value = false

    // Reset form (keep account selected)
    transactionForm.value = {
      accountId: transactionForm.value.accountId,
      type: 'deposit',
      amount: '',
      date: new Date().toISOString().split('T')[0],
      description: ''
    }

    // Reload cashflow if same account is selected
    if (transactionForm.value.accountId === selectedAccountId.value) {
      await loadCashflow()
    }
  } catch (error) {
    showError('Error', 'Failed to add transaction')
  } finally {
    submitting.value = false
  }
}

async function removeTransaction(transactionId) {
  try {
    await store.deleteTransaction(transactionId)
    showSuccess('Success', 'Transaction deleted')
    await loadCashflow()
  } catch (error) {
    showError('Error', 'Failed to delete transaction')
  }
}

async function refreshPlaidConnections() {
  await Promise.all([
    store.fetchAccounts({ force: true }),
    plaidStore.fetchConnections()
  ])

  balanceEquityCurve.value?.refresh()

  if (selectedAccountId.value) {
    await loadCashflow()
  }
}

async function handlePlaidReviewChanged() {
  await loadCashflow()
}

// Lifecycle
onMounted(async () => {
  await Promise.all([
    store.fetchAccounts(),
    plaidStore.fetchConnections()
  ])

  // The account chosen for the whole app wins, then the primary, then the first.
  const account = accountFromGlobalFilter() || store.primaryAccount || accounts.value[0]
  if (account) {
    selectedAccountId.value = account.id
    transactionForm.value.accountId = account.id
    await loadCashflow()
  }
})
</script>
