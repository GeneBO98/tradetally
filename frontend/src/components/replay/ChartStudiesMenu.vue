<template>
  <div ref="root" class="flex flex-wrap items-center gap-1.5">
    <span class="text-label mr-1">Indicators</span>
    <div v-for="study in modelValue" :key="study.id" class="relative">
      <button
        type="button"
        class="segment border border-gray-200 dark:border-gray-700"
        :class="editingId === study.id ? 'bg-gray-100 dark:bg-gray-700' : ''"
        :title="`Edit ${studyLabel(study)}`"
        @click="toggleEdit(study.id)"
      >
        <span class="inline-block h-2 w-2 rounded-full" :style="{ backgroundColor: swatchColor(study) }"></span>
        {{ studyLabel(study) }}
      </button>
      <div
        v-if="editingId === study.id"
        class="popover absolute left-0 top-full z-30 mt-1 w-56 p-3"
      >
        <p class="text-sm font-medium text-gray-900 dark:text-white mb-2">{{ STUDY_TYPES[study.type].label }}</p>
        <div v-for="param in STUDY_TYPES[study.type].params" :key="param.key" class="mb-2">
          <label class="label" :for="`${study.id}-${param.key}`">{{ param.label }}</label>
          <input
            :id="`${study.id}-${param.key}`"
            type="number"
            class="input input-sm"
            :min="param.min"
            :max="param.max"
            :step="param.step"
            :value="study.params[param.key]"
            @change="updateParam(study, param, $event.target.value)"
          />
        </div>
        <div v-if="study.type !== 'volume'" class="mb-3">
          <label class="label" :for="`${study.id}-color`">Color</label>
          <input
            :id="`${study.id}-color`"
            type="color"
            class="h-8 w-full cursor-pointer rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            :value="study.color"
            @change="updateColor(study, $event.target.value)"
          />
        </div>
        <div class="flex items-center justify-between">
          <button type="button" class="text-xs text-gray-500 hover:text-red-600 dark:text-gray-400 dark:hover:text-red-400" @click="removeStudy(study)">
            Remove
          </button>
          <button type="button" class="btn-secondary btn-sm" @click="editingId = null">Done</button>
        </div>
      </div>
    </div>
    <BaseSelect
      size="sm"
      auto-width
      aria-label="Add indicator"
      :disabled="atLimit"
      :title="atLimit ? `Maximum of ${MAX_STUDIES} indicators reached` : 'Add indicator'"
      model-value=""
      :placeholder="atLimit ? `Max ${MAX_STUDIES} indicators` : 'Add indicator...'"
      :clearable="false"
      noun="indicators"
      :options="addableTypes.map(type => ({ value: type, label: STUDY_TYPES[type].label }))"
      @update:model-value="addStudy"
    />
  </div>
</template>

<script setup>
import BaseSelect from '@/components/common/BaseSelect.vue'
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { MAX_STUDIES, STUDY_TYPES, STUDY_TYPE_KEYS, createStudy, studyLabel } from '@/utils/chartIndicators'

const props = defineProps({
  modelValue: {
    type: Array,
    required: true
  }
})

const emit = defineEmits(['update:modelValue'])

const root = ref(null)
const editingId = ref(null)

// VWAP and volume only make sense once; the rest may repeat (SMA 20/50/200)
const SINGLETON_TYPES = new Set(['vwap', 'volume'])
const atLimit = computed(() => props.modelValue.length >= MAX_STUDIES)
const addableTypes = computed(() =>
  STUDY_TYPE_KEYS.filter((type) => !SINGLETON_TYPES.has(type) || !props.modelValue.some((s) => s.type === type))
)

function swatchColor(study) {
  return study.type === 'volume' ? '#64748b' : study.color
}

function toggleEdit(id) {
  editingId.value = editingId.value === id ? null : id
}

function replaceStudy(next) {
  emit('update:modelValue', props.modelValue.map((s) => (s.id === next.id ? next : s)))
}

function updateParam(study, param, raw) {
  const rebuilt = createStudy(study.type, { ...study.params, [param.key]: raw }, [])
  replaceStudy({ ...study, params: rebuilt.params })
}

function updateColor(study, color) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return
  replaceStudy({ ...study, color })
}

function removeStudy(study) {
  editingId.value = null
  emit('update:modelValue', props.modelValue.filter((s) => s.id !== study.id))
}

function addStudy(type) {
  if (!type || atLimit.value) return
  const study = createStudy(type, {}, props.modelValue)
  if (!study) return
  emit('update:modelValue', [...props.modelValue, study])
  // Show the new study's settings right away so the length can be set
  if (STUDY_TYPES[type].params.length > 0) editingId.value = study.id
}

function handleDocumentClick(event) {
  if (editingId.value && root.value && !root.value.contains(event.target)) {
    editingId.value = null
  }
}

onMounted(() => document.addEventListener('mousedown', handleDocumentClick))
onUnmounted(() => document.removeEventListener('mousedown', handleDocumentClick))
</script>
