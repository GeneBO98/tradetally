<template>
  <div class="fixed inset-0 z-50 overflow-y-auto">
    <div class="flex min-h-full items-center justify-center p-4">
      <div class="modal-backdrop" @click="emit('close')"></div>

      <div role="dialog" aria-modal="true" :aria-labelledby="titleId" class="modal-panel w-full max-w-lg">
        <div class="flex items-center justify-between border-b border-gray-200 p-6 dark:border-gray-700">
          <h3 :id="titleId" class="modal-title">Connect {{ provider.displayName }}</h3>
          <button type="button" class="btn-ghost btn-sm" aria-label="Close" @click="emit('close')">
            <svg class="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="p-6">
          <div v-if="provider.setupSteps?.length || provider.docsUrl" class="callout-info mb-6">
            <h4 class="heading-sub mb-2 text-primary-800 dark:text-primary-300">Setup instructions</h4>
            <ol v-if="provider.setupSteps?.length" class="list-inside list-decimal space-y-2 text-sm text-primary-700 dark:text-primary-400">
              <li v-for="(step, index) in provider.setupSteps" :key="index">{{ step }}</li>
            </ol>
            <a
              v-if="provider.docsUrl"
              :href="provider.docsUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="mt-3 inline-block text-xs font-medium text-primary-700 underline dark:text-primary-400"
            >
              {{ provider.displayName }} API documentation
            </a>
          </div>

          <div v-if="props.error" class="callout-danger mb-6">
            <p class="text-sm text-red-700 dark:text-red-300">{{ props.error }}</p>
          </div>

          <form class="space-y-4" @submit.prevent="handleSubmit">
            <div v-if="provider.environments?.length > 1">
              <label :for="fieldId('environment')" class="label">Environment</label>
              <select :id="fieldId('environment')" v-model="form.broker_environment" class="input">
                <option v-for="option in provider.environments" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </div>

            <div>
              <label :for="fieldId('label')" class="label">Account label</label>
              <input :id="fieldId('label')" v-model="form.account_label" type="text" class="input" maxlength="100" />
            </div>

            <div v-for="field in provider.credentialFields" :key="field.key">
              <label :for="fieldId(field.key)" class="label">{{ field.label }}</label>
              <select
                v-if="field.type === 'select'"
                :id="fieldId(field.key)"
                v-model="form.credentials[field.key]"
                class="input"
                :required="field.required"
              >
                <option v-for="option in field.options || []" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
              <textarea
                v-else-if="field.type === 'textarea'"
                :id="fieldId(field.key)"
                v-model="form.credentials[field.key]"
                class="input font-mono text-xs"
                rows="4"
                autocomplete="off"
                spellcheck="false"
                :required="field.required"
              ></textarea>
              <input
                v-else
                :id="fieldId(field.key)"
                v-model="form.credentials[field.key]"
                :type="field.type === 'password' ? 'password' : 'text'"
                class="input"
                autocomplete="off"
                spellcheck="false"
                :required="field.required"
              />
              <p v-if="field.help" class="mt-1 text-sm text-gray-500 dark:text-gray-400">{{ field.help }}</p>
            </div>

            <p class="text-sm text-gray-500 dark:text-gray-400">
              Credentials are checked with {{ provider.displayName }} and encrypted before they are stored. Use read-only keys where the provider offers them.
            </p>

            <div class="flex items-center justify-between rounded-lg bg-gray-50 p-4 dark:bg-gray-700/50">
              <div>
                <span class="block text-sm font-medium text-gray-900 dark:text-white">Auto-sync</span>
                <span class="text-sm text-gray-500 dark:text-gray-400">Retrieve new trades every day</span>
              </div>
              <button
                type="button"
                :class="[ form.auto_sync_enabled ? 'switch-on' : '', 'switch' ]"
                role="switch"
                :aria-checked="form.auto_sync_enabled"
                aria-label="Auto-sync"
                @click="form.auto_sync_enabled = !form.auto_sync_enabled"
              >
                <span :class="[ form.auto_sync_enabled ? 'translate-x-5' : 'translate-x-0', 'pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition' ]" />
              </button>
            </div>

            <div v-if="form.auto_sync_enabled">
              <label :for="fieldId('sync-time')" class="label">Sync time</label>
              <input :id="fieldId('sync-time')" v-model="form.sync_time" type="time" class="input" />
            </div>

            <div>
              <label class="label">Sync trades from</label>
              <div class="mb-2 flex flex-wrap gap-2">
                <button
                  v-for="preset in syncRangePresets"
                  :key="preset.id"
                  type="button"
                  :class="[ 'rounded-full border px-3 py-1 text-sm transition-colors', activePreset === preset.id ? 'border-primary-600 bg-primary-700 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600' ]"
                  @click="applySyncRangePreset(preset.id)"
                >
                  {{ preset.label }}
                </button>
              </div>
              <input v-if="activePreset === 'custom'" v-model="form.syncStartDate" type="date" class="input" :max="todayIso" />
            </div>
          </form>
        </div>

        <div class="flex items-center justify-end space-x-3 border-t border-gray-200 p-6 dark:border-gray-700">
          <button type="button" class="btn-secondary" @click="emit('close')">Cancel</button>
          <button type="button" class="btn-primary" :disabled="props.loading || !isValid" @click="handleSubmit">
            <span v-if="props.loading" class="flex items-center">
              <span class="spinner spinner-xs spinner-light mr-2"></span>
              Connecting...
            </span>
            <span v-else>Connect</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { syncRangePresets, applyPresetToForm, todayIso } from '@/utils/syncRangePresets'

const props = defineProps({
  provider: { type: Object, required: true },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' }
})

const emit = defineEmits(['close', 'save'])

const provider = computed(() => props.provider)
const titleId = computed(() => `credential-broker-${props.provider.brokerType}-title`)

function fieldId(key) {
  return `credential-broker-${props.provider.brokerType}-${key}`
}

function initialCredentials() {
  const values = {}
  for (const field of props.provider.credentialFields || []) {
    values[field.key] = field.type === 'select' ? (field.options?.[0]?.value ?? '') : ''
  }
  return values
}

const form = ref({
  broker_environment: props.provider.environments?.[0]?.value || 'live',
  account_label: '',
  credentials: initialCredentials(),
  auto_sync_enabled: true,
  sync_frequency: 'daily',
  sync_time: '06:00',
  syncStartDate: null
})
const activePreset = ref('all')

const isValid = computed(() =>
  (props.provider.credentialFields || []).every(field =>
    !field.required || String(form.value.credentials[field.key] || '').trim().length > 0
  )
)

function applySyncRangePreset(presetId) {
  activePreset.value = presetId
  applyPresetToForm(form.value, presetId)
}

function handleSubmit() {
  if (!isValid.value || props.loading) return
  emit('save', {
    broker_environment: form.value.broker_environment,
    account_label: form.value.account_label,
    credentials: { ...form.value.credentials },
    auto_sync_enabled: form.value.auto_sync_enabled,
    sync_frequency: form.value.auto_sync_enabled ? form.value.sync_frequency : 'manual',
    sync_time: `${form.value.sync_time}:00`,
    sync_start_date: form.value.syncStartDate
  })
}
</script>
