import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '@/services/api'

export const useBrokerSyncStore = defineStore('brokerSync', () => {
  // State
  const connections = ref([])
  const syncLogs = ref([])
  const history_has_more = ref(false)
  const loading = ref(false)
  const syncing = ref({}) // Track syncing state per connection ID
  const error = ref(null)
  // Pro-tier access status for broker sync (set from the connections response).
  // { isPro, billingEnabled, canCreate, canSync, inGracePeriod, graceEndsAt }
  const access = ref(null)
  // OAuth integrations configured on this server, e.g. { tradovate: { configured: true } }
  const providers = ref({})
  // Key-based brokers/exchanges the server can connect (descriptor list from
  // the backend registry: display name, credential fields, environments).
  const credentialProviders = ref([])

  // Getters
  const hasConnections = computed(() => connections.value.length > 0)

  const activeConnections = computed(() =>
    connections.value.filter(c => c.connectionStatus === 'active')
  )

  const ibkrConnections = computed(() =>
    connections.value.filter(c => c.brokerType === 'ibkr')
  )

  const schwabConnection = computed(() =>
    connections.value.find(c => c.brokerType === 'schwab')
  )

  const trading212Connections = computed(() =>
    connections.value.filter(c => c.brokerType === 'trading212')
  )

  const isConnectionSyncing = (connectionId) => {
    return syncing.value[connectionId] === true
  }

  // Actions
  async function fetchConnections() {
    loading.value = true
    error.value = null

    try {
      const response = await api.get('/broker-sync/connections')
      connections.value = response.data.data || []
      access.value = response.data.access || null
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to fetch connections:', err)
      error.value = err.response?.data?.error || 'Failed to fetch connections'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function addIBKRConnection(credentials) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/broker-sync/connections/ibkr', {
        flexToken: credentials.flexToken,
        flexQueryId: credentials.flexQueryId,
        accountLabel: credentials.accountLabel || '',
        autoSyncEnabled: credentials.autoSyncEnabled || false,
        syncFrequency: credentials.syncFrequency || 'daily',
        syncTime: credentials.syncTime || '06:00:00',
        syncStartDate: credentials.syncStartDate || null
      })

      // Refresh connections list
      await fetchConnections()

      return response.data.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to add IBKR connection:', err)
      error.value = err.response?.data?.error || 'Failed to add IBKR connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function initSchwabOAuth() {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/broker-sync/connections/schwab/init')

      // Return the auth URL to redirect the user
      return response.data.authUrl
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to init Schwab OAuth:', err)
      error.value = err.response?.data?.error || 'Failed to initiate Schwab connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function addTrading212Connection(connection) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/broker-sync/connections/trading212', connection)
      await fetchConnections()
      return response.data.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to add Trading 212 connection:', err)
      error.value = err.response?.data?.error || 'Failed to add Trading 212 connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function addCredentialConnection(brokerType, connection) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post(`/broker-sync/connections/credential/${encodeURIComponent(brokerType)}`, connection)
      await fetchConnections()
      return response.data.data
    } catch (err) {
      console.error(`[BROKER-SYNC] Failed to add ${brokerType} connection:`, err)
      error.value = err.response?.data?.error || 'Failed to add connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function fetchProviders() {
    try {
      const response = await api.get('/broker-sync/providers')
      providers.value = response.data?.providers || {}
      credentialProviders.value = Array.isArray(response.data?.credential_providers)
        ? response.data.credential_providers
        : []
    } catch (err) {
      console.warn('[BROKER-SYNC] Failed to load broker providers:', err)
      providers.value = {}
      credentialProviders.value = []
    }
    return providers.value
  }

  async function initBrokerOAuth(broker, options = {}) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post(`/broker-sync/connections/${broker}/init`, options)
      return response.data.authUrl
    } catch (err) {
      console.error(`[BROKER-SYNC] Failed to init ${broker} OAuth:`, err)
      error.value = err.response?.data?.error || `Failed to initiate ${broker} connection`
      throw err
    } finally {
      loading.value = false
    }
  }

  async function updateConnection(connectionId, updates) {
    loading.value = true
    error.value = null

    try {
      const response = await api.put(`/broker-sync/connections/${connectionId}`, updates)

      // Update local state
      const index = connections.value.findIndex(c => c.id === connectionId)
      if (index !== -1) {
        connections.value[index] = response.data.data
      }

      return response.data.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to update connection:', err)
      error.value = err.response?.data?.error || 'Failed to update connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function fetchConnectionAccounts(connectionId) {
    try {
      const response = await api.get(`/broker-sync/connections/${connectionId}/accounts`)
      return response.data.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to fetch connection accounts:', err)
      throw err
    }
  }

  async function deleteConnection(connectionId) {
    loading.value = true
    error.value = null

    try {
      await api.delete(`/broker-sync/connections/${connectionId}`)

      // Remove from local state
      connections.value = connections.value.filter(c => c.id !== connectionId)
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to delete connection:', err)
      error.value = err.response?.data?.error || 'Failed to delete connection'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function triggerSync(connectionId, options = {}) {
    syncing.value[connectionId] = true
    error.value = null

    try {
      const response = await api.post(`/broker-sync/connections/${connectionId}/sync`, {
        startDate: options.startDate,
        endDate: options.endDate,
        ...(options.report_type ? { report_type: options.report_type } : {})
      })

      return response.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to trigger sync:', err)
      error.value = err.response?.data?.error || 'Failed to start sync'
      throw err
    } finally {
      syncing.value[connectionId] = false
    }
  }

  async function testConnection(connectionId) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post(`/broker-sync/connections/${connectionId}/test`)

      // Refresh connection to get updated status
      await fetchConnections()

      return response.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to test connection:', err)
      error.value = err.response?.data?.error || 'Connection test failed'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function fetchSyncLogs(connectionId = null, limit = 20, options = {}) {
    loading.value = true
    error.value = null

    try {
      let response
      if (connectionId) {
        response = await api.get(`/broker-sync/connections/${connectionId}/logs`, {
          params: { limit, ...(options.group_by ? { group_by: options.group_by, offset: options.offset || 0 } : {}) }
        })
      } else {
        response = await api.get('/broker-sync/logs', {
          params: { limit, ...(options.group_by ? { group_by: options.group_by, offset: options.offset || 0 } : {}) }
        })
      }

      const rows = response.data.data || []
      syncLogs.value = options.append ? [...new Map([...syncLogs.value, ...rows].map(row => [row.id, row])).values()] : rows
      history_has_more.value = response.data.has_more === true
      return syncLogs.value
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to fetch sync logs:', err)
      error.value = err.response?.data?.error || 'Failed to fetch sync logs'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function getSyncStatus(syncId) {
    try {
      const response = await api.get(`/broker-sync/sync/${syncId}/status`)
      return response.data.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to get sync status:', err)
      throw err
    }
  }

  async function deleteBrokerTrades(connectionId) {
    loading.value = true
    error.value = null

    try {
      const response = await api.delete(`/broker-sync/connections/${connectionId}/trades`)
      return response.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to delete broker trades:', err)
      error.value = err.response?.data?.error || 'Failed to delete trades'
      throw err
    } finally {
      loading.value = false
    }
  }

  async function submitManualReviewDecisions(decisions) {
    loading.value = true
    error.value = null

    try {
      const response = await api.post('/trades/import/manual-review', { decisions })
      return response.data
    } catch (err) {
      console.error('[BROKER-SYNC] Failed to submit manual review decisions:', err)
      error.value = err.response?.data?.error || 'Failed to save review decisions'
      throw err
    } finally {
      loading.value = false
    }
  }

  function clearError() {
    error.value = null
  }

  function reset() {
    connections.value = []
    syncLogs.value = []
    history_has_more.value = false
    loading.value = false
    syncing.value = {}
    error.value = null
    access.value = null
  }

  return {
    // State
    connections,
    syncLogs,
    history_has_more,
    loading,
    syncing,
    error,
    access,

    // Getters
    hasConnections,
    activeConnections,
    ibkrConnections,
    schwabConnection,
    trading212Connections,
    isConnectionSyncing,

    // Actions
    fetchConnections,
    addIBKRConnection,
    addTrading212Connection,
    addCredentialConnection,
    credentialProviders,
    initSchwabOAuth,
    initBrokerOAuth,
    fetchProviders,
    providers,
    updateConnection,
    fetchConnectionAccounts,
    deleteConnection,
    deleteBrokerTrades,
    triggerSync,
    submitManualReviewDecisions,
    testConnection,
    fetchSyncLogs,
    getSyncStatus,
    clearError,
    reset
  }
})
