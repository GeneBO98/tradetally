<template>
  <div class="card">
    <div class="card-body">
      <div class="flex items-center justify-between mb-6">
        <div>
          <h3 class="heading-card">Notification Preferences</h3>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Choose what types of notifications you want to receive
          </p>
        </div>
        <MdiIcon :icon="bellIcon" :size="24" class="text-gray-400" />
      </div>

      <!-- Loading State -->
      <div v-if="initialLoading" class="flex justify-center py-8">
        <div class="spinner spinner-md"></div>
      </div>

      <!-- Error State -->
      <div v-else-if="error" class="text-center py-8">
        <MdiIcon :icon="alertIcon" :size="48" class="mx-auto text-red-600 dark:text-red-400 mb-4" />
        <p class="text-red-600 dark:text-red-400 mb-4">{{ error }}</p>
        <button
          @click="fetchPreferences"
          class="btn-primary"
        >
          Try Again
        </button>
      </div>

      <!-- Preferences Form -->
      <div v-else class="space-y-10">
        <!-- Trading Notifications -->
        <section>
          <div class="bg-gray-100 dark:bg-gray-800/60 px-4 py-2.5 rounded-md mb-2">
            <h4 class="text-label">
              Trading Notifications
            </h4>
          </div>
          <div class="divide-y divide-gray-100 dark:divide-gray-800 pl-4">
            <div class="flex items-center justify-between py-4 px-2 -mx-2 rounded-md hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
              <div class="flex-1 pr-6">
                <label class="text-sm font-medium text-gray-900 dark:text-gray-100 flex items-center gap-2">
                  News on Open Positions
                  <router-link
                    v-if="showProLock"
                    :to="pricingLink"
                    class="px-1.5 py-0.5 text-xs font-semibold rounded bg-primary-100 text-primary-700 hover:bg-primary-200 dark:bg-primary-900/30 dark:text-primary-300"
                    title="Upgrade to Pro to enable this notification"
                  >Pro</router-link>
                </label>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed">
                  Get notified when news breaks for stocks you currently have open positions in
                </p>
              </div>
              <label
                class="relative inline-flex items-center flex-shrink-0"
                :class="isProLocked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'"
              >
                <input
                  type="checkbox"
                  v-model="preferences.notify_news_open_positions"
                  @change="updatePreference('notify_news_open_positions')"
                  class="sr-only peer"
                  :disabled="updating || isProLocked"
                />
                <div class="switch-track"></div>
              </label>
            </div>

            <div class="flex items-center justify-between py-4 px-2 -mx-2 rounded-md hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
              <div class="flex-1 pr-6">
                <label class="text-sm font-medium text-gray-900 dark:text-gray-100 flex items-center gap-2">
                  Earnings Announcements
                  <router-link
                    v-if="showProLock"
                    :to="pricingLink"
                    class="px-1.5 py-0.5 text-xs font-semibold rounded bg-primary-100 text-primary-700 hover:bg-primary-200 dark:bg-primary-900/30 dark:text-primary-300"
                    title="Upgrade to Pro to enable this notification"
                  >Pro</router-link>
                </label>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed">
                  Receive notifications about upcoming earnings announcements for your watchlist
                </p>
              </div>
              <label
                class="relative inline-flex items-center flex-shrink-0"
                :class="isProLocked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'"
              >
                <input
                  type="checkbox"
                  v-model="preferences.notify_earnings_announcements"
                  @change="updatePreference('notify_earnings_announcements')"
                  class="sr-only peer"
                  :disabled="updating || isProLocked"
                />
                <div class="switch-track"></div>
              </label>
            </div>

            <div class="flex items-center justify-between py-4 px-2 -mx-2 rounded-md hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
              <div class="flex-1 pr-6">
                <label class="text-sm font-medium text-gray-900 dark:text-gray-100 flex items-center gap-2">
                  Trade Reminders
                  <router-link
                    v-if="showProLock"
                    :to="pricingLink"
                    class="px-1.5 py-0.5 text-xs font-semibold rounded bg-primary-100 text-primary-700 hover:bg-primary-200 dark:bg-primary-900/30 dark:text-primary-300"
                    title="Upgrade to Pro to enable this notification"
                  >Pro</router-link>
                </label>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed">
                  Receive behavioral analytics alerts for patterns like revenge trading and overconfidence warnings
                </p>
              </div>
              <label
                class="relative inline-flex items-center flex-shrink-0"
                :class="isProLocked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'"
              >
                <input
                  type="checkbox"
                  v-model="preferences.notify_trade_reminders"
                  @change="updatePreference('notify_trade_reminders')"
                  class="sr-only peer"
                  :disabled="updating || isProLocked"
                />
                <div class="switch-track"></div>
              </label>
            </div>
          </div>
        </section>

        <!-- Alert Notifications -->
        <section>
          <div class="bg-gray-100 dark:bg-gray-800/60 px-4 py-2.5 rounded-md mb-2">
            <h4 class="text-label">
              Alert Notifications
            </h4>
          </div>
          <div class="divide-y divide-gray-100 dark:divide-gray-800 pl-4">
            <div class="flex items-center justify-between py-4 px-2 -mx-2 rounded-md hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
              <div class="flex-1 pr-6">
                <label class="text-sm font-medium text-gray-900 dark:text-gray-100 flex items-center gap-2">
                  Price Alerts
                  <router-link
                    v-if="showProLock"
                    :to="pricingLink"
                    class="px-1.5 py-0.5 text-xs font-semibold rounded bg-primary-100 text-primary-700 hover:bg-primary-200 dark:bg-primary-900/30 dark:text-primary-300"
                    title="Upgrade to Pro to enable this notification"
                  >Pro</router-link>
                </label>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed">
                  Receive notifications when your price alerts and watchlist triggers are activated
                </p>
              </div>
              <label
                class="relative inline-flex items-center flex-shrink-0"
                :class="isProLocked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'"
              >
                <input
                  type="checkbox"
                  v-model="preferences.notify_price_alerts"
                  @change="updatePreference('notify_price_alerts')"
                  class="sr-only peer"
                  :disabled="updating || isProLocked"
                />
                <div class="switch-track"></div>
              </label>
            </div>
          </div>
        </section>

        <section>
          <h4 class="text-label bg-gray-100 dark:bg-gray-800/60 px-4 py-2.5 rounded-md">In-app notifications</h4>
          <label v-for="item in inAppOptions" :key="item.key" class="flex items-center justify-between gap-4 px-4 py-3 cursor-pointer">
            <span class="text-sm font-medium">{{ item.label }}
              <span class="block mt-1 text-xs font-normal text-gray-500 dark:text-gray-400">{{ item.description }}</span>
            </span>
            <span class="relative inline-flex shrink-0">
              <input type="checkbox" v-model="preferences[item.key]" :disabled="updating"
                class="sr-only peer" @change="updatePreference(item.key)" />
              <span class="switch-track"></span>
            </span>
          </label>
          <p class="px-4 text-xs text-gray-500 dark:text-gray-400">Import, sync and billing notices stay on.</p>
        </section>

        <!-- Email Preferences -->
        <section>
          <div class="bg-gray-100 dark:bg-gray-800/60 px-4 py-2.5 rounded-md mb-2">
            <h4 class="text-label">
              Email Preferences
            </h4>
          </div>
          <div class="divide-y divide-gray-100 dark:divide-gray-800 pl-4">
            <div class="flex items-center justify-between py-4 px-2 -mx-2 rounded-md hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
              <div class="flex-1 pr-6">
                <label class="text-sm font-medium text-gray-900 dark:text-gray-100 block">
                  Marketing Emails
                </label>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed">
                  Receive product updates, weekly trading summaries, tips, promotional offers, and re-engagement emails
                </p>
              </div>
              <label class="relative inline-flex items-center cursor-pointer flex-shrink-0">
                <input
                  type="checkbox"
                  v-model="preferences.marketing_consent"
                  @change="updatePreference('marketing_consent')"
                  class="sr-only peer"
                  :disabled="updating"
                />
                <div class="switch-track"></div>
              </label>
            </div>
          </div>
        </section>


        <!-- Update Status -->
        <div v-if="updateStatus" class="mt-4">
          <div 
            class="p-3 rounded-md text-sm"
            :class="{
              'bg-green-50 text-green-800 dark:bg-green-900/20 dark:text-green-400': updateStatus.type === 'success',
              'bg-red-50 text-red-800 dark:bg-red-900/20 dark:text-red-400': updateStatus.type === 'error'
            }"
          >
            <div class="flex items-center">
              <MdiIcon 
                :icon="updateStatus.type === 'success' ? checkIcon : alertIcon" 
                :size="16" 
                class="mr-2" 
              />
              {{ updateStatus.message }}
            </div>
          </div>
        </div>

        <!-- Additional Info -->
        <div class="callout-info mt-6">
          <div class="flex items-start">
            <MdiIcon :icon="infoIcon" :size="16" class="mr-2 text-primary-700 mt-0.5 dark:text-primary-400" />
            <div class="text-sm text-primary-800 dark:text-primary-300">
              <p class="font-medium mb-1">About Notifications</p>
              <p class="text-xs">
                Notification preferences control in-app and push notifications. Email preferences control marketing and promotional emails.
                Essential service and account notifications—such as security alerts and broker sync issues—will still be sent even if you opt out.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { useProAccess } from '@/composables/useProAccess'
import MdiIcon from '@/components/MdiIcon.vue'
import { mdiBell, mdiAlert, mdiCheck, mdiInformation } from '@mdi/js'
import api from '@/services/api'

// Icons
const bellIcon = mdiBell

// News, earnings, behavioral reminders and price alerts are Pro features.
// Locked (disabled) until the user is confirmed Pro; the Pro label only shows
// once we know the user is on the free tier.
const route = useRoute()
const { isProUser, showProLock } = useProAccess()
const isProLocked = computed(() => !isProUser.value)
const PRO_PREFERENCE_KEYS = new Set([
  'notify_news_open_positions',
  'notify_earnings_announcements',
  'notify_trade_reminders',
  'notify_price_alerts'
])
const pricingLink = computed(() => `/pricing?redirect=${encodeURIComponent(route?.fullPath || '/profile')}`)
const alertIcon = mdiAlert
const checkIcon = mdiCheck
const infoIcon = mdiInformation

// Data
const inAppOptions = [
  { key: 'notify_engagement', label: 'Journal and progress', description: 'Journal reminders, milestones, weekly reports and behavioral insights.' },
  { key: 'notify_product_updates', label: 'Product updates', description: 'New features related to the tools you use. This doesn’t change your email preferences.' }
]

const preferences = ref({
  notify_engagement: true,
  notify_product_updates: false,
  notify_news_open_positions: true,
  notify_earnings_announcements: true,
  notify_price_alerts: true,
  notify_trade_reminders: true,
  marketing_consent: false
})

const loading = ref(false)
const initialLoading = ref(true)
const updating = ref(false)
const error = ref(null)
const updateStatus = ref(null)

// Methods
async function fetchPreferences() {
  loading.value = true
  error.value = null

  try {
    const response = await api.get('/notification-preferences')
    preferences.value = response.data
  } catch (err) {
    console.error('Failed to fetch notification preferences:', err)
    error.value = err.response?.data?.error || 'Failed to load notification preferences'
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

async function updatePreference(preferenceKey) {
  if (isProLocked.value && PRO_PREFERENCE_KEYS.has(preferenceKey)) {
    // Disabled inputs should not fire, but never persist a Pro toggle for free users
    preferences.value[preferenceKey] = !preferences.value[preferenceKey]
    return
  }
  updating.value = true
  updateStatus.value = null

  // Clear any existing status after 3 seconds
  const clearStatus = () => {
    setTimeout(() => {
      updateStatus.value = null
    }, 3000)
  }

  try {
    const updateData = {
      [preferenceKey]: preferences.value[preferenceKey]
    }

    const response = await api.put('/notification-preferences', updateData)
    
    // Update local preferences with server response
    preferences.value = response.data.preferences

    updateStatus.value = {
      type: 'success',
      message: 'Notification preference updated successfully'
    }

    clearStatus()
  } catch (err) {
    console.error('Failed to update notification preference:', err)
    
    // Revert the change in UI
    preferences.value[preferenceKey] = !preferences.value[preferenceKey]
    
    updateStatus.value = {
      type: 'error',
      message: err.response?.data?.error || 'Failed to update notification preference'
    }

    clearStatus()
  } finally {
    updating.value = false
  }
}

onMounted(() => {
  fetchPreferences()
})
</script>
