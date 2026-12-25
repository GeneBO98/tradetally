<template>
  <div class="card">
    <div class="card-body">
      <div class="flex items-start justify-between">
        <div class="flex items-center space-x-4">
          <!-- Broker Logo -->
          <div
            class="flex-shrink-0 w-12 h-12 rounded-lg flex items-center justify-center"
            :class="brokerStyles.bgClass"
          >
            <span :class="brokerStyles.textClass" class="font-bold text-lg">
              {{ brokerStyles.abbrev }}
            </span>
          </div>

          <div>
            <h4 class="heading-card">
              {{ brokerStyles.name }}
              <span v-if="connection.accountLabel" class="text-sm font-normal text-gray-500 dark:text-gray-400">
                - {{ connection.accountLabel }}
              </span>
            </h4>
            <p v-if="connection.brokerType === 'oanda'" class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ connection.externalAccountId }}</p>
            <div class="flex items-center space-x-2 mt-1">
              <span
                class="badge"
                :class="statusClass"
              >
                {{ connection.connectionStatus }}
              </span>
              <span v-if="connection.autoSyncEnabled" class="text-xs text-gray-500 dark:text-gray-400">
                Auto-sync {{ connection.syncFrequency }}
              </span>
            </div>
          </div>
        </div>

        <!-- Actions Menu -->
        <div class="relative" ref="menuRef">
          <button
            @click="showMenu = !showMenu"
            class="btn-icon p-2"
          >
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 20 20">
              <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z" />
            </svg>
          </button>

          <div
            v-if="showMenu"
            class="absolute right-0 mt-2 w-48 dropdown-menu rounded-lg z-10"
          >
            <button
              @click="emit('settings', connection); showMenu = false"
              class="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 first:rounded-t-lg"
            >
              Settings
            </button>
            <button
              v-if="(['schwab', 'ibkr', 'tradestation', 'tradovate', 'alpaca', 'webull'].includes(connection.brokerType) && connection.connectionStatus === 'expired') || ['oanda', 'tradezero'].includes(connection.brokerType)"
              @click="emit('reconnect', connection); showMenu = false"
              class="menu-item"
            >
              Reconnect {{ brokerStyles.name }}
            </button>
            <button v-if="connection.brokerType === 'ibkr' && connection.ibkr_trade_confirmation_query_id"
              @click="emit('sync', connection, 'trade_confirmation'); showMenu = false" :disabled="syncing || syncDisabled || connection.connectionStatus !== 'active'" class="menu-item">
              Sync today's fills
            </button>
            <button
              @click="emit('test', connection); showMenu = false"
              class="menu-item"
            >
              Test Connection
            </button>
            <button
              @click="emit('deleteTrades', connection); showMenu = false"
              class="w-full px-4 py-2 text-left text-sm text-yellow-600 dark:text-yellow-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            >
              Delete All Trades
            </button>
            <button
              @click="emit('delete', connection); showMenu = false"
              class="w-full px-4 py-2 text-left text-sm text-red-600 dark:text-red-400 hover:bg-gray-100 dark:hover:bg-gray-700 last:rounded-b-lg"
            >
              Disconnect
            </button>
          </div>
        </div>
      </div>

      <div v-if="connection.ibkr_trade_confirmation_query_id" class="mt-3 text-sm text-gray-500 dark:text-gray-400">
        <p>{{ connection.autoSyncEnabled ? `Same-day fills checked every ${formatConfirmationInterval(connection.ibkr_confirmation_interval_minutes ?? 15)}` : 'Same-day fills available with manual sync' }}</p>
        <p v-if="connection.ibkr_last_confirmation_sync_at">Confirmations last synced: {{ formatDate(connection.ibkr_last_confirmation_sync_at) }}</p>
        <p v-if="connection.brokerMetadata?.ibkr_confirmation?.error" class="mt-2 text-primary-700 dark:text-primary-300" role="status">
          Confirmation sync: {{ connection.brokerMetadata.ibkr_confirmation.error }}
          <span v-if="connection.brokerMetadata.ibkr_confirmation.suspended">Update the optional Query ID in Settings to resume. Activity syncing is separate.</span>
        </p>
      </div>
      <!-- Last Sync Info -->
      <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
        <div class="flex items-center justify-between text-sm">
          <div class="text-gray-500 dark:text-gray-400">
            <template v-if="connection.lastSyncAt">
              Last synced: {{ formatDate(connection.lastSyncAt) }}
              <span v-if="connection.lastSyncTradesImported" class="text-green-700 dark:text-green-400">
                ({{ connection.lastSyncTradesImported }} imported)
              </span>
            </template>
            <template v-else>
              Never synced
            </template>
          </div>

          <button
            @click="connection.connectionStatus === 'expired' ? emit('reconnect', connection) : emit('sync', connection)"
            :disabled="syncing || syncDisabled"
            :title="syncDisabled ? 'Broker sync is a Pro feature' : ''"
            class="btn-primary btn-sm"
          >
            <span v-if="syncing" class="flex items-center">
              <div class="spinner spinner-xs spinner-light mr-2"></div>
              Syncing...
            </span>
            <span v-else>{{ connection.connectionStatus === 'expired' ? 'Reconnect' : 'Sync Now' }}</span>
          </button>
        </div>

        <!-- Error Message -->
        <div
          v-if="connection.lastErrorMessage && ['error', 'expired'].includes(connection.connectionStatus)"
          class="callout-danger mt-2"
        >
          {{ connection.lastErrorMessage }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { formatConfirmationInterval } from '@/utils/ibkrConfirmationInterval'
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useBrokerSyncStore } from '@/stores/brokerSync'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { CREDENTIAL_BROKER_NAMES } from '@/constants/credentialBrokers'

const props = defineProps({
  connection: {
    type: Object,
    required: true
  },
  // Disable the Sync button when broker sync isn't available (free tier, post-grace)
  syncDisabled: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['sync', 'reconnect', 'test', 'settings', 'delete', 'deleteTrades'])

const store = useBrokerSyncStore()
const { formatDateTime: formatDateTimeTz } = useUserTimezone()
const showMenu = ref(false)
const menuRef = ref(null)

const syncing = computed(() => store.isConnectionSyncing(props.connection.id))

const brokerStyles = computed(() => {
  switch (props.connection.brokerType) {
    case 'ibkr':
      return {
        name: 'Interactive Brokers',
        abbrev: 'IB',
        bgClass: 'bg-red-100 dark:bg-red-900/30',
        textClass: 'text-red-600 dark:text-red-400'
      }
    case 'schwab':
      return {
        name: 'Charles Schwab',
        abbrev: 'CS',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'tradestation':
      return {
        name: 'TradeStation',
        abbrev: 'TS',
        bgClass: 'bg-green-100 dark:bg-green-900/30',
        textClass: 'text-green-700 dark:text-green-400'
      }
    case 'alpaca':
      return {
        name: props.connection.brokerEnvironment === 'paper' ? 'Alpaca Paper' : 'Alpaca Live',
        abbrev: props.connection.brokerEnvironment === 'paper' ? 'AP' : 'AL',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'webull':
      return {
        name: 'Webull',
        abbrev: 'WB',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'tradovate':
      return {
        name: props.connection.brokerEnvironment === 'demo' ? 'Tradovate Demo' : 'Tradovate',
        abbrev: 'TV',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'oanda':
      return {
        name: props.connection.brokerEnvironment === 'practice' ? 'OANDA Practice' : 'OANDA Live',
        abbrev: 'OA', bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'tradezero':
      return {
        name: props.connection.brokerEnvironment === 'paper' ? 'TradeZero Paper' : 'TradeZero Live',
        abbrev: 'TZ',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    case 'trading212':
      return {
        name: props.connection.brokerEnvironment === 'demo' ? 'Trading 212 Demo' : 'Trading 212 Live',
        abbrev: 'T2',
        bgClass: 'bg-primary-100 dark:bg-primary-900/30',
        textClass: 'text-primary-700 dark:text-primary-400'
      }
    default:
      return {
        name: CREDENTIAL_BROKER_NAMES[props.connection.brokerType] || props.connection.brokerType,
        abbrev: props.connection.brokerType.substring(0, 2).toUpperCase(),
        bgClass: 'bg-gray-100 dark:bg-gray-900/30',
        textClass: 'text-gray-600 dark:text-gray-400'
      }
  }
})

const statusClass = computed(() => {
  switch (props.connection.connectionStatus) {
    // Operational status, not P&L: theme tint for healthy, warning for problems.
    case 'active':
      return 'bg-primary-100 dark:bg-primary-900/40 text-primary-800 dark:text-primary-300'
    case 'error':
      return 'bg-yellow-100 dark:bg-yellow-900/40 text-yellow-800 dark:text-yellow-300'
    case 'expired':
      return 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-300'
    default:
      return 'bg-gray-100 dark:bg-gray-900/30 text-gray-800 dark:text-gray-300'
  }
})

function formatDate(date) {
  if (!date) return '-'
  const d = new Date(date)
  const now = new Date()
  const diff = now - d

  // If less than 24 hours, show relative time
  if (diff < 86400000) {
    const hours = Math.floor(diff / 3600000)
    if (hours < 1) {
      const minutes = Math.floor(diff / 60000)
      return minutes < 1 ? 'Just now' : `${minutes}m ago`
    }
    return `${hours}h ago`
  }

  return formatDateTimeTz(date, { includeTime: false })
}

// Close menu when clicking outside
function handleClickOutside(event) {
  if (menuRef.value && !menuRef.value.contains(event.target)) {
    showMenu.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside)
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
})
</script>
