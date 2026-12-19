<template>
  <section class="card overflow-hidden" data-tour="dca-reminder">
    <div class="px-4 py-3 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between gap-2">
      <h2 class="heading-sub">
        DCA Reminder
      </h2>
      <span
        v-if="statusBadge"
        :class="['badge', statusBadge.className]"
      >
        {{ statusBadge.label }}
      </span>
      <span
        v-else
        class="text-xs text-gray-500 dark:text-gray-400"
      >
        Not set
      </span>
    </div>

    <div class="p-4 space-y-4">
      <!-- Edit / Setup Form -->
      <form v-if="editing" @submit.prevent="handleSave" class="space-y-3">
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="dca-cadence" class="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Cadence
            </label>
            <BaseSelect
              id="dca-cadence"
              v-model="form.cadence"
              :options="cadenceOptions"
              :searchable="false"
            />
          </div>
          <div>
            <label for="dca-next-due-date" class="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Next Buy Date
            </label>
            <BaseDatePicker
              id="dca-next-due-date"
              v-model="form.next_due_date"
              required />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="dca-amount" class="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Amount (optional)
            </label>
            <input
              id="dca-amount"
              v-model="form.amount"
              type="number"
              min="0"
              step="0.01"
              placeholder="500"
              class="input w-full"
            />
          </div>
          <div>
            <label for="dca-symbols" class="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Symbols (optional)
            </label>
            <input
              id="dca-symbols"
              v-model="form.symbols_text"
              type="text"
              placeholder="VOO, QQQ"
              class="input w-full"
            />
          </div>
        </div>

        <div>
          <label for="dca-notes" class="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
            Note (optional)
          </label>
          <input
            id="dca-notes"
            v-model="form.notes"
            type="text"
            maxlength="500"
            placeholder="e.g. Roth IRA recurring buy"
            class="input w-full"
          />
        </div>

        <div class="space-y-2 pt-1">
          <label class="flex items-start gap-2">
            <input
              v-model="form.enabled"
              type="checkbox"
              class="checkbox mt-0.5"
            />
            <span class="text-xs text-gray-700 dark:text-gray-300">
              Reminder active
            </span>
          </label>
          <label class="flex items-start gap-2">
            <input
              v-model="form.notify_in_app"
              type="checkbox"
              class="checkbox mt-0.5"
            />
            <span class="text-xs text-gray-700 dark:text-gray-300">
              Send due reminder to Notifications
            </span>
          </label>
        </div>

        <p v-if="formError" class="text-xs text-red-600 dark:text-red-400">
          {{ formError }}
        </p>

        <div class="space-y-2 pt-1">
          <button
            type="submit"
            :disabled="saving"
            class="btn-primary w-full"
          >
            {{ saving ? 'Saving...' : 'Save DCA Reminder' }}
          </button>
          <div class="flex items-center justify-between gap-2">
            <button
              type="button"
              @click="cancelEditing"
              :disabled="saving"
              class="btn-secondary btn-sm flex-1"
            >
              Cancel
            </button>
            <button
              v-if="reminder"
              type="button"
              @click="handleDelete"
              :disabled="saving"
              class="text-xs text-red-600 dark:text-red-400 hover:underline px-2 py-1"
            >
              Remove
            </button>
          </div>
        </div>
      </form>

      <!-- Configured Reminder Summary -->
      <template v-else-if="reminder">
        <div
          v-if="reminder.is_due"
          class="callout-warning space-y-1.5"
        >
          <p class="text-xs font-medium text-yellow-900 dark:text-yellow-100">
            {{ dueHeadline }}
          </p>
          <p class="text-xs text-yellow-800 dark:text-yellow-200">
            Scheduled {{ formatDisplayDate(reminder.next_due_date) }} ({{ cadenceLabel }})
            <template v-if="reminder.amount !== null && reminder.amount > 0">
              · {{ formatCurrency(reminder.amount) }}
            </template>
          </p>
          <p
            v-if="reminder.symbols.length > 0"
            class="text-xs text-yellow-800 dark:text-yellow-200"
          >
            Targets: {{ reminder.symbols.join(', ') }}
          </p>
          <p
            v-if="reminder.notes"
            class="text-xs text-yellow-800 dark:text-yellow-200"
          >
            {{ reminder.notes }}
          </p>
        </div>

        <div v-else class="space-y-3">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <p class="text-label">Next Buy</p>
              <p class="text-sm font-semibold text-gray-900 dark:text-white mt-0.5">
                {{ formatDisplayDate(reminder.next_due_date) }}
              </p>
              <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                {{ countdownLabel }}
              </p>
            </div>
            <div>
              <p class="text-label">Schedule</p>
              <p class="text-sm font-semibold text-gray-900 dark:text-white mt-0.5">
                {{ cadenceLabel }}
              </p>
              <p
                v-if="reminder.amount !== null && reminder.amount > 0"
                class="text-xs text-gray-500 dark:text-gray-400 mt-0.5"
              >
                {{ formatCurrency(reminder.amount) }} target
              </p>
            </div>
          </div>

          <div v-if="reminder.symbols.length > 0" class="flex flex-wrap gap-1.5">
            <span
              v-for="sym in reminder.symbols"
              :key="sym"
              class="badge-primary"
            >
              {{ sym }}
            </span>
          </div>

          <p v-if="reminder.notes" class="text-xs text-gray-600 dark:text-gray-300">
            {{ reminder.notes }}
          </p>
        </div>

        <p
          v-if="reminder.last_completed_at"
          class="text-xs text-gray-500 dark:text-gray-400"
        >
          Last completed {{ formatCompletedDate(reminder.last_completed_at) }}
        </p>

        <div class="space-y-2">
          <button
            v-if="reminder.enabled"
            type="button"
            @click="handleComplete"
            :disabled="completing"
            :class="reminder.is_due ? 'btn-primary w-full' : 'btn-secondary w-full'"
          >
            {{ completing ? 'Updating...' : 'Mark Completed' }}
          </button>
          <div class="flex items-center gap-2">
            <button
              v-if="reminder.is_due"
              type="button"
              @click="$emit('add-position')"
              class="btn-secondary btn-sm flex-1"
            >
              Add Position
            </button>
            <button
              type="button"
              @click="startEditing"
              class="btn-secondary btn-sm flex-1"
            >
              Edit Schedule
            </button>
          </div>
          <p class="text-xs text-gray-500 dark:text-gray-400">
            Upcoming dates also appear in your Calendar feed (Integrations).
          </p>
        </div>
      </template>

      <!-- Empty State -->
      <template v-else>
        <p class="text-xs text-gray-600 dark:text-gray-400">
          Dollar-cost averaging on a set schedule? Add a recurring reminder to track your next buy date and receive in-app notifications when it is due.
        </p>
        <button
          type="button"
          @click="startEditing"
          class="btn-primary w-full"
        >
          Set Up DCA Reminder
        </button>
      </template>
    </div>
  </section>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { ref, computed } from 'vue'
import { useInvestmentsStore } from '@/stores/investments'
import { useNotification } from '@/composables/useNotification'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const emit = defineEmits(['add-position', 'updated'])

const investmentsStore = useInvestmentsStore()
const { showSuccess, showError } = useNotification()
const { formatCurrency } = useCurrencyFormatter()

const editing = ref(false)
const saving = ref(false)
const completing = ref(false)
const formError = ref('')

const reminder = computed(() => investmentsStore.dcaReminder)

function getLocalTodayString() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const cadenceOptions = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Biweekly' },
  { value: 'monthly', label: 'Monthly' }
]

const form = ref({
  cadence: 'monthly',
  next_due_date: getLocalTodayString(),
  amount: '',
  symbols_text: '',
  notes: '',
  enabled: true,
  notify_in_app: true
})

const cadenceLabel = computed(() => {
  switch (reminder.value?.cadence) {
    case 'weekly': return 'Weekly'
    case 'biweekly': return 'Biweekly'
    case 'monthly': return 'Monthly'
    default: return 'Recurring'
  }
})

const statusBadge = computed(() => {
  if (!reminder.value) return null
  switch (reminder.value.status) {
    case 'overdue':
      return {
        label: 'Overdue',
        className: 'bg-yellow-50 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'
      }
    case 'due_today':
      return {
        label: 'Due today',
        className: 'bg-yellow-50 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'
      }
    case 'paused':
      return {
        label: 'Paused',
        className: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
      }
    default:
      return {
        label: 'Upcoming',
        className: 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300'
      }
  }
})

const dueHeadline = computed(() => {
  if (!reminder.value) return ''
  if (reminder.value.status === 'due_today') {
    return 'Your DCA contribution is due today.'
  }
  const overdueDays = Math.abs(reminder.value.days_until_due || 0)
  return `Overdue by ${overdueDays} ${overdueDays === 1 ? 'day' : 'days'}.`
})

const countdownLabel = computed(() => {
  if (!reminder.value) return ''
  if (!reminder.value.enabled) return 'Paused'
  const days = reminder.value.days_until_due
  if (days === 1) return 'Tomorrow'
  if (days > 1) return `In ${days} days`
  return 'Due'
})

function formatDisplayDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return '—'
  const [year, month, day] = dateStr.slice(0, 10).split('-').map(Number)
  if (!year || !month || !day) return dateStr
  const localDate = new Date(year, month - 1, day)
  return localDate.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

function formatCompletedDate(isoValue) {
  if (!isoValue) return ''
  const date = new Date(isoValue)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

function startEditing() {
  formError.value = ''
  if (reminder.value) {
    form.value = {
      cadence: reminder.value.cadence || 'monthly',
      next_due_date: reminder.value.next_due_date || getLocalTodayString(),
      amount: reminder.value.amount !== null && reminder.value.amount !== undefined
        ? String(reminder.value.amount)
        : '',
      symbols_text: Array.isArray(reminder.value.symbols) ? reminder.value.symbols.join(', ') : '',
      notes: reminder.value.notes || '',
      enabled: reminder.value.enabled !== false,
      notify_in_app: reminder.value.notify_in_app !== false
    }
  } else {
    form.value = {
      cadence: 'monthly',
      next_due_date: getLocalTodayString(),
      amount: '',
      symbols_text: '',
      notes: '',
      enabled: true,
      notify_in_app: true
    }
  }
  editing.value = true
}

function cancelEditing() {
  formError.value = ''
  editing.value = false
}

async function handleSave() {
  formError.value = ''
  if (!form.value.next_due_date) {
    formError.value = 'Please choose your next buy date.'
    return
  }

  saving.value = true
  try {
    const parsedAmount = form.value.amount === '' || form.value.amount === null
      ? null
      : Number(form.value.amount)

    if (parsedAmount !== null && (!Number.isFinite(parsedAmount) || parsedAmount < 0)) {
      formError.value = 'Amount must be zero or greater.'
      return
    }

    await investmentsStore.saveDcaReminder({
      cadence: form.value.cadence,
      next_due_date: form.value.next_due_date,
      amount: parsedAmount,
      symbols: form.value.symbols_text,
      notes: form.value.notes,
      enabled: form.value.enabled,
      notify_in_app: form.value.notify_in_app
    })

    editing.value = false
    showSuccess('Saved', 'DCA reminder schedule updated.')
    emit('updated')
  } catch (error) {
    formError.value = error.response?.data?.error || 'Failed to save DCA reminder.'
    showError('Error', formError.value)
  } finally {
    saving.value = false
  }
}

async function handleComplete() {
  completing.value = true
  try {
    const updated = await investmentsStore.completeDcaReminder()
    showSuccess(
      'DCA Completed',
      updated?.next_due_date
        ? `Next buy scheduled for ${formatDisplayDate(updated.next_due_date)}.`
        : 'Schedule advanced to the next buy date.'
    )
    emit('updated')
  } catch (error) {
    showError('Error', error.response?.data?.error || 'Failed to update DCA reminder.')
  } finally {
    completing.value = false
  }
}

async function handleDelete() {
  saving.value = true
  try {
    await investmentsStore.deleteDcaReminder()
    editing.value = false
    showSuccess('Removed', 'DCA reminder removed.')
    emit('updated')
  } catch (error) {
    showError('Error', error.response?.data?.error || 'Failed to remove DCA reminder.')
  } finally {
    saving.value = false
  }
}
</script>
