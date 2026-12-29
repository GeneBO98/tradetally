/**
 * Accounts Store
 * State management for brokerage accounts and cashflow
 * GitHub Issue: #135
 */

import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '@/services/api'

export const useAccountsStore = defineStore('accounts', () => {
  // State
  const accounts = ref([])
  const currentAccount = ref(null)
  const cashflow = ref(null)
  const transactions = ref([])
  const unlinkedIdentifiers = ref([])
  const loading = ref(false)
  const cashflowLoading = ref(false)
  const error = ref(null)

  // Getters
  const primaryAccount = computed(() =>
    accounts.value.find(a => a.isPrimary)
  )

  const hasAccounts = computed(() => accounts.value.length > 0)

  const accountCount = computed(() => accounts.value.length)

  const currentBalance = computed(() =>
    cashflow.value?.summary?.currentBalance || 0
  )

  const totalInflow = computed(() =>
    cashflow.value?.summary?.totalInflow || 0
  )

  const totalOutflow = computed(() =>
    cashflow.value?.summary?.totalOutflow || 0
  )

  // ========================================
  // ACCOUNTS
  // ========================================

  // In-flight request de-duplication + short-lived freshness guard so that
  // multiple components mounting on the same page trigger at most one
  // GET /accounts network call.
  const FETCH_FRESHNESS_MS = 30 * 1000
  let pendingFetch = null
  let lastFetchedAt = 0

  async function fetchAccounts(options = {}) {
    const force = options.force === true

    // Concurrent callers share the same in-flight request
    if (pendingFetch) {
      return pendingFetch
    }

    // Skip refetch when data is fresh (unless forced)
    if (!force && lastFetchedAt && Date.now() - lastFetchedAt < FETCH_FRESHNESS_MS) {
      return accounts.value
    }

    loading.value = true
    error.value = null

    pendingFetch = (async () => {
      try {
        const response = await api.get('/accounts')
        accounts.value = response.data.data || []
        lastFetchedAt = Date.now()
        return accounts.value
      } catch (err) {
        error.value = err.response?.data?.message || 'Failed to fetch accounts'
        throw err
      } finally {
        loading.value = false
        pendingFetch = null
      }
    })()

    return pendingFetch
  }

  // Mark cached accounts stale so the next fetchAccounts() hits the network
  function invalidateAccounts() {
    lastFetchedAt = 0
  }

  async function fetchAccount(accountId) {
    try {
      const response = await api.get(`/accounts/${accountId}`)
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to fetch account'
      throw err
    }
  }

  async function fetchPrimaryAccount() {
    try {
      const response = await api.get('/accounts/primary')
      return response.data.data
    } catch (err) {
      console.error('Failed to fetch primary account:', err)
      return null
    }
  }

  async function fetchUnlinkedIdentifiers() {
    try {
      const response = await api.get('/accounts/unlinked-identifiers')
      unlinkedIdentifiers.value = response.data.data || []
      return unlinkedIdentifiers.value
    } catch (err) {
      console.error('Failed to fetch unlinked identifiers:', err)
      return []
    }
  }

  async function createAccount(accountData) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/accounts', accountData)
      await fetchAccounts({ force: true })
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to create account'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function updateAccount(accountId, updates) {
    loading.value = true
    error.value = null

    try {
      const response = await api.put(`/accounts/${accountId}`, updates)
      await fetchAccounts({ force: true })
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to update account'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function deleteAccount(accountId, options = {}) {
    loading.value = true
    error.value = null

    try {
      await api.delete(`/accounts/${accountId}`, {
        data: {
          delete_trades: options.delete_trades === true
        }
      })
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to delete account'
      throw err
    } finally {
      loading.value = false
    }

    // The delete succeeded. Clear stale local state and refresh the account
    // list, but a refresh failure must never be reported as a delete failure.
    if (currentAccount.value?.id === accountId) {
      currentAccount.value = null
      cashflow.value = null
    }

    let refreshFailed = false
    try {
      await fetchAccounts({ force: true })
    } catch (err) {
      refreshFailed = true
      error.value = null
      console.error('Account deleted, but refreshing the account list failed:', err)
    }

    return { refreshFailed }
  }

  // ========================================
  // CASHFLOW
  // ========================================

  // Only the latest request may fill the page: switching accounts quickly must
  // not leave one account's figures under another's name.
  let cashflowRequest = 0
  let transactionsRequest = 0

  async function fetchCashflow(accountId, options = {}) {
    const request = ++cashflowRequest
    cashflowLoading.value = true
    error.value = null

    try {
      const response = await api.get(`/accounts/${accountId}/cashflow`, {
        params: options
      })
      if (request !== cashflowRequest) return null
      cashflow.value = response.data.data
      currentAccount.value = response.data.data?.account
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to fetch cashflow'
      throw err
    } finally {
      if (request === cashflowRequest) cashflowLoading.value = false
    }
  }

  function clearCashflow() {
    cashflowRequest++
    cashflowLoading.value = false
    cashflow.value = null
    currentAccount.value = null
  }

  async function fetchDayActivity(accountId, date) {
    const response = await api.get(`/accounts/${accountId}/cashflow/day`, {
      params: { date }
    })
    return response.data.data
  }

  // ========================================
  // TRANSACTIONS
  // ========================================

  async function fetchTransactions(accountId, options = {}) {
    const request = ++transactionsRequest
    try {
      const response = await api.get(`/accounts/${accountId}/transactions`, {
        params: options
      })
      if (request !== transactionsRequest) return transactions.value
      transactions.value = response.data.data || []
      return transactions.value
    } catch (err) {
      console.error('Failed to fetch transactions:', err)
      throw err
    }
  }

  async function addTransaction(accountId, transactionData) {
    try {
      const response = await api.post(`/accounts/${accountId}/transactions`, transactionData)
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to add transaction'
      throw err
    }
  }

  async function updateTransaction(transactionId, updates) {
    try {
      const response = await api.put(`/accounts/transactions/${transactionId}`, updates)
      return response.data.data
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to update transaction'
      throw err
    }
  }

  async function deleteTransaction(transactionId) {
    try {
      await api.delete(`/accounts/transactions/${transactionId}`)
    } catch (err) {
      error.value = err.response?.data?.message || 'Failed to delete transaction'
      throw err
    }
  }

  // ========================================
  // RESET
  // ========================================

  function $reset() {
    lastFetchedAt = 0
    accounts.value = []
    currentAccount.value = null
    cashflow.value = null
    transactions.value = []
    unlinkedIdentifiers.value = []
    loading.value = false
    cashflowLoading.value = false
    error.value = null
  }

  return {
    // State
    accounts,
    currentAccount,
    cashflow,
    transactions,
    unlinkedIdentifiers,
    loading,
    cashflowLoading,
    error,

    // Getters
    primaryAccount,
    hasAccounts,
    accountCount,
    currentBalance,
    totalInflow,
    totalOutflow,

    // Actions - Accounts
    fetchAccounts,
    invalidateAccounts,
    fetchAccount,
    fetchPrimaryAccount,
    fetchUnlinkedIdentifiers,
    createAccount,
    updateAccount,
    deleteAccount,

    // Actions - Cashflow
    fetchCashflow,
    fetchDayActivity,
    clearCashflow,

    // Actions - Transactions
    fetchTransactions,
    addTransaction,
    updateTransaction,
    deleteTransaction,

    // Reset
    $reset
  }
})
