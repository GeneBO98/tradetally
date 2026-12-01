import { ref } from 'vue'

const unreadCount = ref(0)
const optimisticUnreadFloor = ref(0)
const optimisticUnreadFloorUntil = ref(0)
const recentUnreadNotifications = ref([])
const pollingDisabled = ref(false)

// Singleton polling & in-flight deduplication so multiple mounted NotificationBell
// instances (desktop sidebar + mobile top bar) share ONE timer and ONE fetch.
let unreadCountInFlight = null
let unreadCountLastFetchedAt = 0
let pollingSubscriberCount = 0
let pollingTimerId = null
let visibilityListenerAttached = false
let notificationsEventListenerAttached = false
let pendingRefreshTimeout = null
const UNREAD_COUNT_MIN_INTERVAL_MS = 2000
const UNREAD_POLL_INTERVAL_MS = 30000

async function fetchUnreadCountShared({ force = false } = {}) {
  if (pollingDisabled.value) return unreadCount.value
  const now = Date.now()
  if (!force && now - unreadCountLastFetchedAt < UNREAD_COUNT_MIN_INTERVAL_MS) {
    return unreadCount.value
  }
  if (unreadCountInFlight) {
    return unreadCountInFlight
  }

  unreadCountInFlight = (async () => {
    try {
      const response = await fetch(`/api/notifications/unread-count?_t=${Date.now()}`, {
        cache: 'no-store'
      })
      if (response.ok) {
        const data = await response.json()
        unreadCountLastFetchedAt = Date.now()
        return reconcileUnreadCount(data.unread_count || 0)
      } else if (response.status === 401 || response.status === 403) {
        clearUnreadState()
        disableSharedPolling()
      }
    } catch (error) {
      console.error('Error fetching unread count:', error)
    } finally {
      unreadCountInFlight = null
    }
    return unreadCount.value
  })()

  return unreadCountInFlight
}

function handleVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible' && pollingSubscriberCount > 0 && !pollingDisabled.value) {
    fetchUnreadCountShared()
  }
}

function handleSharedNotificationsUpdated(event) {
  if (pollingDisabled.value) return
  const unreadDelta = Number(event?.detail?.unreadDelta || 0)
  const incomingNotifications = Array.isArray(event?.detail?.notifications)
    ? event.detail.notifications
    : []

  addUnreadNotifications(unreadDelta, incomingNotifications)

  if (pendingRefreshTimeout) {
    clearTimeout(pendingRefreshTimeout)
  }
  pendingRefreshTimeout = setTimeout(() => {
    pendingRefreshTimeout = null
    fetchUnreadCountShared({ force: true })
  }, 250)
}

function startSharedPollingTimer() {
  if (pollingTimerId !== null || pollingDisabled.value) return
  pollingTimerId = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      fetchUnreadCountShared()
    }
  }, UNREAD_POLL_INTERVAL_MS)

  if (!visibilityListenerAttached && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
    visibilityListenerAttached = true
  }
  if (!notificationsEventListenerAttached && typeof window !== 'undefined') {
    window.addEventListener('notifications-updated', handleSharedNotificationsUpdated)
    notificationsEventListenerAttached = true
  }
}

function stopSharedPollingTimer() {
  if (pollingTimerId !== null) {
    clearInterval(pollingTimerId)
    pollingTimerId = null
  }
  if (pendingRefreshTimeout) {
    clearTimeout(pendingRefreshTimeout)
    pendingRefreshTimeout = null
  }
  if (visibilityListenerAttached && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    visibilityListenerAttached = false
  }
  if (notificationsEventListenerAttached && typeof window !== 'undefined') {
    window.removeEventListener('notifications-updated', handleSharedNotificationsUpdated)
    notificationsEventListenerAttached = false
  }
}

function disableSharedPolling() {
  pollingDisabled.value = true
  stopSharedPollingTimer()
}

function subscribeUnreadPolling() {
  pollingDisabled.value = false
  pollingSubscriberCount += 1
  if (pollingSubscriberCount === 1) {
    fetchUnreadCountShared()
    startSharedPollingTimer()
  }
}

function unsubscribeUnreadPolling() {
  pollingSubscriberCount = Math.max(0, pollingSubscriberCount - 1)
  if (pollingSubscriberCount === 0) {
    stopSharedPollingTimer()
  }
}

function addUnreadNotifications(delta, notifications = []) {
  const normalizedDelta = Number(delta || 0)

  if (normalizedDelta > 0) {
    const optimisticCount = unreadCount.value + normalizedDelta
    unreadCount.value = optimisticCount
    optimisticUnreadFloor.value = Math.max(optimisticUnreadFloor.value, optimisticCount)
    optimisticUnreadFloorUntil.value = Date.now() + 30000
  }

  if (Array.isArray(notifications) && notifications.length > 0) {
    const seen = new Set()
    recentUnreadNotifications.value = [...notifications, ...recentUnreadNotifications.value]
      .filter(notification => {
        const key = `${notification.type}:${notification.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 10)
  }
}

function reconcileUnreadCount(serverUnreadCount) {
  const normalizedCount = Number(serverUnreadCount || 0)

  if (
    optimisticUnreadFloorUntil.value > Date.now()
    && normalizedCount < optimisticUnreadFloor.value
  ) {
    unreadCount.value = optimisticUnreadFloor.value
    return unreadCount.value
  }

  unreadCount.value = normalizedCount
  optimisticUnreadFloor.value = normalizedCount
  optimisticUnreadFloorUntil.value = 0
  return unreadCount.value
}

function setRecentUnreadNotifications(notifications = []) {
  recentUnreadNotifications.value = Array.isArray(notifications) ? notifications : []
}

function decrementUnreadCount(amount = 1) {
  unreadCount.value = Math.max(0, unreadCount.value - amount)
  optimisticUnreadFloor.value = unreadCount.value
  optimisticUnreadFloorUntil.value = Date.now() + 5000
}

function clearUnreadState() {
  unreadCount.value = 0
  optimisticUnreadFloor.value = 0
  optimisticUnreadFloorUntil.value = 0
  recentUnreadNotifications.value = []
}

export function useNotificationCenter() {
  return {
    unreadCount,
    recentUnreadNotifications,
    pollingDisabled,
    addUnreadNotifications,
    reconcileUnreadCount,
    setRecentUnreadNotifications,
    decrementUnreadCount,
    clearUnreadState,
    fetchUnreadCountShared,
    subscribeUnreadPolling,
    unsubscribeUnreadPolling,
    disableSharedPolling
  }
}
