<template>
  <section
    v-if="status && status.enabled"
    class="card"
    data-tour="integration-calendar-feed"
    aria-labelledby="calendar-feed-heading"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 id="calendar-feed-heading" class="heading-section">Calendar feed</h3>
          <p class="mt-2 max-w-3xl text-sm leading-6 text-gray-600 dark:text-gray-400">
            Subscribe in Google Calendar, Apple Calendar or Outlook to see upcoming earnings dates for your open positions and watchlists, your DCA investment reminders, plus an optional weekly review reminder. Calendar apps refresh the feed every few hours.
          </p>
        </div>
        <CollapseToggle :open="open" label="Calendar feed" controls="integrations-calendar-feed-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-calendar-feed-body">

      <!-- Link state -->
      <div class="mt-5">
        <div v-if="!status.active">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy"
            data-testid="calendar-feed-create"
            @click="createLink"
          >
            Create calendar link
          </button>
        </div>

        <div v-else-if="feedUrl" data-testid="calendar-feed-new-link">
          <label for="calendar-feed-url" class="label">Your calendar link</label>
          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              id="calendar-feed-url"
              type="text"
              readonly
              class="input w-full font-mono text-xs"
              :value="feedUrl"
              @focus="$event.target.select()"
            />
            <button type="button" class="btn-secondary shrink-0" data-testid="calendar-feed-copy" @click="copyLink">
              {{ copied ? 'Copied' : 'Copy link' }}
            </button>
          </div>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            Copy it now: for security the link is shown only once. Anyone with the link can see these events.
          </p>
          <div class="mt-4 flex flex-wrap gap-3">
            <a
              :href="googleUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="btn-secondary"
              data-testid="calendar-feed-google"
            >
              Add to Google Calendar
            </a>
            <a :href="webcalUrl" class="btn-secondary" data-testid="calendar-feed-apple">
              Open in Apple Calendar
            </a>
          </div>
          <ul class="mt-3 space-y-1 text-xs text-gray-500 dark:text-gray-400">
            <li>Google Calendar, manually: Other calendars, then + and From URL, and paste the link.</li>
            <li>Outlook: Add calendar, then Subscribe from web, and paste the link.</li>
          </ul>
        </div>

        <div v-else data-testid="calendar-feed-active">
          <p class="text-sm text-gray-900 dark:text-gray-100">Your calendar link is active.</p>
          <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
            <span v-if="status.tokenCreatedAt">Created {{ formatDate(status.tokenCreatedAt) }}. </span>
            <span>{{ status.lastAccessedAt ? `Last fetched by a calendar app ${formatDate(status.lastAccessedAt)}.` : 'Not fetched by a calendar app yet.' }}</span>
            The full link is only shown when it is created. To add it to another calendar, get a new link.
          </p>
        </div>

        <div v-if="status.active" class="mt-4 flex flex-wrap items-center gap-4">
          <button
            type="button"
            class="btn-link"
            :disabled="busy"
            data-testid="calendar-feed-rotate"
            @click="confirmRotate"
          >
            Get a new link
          </button>
          <button
            type="button"
            class="text-sm font-medium text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
            :disabled="busy"
            data-testid="calendar-feed-revoke"
            @click="confirmRevoke"
          >
            Turn off link
          </button>
        </div>
      </div>

      <!-- Settings -->
      <fieldset class="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700" :disabled="savingSettings">
        <legend class="sr-only">Calendar feed contents</legend>
        <h4 class="heading-card">What the feed shows</h4>

        <label class="mt-3 flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            class="checkbox mt-0.5"
            :checked="settings.includeEarnings"
            data-testid="calendar-feed-earnings"
            @change="updateSetting('includeEarnings', $event.target.checked)"
          />
          <span>
            <span class="block text-sm text-gray-900 dark:text-gray-100">Earnings dates for open positions and holdings</span>
            <span class="block text-xs text-gray-500 dark:text-gray-400">
              The next {{ status.windowDays || 60 }} days, with before open or after close when the company has said.
            </span>
            <span
              v-if="!status.earningsAvailable"
              class="block text-xs text-gray-500 dark:text-gray-400"
              data-testid="calendar-feed-earnings-pro"
            >
              Earnings dates in the feed are part of Pro.
            </span>
          </span>
        </label>

        <label class="mt-3 flex items-start gap-3" :class="settings.includeEarnings ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'">
          <input
            type="checkbox"
            class="checkbox mt-0.5"
            :checked="settings.includeWatchlists"
            :disabled="!settings.includeEarnings"
            data-testid="calendar-feed-watchlists"
            @change="updateSetting('includeWatchlists', $event.target.checked)"
          />
          <span class="block text-sm text-gray-900 dark:text-gray-100">Also include symbols on my watchlists</span>
        </label>

        <label class="mt-3 flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            class="checkbox mt-0.5"
            :checked="settings.includeDcaReminders"
            data-testid="calendar-feed-dca"
            @change="updateSetting('includeDcaReminders', $event.target.checked)"
          />
          <span>
            <span class="block text-sm text-gray-900 dark:text-gray-100">DCA investment reminders</span>
            <span class="block text-xs text-gray-500 dark:text-gray-400">
              Upcoming contribution dates from your DCA reminder on the Investments page.
            </span>
          </span>
        </label>

        <label class="mt-3 flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            class="checkbox mt-0.5"
            :checked="settings.weeklyReviewEnabled"
            data-testid="calendar-feed-review"
            @change="updateSetting('weeklyReviewEnabled', $event.target.checked)"
          />
          <span class="block text-sm text-gray-900 dark:text-gray-100">Weekly review reminder</span>
        </label>

        <div v-if="settings.weeklyReviewEnabled" class="mt-3 ml-7 grid max-w-md gap-3 sm:grid-cols-2">
          <div>
            <label class="label" for="calendar-feed-review-day">Day</label>
            <BaseSelect
              id="calendar-feed-review-day"
              :model-value="settings.weeklyReviewDay"
              :options="dayOptions"
              :searchable="false"
              noun="days"
              @update:model-value="updateSetting('weeklyReviewDay', Number($event))"
            />
          </div>
          <div>
            <label class="label" for="calendar-feed-review-time">Time</label>
            <input
              id="calendar-feed-review-time"
              type="time"
              class="input w-full"
              :value="settings.weeklyReviewTime"
              data-testid="calendar-feed-review-time"
              @change="onTimeChange"
            />
          </div>
          <p class="text-xs text-gray-500 dark:text-gray-400 sm:col-span-2">
            In your profile timezone ({{ status.timezone || 'UTC' }}).
          </p>
        </div>
      </fieldset>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onMounted, ref } from 'vue'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'
import BaseSelect from '@/components/common/BaseSelect.vue'

const { open, toggle } = useCollapsibleSection('integrations.calendar-feed')

const { showConfirmation, showError, showSuccess } = useNotification()

const DEFAULT_SETTINGS = {
  includeEarnings: true,
  includeWatchlists: true,
  includeDcaReminders: true,
  weeklyReviewEnabled: false,
  weeklyReviewDay: 0,
  weeklyReviewTime: '17:00'
}

const dayOptions = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' }
]

const status = ref(null)
// The plain URL exists only in the create/rotate response; the server keeps a hash.
const feedUrl = ref('')
const busy = ref(false)
const savingSettings = ref(false)
const copied = ref(false)

const settings = computed(() => ({ ...DEFAULT_SETTINGS, ...(status.value?.settings || {}) }))

/** webcal:// form of the feed URL, which Apple Calendar and Outlook open as a subscription. */
function toWebcal(url) {
  return String(url || '').replace(/^https?:\/\//i, 'webcal://')
}

/**
 * Google Calendar "subscribe" link. The cid=webcal:// form is widely used but
 * not documented by Google, so the card also shows the manual From URL steps.
 * https://til.simonwillison.net/ics/google-calendar-ics-subscribe-link
 */
function toGoogleCalendarUrl(url) {
  return `https://calendar.google.com/calendar/render?cid=${toWebcal(url)}`
}

const webcalUrl = computed(() => toWebcal(feedUrl.value))
const googleUrl = computed(() => toGoogleCalendarUrl(feedUrl.value))

function formatDate(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function errorMessage(error, fallback) {
  return error?.response?.data?.error || fallback
}

async function loadStatus() {
  try {
    const response = await api.get('/calendar-feed')
    status.value = response.data
  } catch {
    // Not available on this server: render nothing.
    status.value = null
  }
}

async function createLink() {
  busy.value = true
  try {
    const response = await api.post('/calendar-feed/token')
    const { feedUrl: url, ...rest } = response.data
    status.value = rest
    feedUrl.value = url || ''
    copied.value = false
  } catch (error) {
    showError('Calendar link', errorMessage(error, 'Could not create the calendar link.'))
  } finally {
    busy.value = false
  }
}

function confirmRotate() {
  showConfirmation(
    'Get a new calendar link',
    'The current link stops working right away. Calendars subscribed to it will need the new link.',
    () => createLink()
  )
}

function confirmRevoke() {
  showConfirmation(
    'Turn off calendar link',
    'The link stops working right away and subscribed calendars stop updating. Your settings are kept.',
    async () => {
      busy.value = true
      try {
        const response = await api.delete('/calendar-feed/token')
        status.value = response.data
        feedUrl.value = ''
        showSuccess('Calendar link', 'Calendar link turned off.')
      } catch (error) {
        showError('Calendar link', errorMessage(error, 'Could not turn off the calendar link.'))
      } finally {
        busy.value = false
      }
    }
  )
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(feedUrl.value)
    copied.value = true
  } catch {
    showError('Calendar link', 'Could not copy. Select the link and copy it manually.')
  }
}

async function updateSetting(field, value) {
  if (!status.value) return
  const previous = status.value.settings
  status.value = { ...status.value, settings: { ...settings.value, [field]: value } }
  savingSettings.value = true
  try {
    const response = await api.put('/calendar-feed/settings', { [field]: value })
    status.value = { ...response.data }
  } catch (error) {
    status.value = { ...status.value, settings: previous }
    showError('Calendar feed', errorMessage(error, 'Could not save the calendar feed settings.'))
  } finally {
    savingSettings.value = false
  }
}

function onTimeChange(event) {
  const value = event.target.value
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    updateSetting('weeklyReviewTime', value)
  }
}

onMounted(loadStatus)

defineExpose({ toWebcal, toGoogleCalendarUrl })
</script>
