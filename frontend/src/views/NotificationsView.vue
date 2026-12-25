<template>
  <div class="content-wrapper py-8">
    <div class="card">
      <!-- Header -->
      <div class="px-6 py-4 border-b border-gray-200 dark:border-gray-700">
        <div class="flex items-center justify-between">
          <h1 class="heading-page">
            Notifications
          </h1>
          <div class="flex items-center space-x-4">
            <button
              v-if="notifications.length > 0 && selectedNotifications.length > 0"
              @click="deleteSelected"
              :disabled="deleting"
              class="btn-danger text-sm"
            >
              {{ deleting ? 'Deleting...' : `Delete ${selectedNotifications.length}` }}
            </button>
            <button
              v-if="notifications.length > 0 && notifications.some(n => !n.is_read)"
              @click="markAllAsRead"
              :disabled="markingRead"
              class="btn-secondary text-sm"
            >
              {{ markingRead ? 'Marking...' : 'Mark all read' }}
            </button>
            <button
              v-if="notifications.length > 0"
              @click="clearAllNotifications"
              :disabled="deleting"
              class="btn-secondary text-sm"
            >
              {{ deleting ? 'Clearing...' : 'Clear all' }}
            </button>
            <button
              @click="() => fetchNotifications(currentPage)"
              :disabled="loading"
              class="btn-primary text-sm"
            >
              {{ loading ? 'Refreshing...' : 'Refresh' }}
            </button>
          </div>
        </div>
      </div>

      <!-- Loading State -->
      <div v-if="loading && notifications.length === 0" class="p-8 text-center">
        <div class="spinner spinner-md mx-auto"></div>
        <p class="text-gray-500 dark:text-gray-400 mt-4">Loading notifications...</p>
      </div>

      <!-- Empty State -->
      <div v-else-if="notifications.length === 0" class="p-12 text-center">
        <BellSlashIcon class="h-16 w-16 text-gray-400 mx-auto mb-4" />
        <h3 class="heading-card mb-2">
          No notifications yet
        </h3>
        <p class="text-gray-500 dark:text-gray-400">
          You'll see notifications here for achievements, trade comments, price alerts, and other account activity.
        </p>
      </div>

      <!-- Notifications List -->
      <div v-else class="divide-y divide-gray-200 dark:divide-gray-700">
        <div
          v-for="notification in notifications"
          :key="notification.id"
          class="p-6 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
        >
          <div class="flex items-start space-x-4">
            <!-- Checkbox for selection -->
            <div class="flex-shrink-0 mt-1">
              <input
                type="checkbox"
                :checked="selectedNotifications.includes(notification.id)"
                @change="toggleNotificationSelection(notification.id)"
                class="checkbox"
              />
            </div>
            <!-- Icon -->
            <div class="flex-shrink-0 mt-1">
              <div class="p-2 rounded-full" :class="getIconBgClass(notification.type)">
                <BellIcon
                  v-if="notification.type === 'price_alert'"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <ChatBubbleLeftRightIcon
                  v-else-if="notification.type === 'trade_comment'"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <TrophyIcon
                  v-else-if="notification.type === 'achievement_earned'"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <ArrowTrendingUpIcon
                  v-else-if="notification.type === 'level_up' || (notification.type === 'portfolio_alert' && notification.metadata?.category !== 'thesis')"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <BellIcon
                  v-else-if="notification.type === 'web_mention_alert'"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <ArrowPathIcon
                  v-else-if="['broker_reauth_expiring', 'broker_reauth_required'].includes(notification.type)"
                  class="h-5 w-5"
                  :class="getIconColorClass(notification.type)"
                />
                <BellIcon
                  v-else
                  class="h-5 w-5 text-gray-400"
                />
              </div>
            </div>

            <!-- Content -->
            <div
              class="flex-1 min-w-0 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900 rounded"
              role="button"
              tabindex="0"
              :aria-label="`Open notification: ${notification.symbol || 'Notification'}`"
              @click="handleNotificationClick(notification)"
              @keydown.enter.prevent="handleNotificationClick(notification)"
              @keydown.space.prevent="handleNotificationClick(notification)"
            >
              <div class="flex items-start justify-between">
                <div class="flex-1">
                  <div class="flex items-center space-x-2 mb-1">
                    <h3 class="heading-sub">
                      {{ notification.symbol || 'Notification' }}
                    </h3>
                    <span class="badge" :class="getTypeBadgeClass(notification.type)">
                      {{ notification.metadata?.resolved ? 'Resolved' : getTypeLabel(notification.type) }}
                    </span>
                  </div>
                  <p class="text-sm text-gray-700 dark:text-gray-300 mb-2">
                    {{ notification.message }}
                  </p>
                  
                  <!-- Additional details based on type -->
                  <div v-if="notification.type === 'price_alert'" class="text-xs text-gray-500 dark:text-gray-400">
                    <div v-if="notification.trigger_price" class="mb-1">
                      <span class="font-medium">Triggered at:</span> {{ usd(parseFloat(notification.trigger_price)) }}
                    </div>
                    <div v-if="notification.target_price" class="mb-1">
                      <span class="font-medium">Target price:</span> {{ usd(parseFloat(notification.target_price)) }}
                    </div>
                  </div>
                  
                  <div v-if="notification.type === 'trade_comment' && notification.comment_text" class="mt-2 p-3 bg-gray-50 dark:bg-gray-600 rounded text-sm">
                    <p class="text-gray-700 dark:text-gray-300 italic">
                      "{{ notification.comment_text }}"
                    </p>
                  </div>
                  <div v-if="notification.type === 'web_mention_alert' && notification.metadata?.top_links?.length" class="text-xs text-gray-500 dark:text-gray-400">
                    <span class="font-medium">{{ notification.metadata.article_count }}</span>
                    distinct articles matched
                    <span v-if="notification.metadata.matched_symbols?.length">
                      · {{ notification.metadata.matched_symbols.join(', ') }}
                    </span>
                  </div>
                </div>

                <!-- Time and read status -->
                <div class="flex flex-col items-end space-y-2 ml-4">
                  <time class="text-xs text-gray-500 dark:text-gray-400">
                    {{ formatTime(notification.created_at) }}
                  </time>
                  <div v-if="!notification.is_read" class="w-2 h-2 bg-primary-500 rounded-full"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Pagination -->
      <div v-if="pagination && pagination.totalPages > 1" class="px-6 py-4 border-t border-gray-200 dark:border-gray-700">
        <div class="flex items-center justify-between">
          <div class="text-sm text-gray-700 dark:text-gray-300">
            Showing {{ Math.min((pagination.page - 1) * pagination.limit + 1, pagination.total) }} to {{ Math.min(pagination.page * pagination.limit, pagination.total) }} of {{ pagination.total }} notifications
          </div>
          <div class="flex space-x-2">
            <button
              @click="loadPage(pagination.page - 1)"
              :disabled="pagination.page <= 1 || loading"
              class="btn-secondary"
            >
              Previous
            </button>
            <button
              @click="loadPage(pagination.page + 1)"
              :disabled="pagination.page >= pagination.totalPages || loading"
              class="btn-secondary text-sm"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { notificationDestination } from '@/utils/notificationDestination'
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import api from '@/services/api'
import { 
  BellIcon, 
  BellSlashIcon, 
  ChatBubbleLeftRightIcon,
  TrophyIcon,
  ArrowTrendingUpIcon,
  ArrowPathIcon
} from '@heroicons/vue/24/outline'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { useNotification } from '@/composables/useNotification'
import { useNotificationCenter } from '@/composables/useNotificationCenter'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const { formatCurrency: _fmtCurrency, formatSignedCurrency: _fmtSigned } = useCurrencyFormatter()
// Behavioral, alert and market-data values arrive in USD (not converted to the display currency).
const usd = (v, o = {}) => _fmtCurrency(Number(v) || 0, { currency: 'USD', ...o })
const usdSigned = (v, o = {}) => _fmtSigned(Number(v) || 0, { currency: 'USD', ...o })

const router = useRouter()
const { formatDateTime: formatDateTimeTz } = useUserTimezone()
const { showDangerConfirmation } = useNotification()
const { clearUnreadState } = useNotificationCenter()

// Component state
const notifications = ref([])
const pagination = ref(null)
const loading = ref(false)
const markingRead = ref(false)
const deleting = ref(false)
const currentPage = ref(1)
const selectedNotifications = ref([])

// Methods
const fetchNotifications = async (page = 1) => {
  try {
    loading.value = true
    const response = await fetch(`/api/notifications?page=${page}&limit=20`)
    
    if (response.ok) {
      const data = await response.json()
      notifications.value = data.data || []
      pagination.value = data.pagination
      currentPage.value = page
      selectedNotifications.value = [] // Clear selections on new fetch
    } else {
      console.error('Failed to fetch notifications:', response.statusText)
    }
  } catch (error) {
    console.error('Error fetching notifications:', error)
  } finally {
    loading.value = false
  }
}

const loadPage = (page) => {
  if (page >= 1 && page <= pagination.value.totalPages) {
    fetchNotifications(page)
  }
}

const markAllAsRead = async () => {
  try {
    markingRead.value = true

    await api.post('/notifications/mark-all-read')

    notifications.value = notifications.value.map(n => ({ ...n, is_read: true }))
  } catch (error) {
    console.error('Error marking notifications as read:', error)
  } finally {
    markingRead.value = false
  }
}

const toggleNotificationSelection = (notificationId) => {
  const index = selectedNotifications.value.indexOf(notificationId)
  if (index > -1) {
    selectedNotifications.value.splice(index, 1)
  } else {
    selectedNotifications.value.push(notificationId)
  }
}

const deleteSelected = async () => {
  if (selectedNotifications.value.length === 0) return
  
  try {
    deleting.value = true
    const notificationsToDelete = notifications.value
      .filter(n => selectedNotifications.value.includes(n.id))
      .map(n => ({ id: n.id, type: n.type }))
    
    await api.delete('/notifications', {
      data: { notifications: notificationsToDelete }
    })

    notifications.value = notifications.value.filter(n => !selectedNotifications.value.includes(n.id))
    selectedNotifications.value = []
    
    await fetchNotifications(currentPage.value)
  } catch (error) {
    console.error('Error deleting notifications:', error)
  } finally {
    deleting.value = false
  }
}

const performClearAllNotifications = async () => {
  if (!notifications.value.length) return

  try {
    deleting.value = true

    await api.delete('/notifications/all')

    notifications.value = []
    pagination.value = null
    selectedNotifications.value = []
    clearUnreadState()
    await fetchNotifications(1)
  } catch (error) {
    console.error('Error clearing all notifications:', error)
  } finally {
    deleting.value = false
  }
}

const clearAllNotifications = () => {
  if (!notifications.value.length || deleting.value) return

  showDangerConfirmation(
    'Delete all notifications?',
    'This cannot be undone.',
    performClearAllNotifications,
    {
      confirmText: 'Delete all',
      cancelText: 'Cancel'
    }
  )
}

const handleNotificationClick = (notification) => {
  const destination = notificationDestination(notification)
  if (destination && !notification.is_read) {
    api.post('/notifications/mark-read', { notifications: [{ id: notification.id, type: notification.type }] })
      .then(() => {
        notification.is_read = true
        window.dispatchEvent(new CustomEvent('notifications-updated'))
      }).catch(() => {})
  }
  if (destination) {
    router.push(destination)
  } else if (notification.type === 'trade_comment' && notification.trade_id) {
    router.push(`/trades/${notification.trade_id}`)
  } else if (notification.type === 'price_alert') {
    router.push('/price-alerts')
  } else if (['achievement_earned', 'level_up', 'challenge_joined', 'challenge_completed'].includes(notification.type)) {
    router.push({ path: '/leaderboard', query: { tab: 'achievements' } })
  } else if (notification.type === 'leaderboard_ranking') {
    router.push('/leaderboard')
  } else if (notification.type === 'behavioral_alert') {
    router.push('/metrics/behavioral')
  } else if (notification.type === 'portfolio_alert') {
    router.push({ path: '/analysis', query: { tab: 'holdings' } })
  } else if (notification.type === 'import_failed') {
    router.push('/import')
  } else if (notification.type === 'web_mention_alert') {
    router.push('/web-mentions')
  } else if (['broker_reauth_expiring', 'broker_reauth_required'].includes(notification.type)) {
    router.push('/broker-sync')
  }
}

const formatTime = (timestamp) => {
  const date = new Date(timestamp)
  const now = new Date()
  const diffMs = now - date
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)

  if (diffMins < 1) return 'Just now'
  if (diffMins < 60) return `${diffMins} minute${diffMins === 1 ? '' : 's'} ago`
  if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`
  if (diffDays < 7) return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`
  return formatDateTimeTz(timestamp)
}

const getTypeLabel = (type) => {
  switch (type) {
    case 'price_alert': return 'Price Alert'
    case 'sync_failed':
    case 'sync_recovered': return 'Broker Sync'
    case 'payment_failed': return 'Billing'
    case 'report_ready':
    case 'trade_milestone':
    case 'pattern_detected':
    case 'journal_prompt': return 'Journal'
    case 'import_review':
    case 'import_partial':
    case 'import_done':
    case 'symbols_pending':
    case 'import_failed': return 'Import'
    case 'trades_updated':
    case 'trade_review': return 'Trades'
    case 'trade_comment': return 'Comment'
    case 'achievement_earned': return 'Achievement'
    case 'level_up': return 'Level Up'
    case 'challenge_joined': return 'Challenge'
    case 'challenge_completed': return 'Challenge'
    case 'leaderboard_ranking': return 'Leaderboard'
    case 'behavioral_alert': return 'Behavioral'
    case 'portfolio_alert': return 'Portfolio'
    case 'web_mention_alert': return 'Web Mention'
    case 'broker_reauth_expiring':
    case 'broker_reauth_required': return 'Broker Sync'
    default: return 'Notification'
  }
}

const getTypeBadgeClass = (type) => {
  switch (type) {
    case 'price_alert':
      return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200'
    case 'trade_comment':
      return 'bg-primary-100 text-primary-800 dark:bg-primary-900 dark:text-primary-200'
    case 'achievement_earned':
      return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200'
    case 'level_up':
      return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
    case 'behavioral_alert':
      return 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
    case 'portfolio_alert':
    case 'web_mention_alert':
      return 'bg-primary-100 text-primary-800 dark:bg-primary-900/30 dark:text-primary-200'
    case 'broker_reauth_expiring':
    case 'broker_reauth_required':
      return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-200'
    default:
      return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200'
  }
}

const getIconBgClass = (type) => {
  switch (type) {
    case 'price_alert':
      return 'bg-yellow-50 dark:bg-yellow-900/20'
    case 'trade_comment':
      return 'bg-primary-50 dark:bg-primary-900/20'
    case 'achievement_earned':
      return 'bg-yellow-50 dark:bg-yellow-900/20'
    case 'level_up':
      return 'bg-green-50 dark:bg-green-900/20'
    case 'behavioral_alert':
      return 'bg-red-50 dark:bg-red-900/20'
    case 'portfolio_alert':
    case 'web_mention_alert':
      return 'bg-primary-50 dark:bg-primary-900/20'
    case 'broker_reauth_expiring':
    case 'broker_reauth_required':
      return 'bg-yellow-50 dark:bg-yellow-900/20'
    default:
      return 'bg-gray-50 dark:bg-gray-700'
  }
}

const getIconColorClass = (type) => {
  switch (type) {
    case 'price_alert':
      return 'text-yellow-600 dark:text-yellow-400'
    case 'trade_comment':
      return 'text-primary-700 dark:text-primary-400'
    case 'achievement_earned':
      return 'text-yellow-600 dark:text-yellow-400'
    case 'level_up':
      return 'text-green-700 dark:text-green-400'
    case 'behavioral_alert':
      return 'text-red-600 dark:text-red-400'
    case 'portfolio_alert':
    case 'web_mention_alert':
      return 'text-primary-700 dark:text-primary-300'
    case 'broker_reauth_expiring':
    case 'broker_reauth_required':
      return 'text-yellow-600 dark:text-yellow-400'
    default:
      return 'text-gray-400'
  }
}

// Lifecycle
onMounted(() => {
  fetchNotifications()
})
</script>
