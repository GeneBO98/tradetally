<template>
  <div class="relative" :data-anchored="uid" v-bind="wrapperAttrs" @focusout="onFocusOut">
    <input
      ref="inputRef"
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      aria-autocomplete="none"
      :aria-invalid="invalidMessage ? 'true' : undefined"
      :title="invalidMessage || undefined"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="open ? listId : undefined"
      :aria-activedescendant="open && activeIndex >= 0 ? optionId(activeIndex) : undefined"
      v-bind="triggerAttrs"
      :value="text"
      :placeholder="placeholder"
      :required="required"
      :disabled="disabled"
      class="input w-full pr-9"
      :class="[size === 'sm' ? 'input-sm' : '', { 'opacity-60 cursor-not-allowed': disabled, '!border-red-500 dark:!border-red-500': invalidMessage }]"
      @input="onType"
      @click="openPanel"
      @keydown="onKeydown"
      @change="onNativeChange"
    />
    <button
      type="button"
      tabindex="-1"
      aria-label="Choose time"
      :disabled="disabled"
      class="absolute inset-y-0 right-0 flex items-center px-2.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 disabled:cursor-not-allowed"
      @mousedown.prevent
      @click="toggleFromIcon"
    >
      <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        :id="listId"
        ref="listRef"
        :data-anchored-panel="uid"
        role="listbox"
        aria-label="Times"
        :style="panelStyle"
        class="dropdown-menu z-[60] overflow-auto py-1"
        @mousedown.prevent
      >
        <div
          v-for="(time, index) in options"
          :id="optionId(index)"
          :key="time"
          role="option"
          :aria-selected="time === current ? 'true' : 'false'"
          :data-time="time"
          class="menu-item cursor-pointer"
          :class="index === activeIndex ? 'bg-gray-100 dark:bg-gray-700' : ''"
          @mousemove="activeIndex = index"
          @click="pick(time)"
        >
          <span :class="time === current ? 'font-semibold text-primary-700 dark:text-primary-400' : ''">{{ display(time) }}</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, useAttrs, watch } from 'vue'
import { useAnchoredPanel } from '@/composables/useAnchoredPanel'
import { getActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { formatTime, isTime, localeUses24h, parseTimeText } from '@/utils/dateInput'

// Times follow the 12/24-hour choice in Profile, like the rest of the app,
// and the browser's locale when there is no signed-in user. The field keeps
// the keyboard on touch screens: the list only offers every `step` minutes.
const auth = getActivePinia() ? useAuthStore() : null
const hour12 = computed(() => {
  const format = auth?.user?.settings?.time_display_format
  if (format === '12h') return true
  if (format === '24h') return false
  return !localeUses24h()
})
const display = time => formatTime(time, { hour12: hour12.value })

// A themed time field. The value stays HH:MM in 24-hour time ('' when empty),
// like a native time input. Traders type any time or pick one from the list.
defineOptions({ inheritAttrs: false })

const props = defineProps({
  modelValue: { type: String, default: '' },
  required: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  placeholder: { type: String, default: 'Select time' },
  // Minutes between the times offered in the list. Any minute can be typed.
  step: { type: Number, default: 15 },
  size: { type: String, default: 'md' }
})
const emit = defineEmits(['update:modelValue', 'change'])
const attrs = useAttrs()

const inputRef = ref(null)
const listRef = ref(null)
const { uid, open, panelStyle, show, hide, onFocusOut } = useAnchoredPanel(inputRef, { width: 176, height: 288 })
const listId = `${uid}-list`
const optionId = index => `${uid}-option-${index}`

const isTriggerAttr = key => ['id', 'title', 'name'].includes(key) || key.startsWith('aria-') || key.startsWith('data-test')
const wrapperAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([key]) => !isTriggerAttr(key) && key !== 'onKeydown'))
)
const triggerAttrs = computed(() => {
  const own = Object.fromEntries(Object.entries(attrs).filter(([key]) => isTriggerAttr(key)))
  const named = own.id || own['aria-label'] || own['aria-labelledby']
  return named ? own : { 'aria-label': props.placeholder, ...own }
})
function forwardKeydown(event) {
  const handler = attrs.onKeydown
  for (const fn of Array.isArray(handler) ? handler : [handler]) {
    if (typeof fn === 'function') fn(event)
  }
}

// Stored values can carry seconds ("09:30:00"); the field shows hours and minutes.
const current = computed(() => {
  const head = String(props.modelValue || '').slice(0, 5)
  return isTime(head) ? head : ''
})
const options = computed(() => {
  const every = Math.min(Math.max(Math.round(props.step) || 15, 1), 60)
  const list = []
  for (let minutes = 0; minutes < 24 * 60; minutes += every) {
    list.push(`${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`)
  }
  return list
})

const text = ref(display(current.value))
let dirty = false
// Set once the arrow keys move the highlight, so Enter only picks an option
// the user actually chose.
let navigated = false
const activeIndex = ref(-1)
const invalidMessage = ref('')

function setValidity(message) {
  invalidMessage.value = message
  inputRef.value?.setCustomValidity?.(message)
}

// A value set from outside (a preset, Reset) replaces whatever was typed.
watch([current, hour12], ([value]) => {
  dirty = false
  text.value = display(value)
  setValidity('')
})

function commit(time) {
  dirty = false
  text.value = display(time)
  setValidity('')
  if (time !== current.value) {
    emit('update:modelValue', time)
    emit('change', time)
  }
}

function commitText() {
  const parsed = parseTimeText(text.value)
  if (parsed === null) {
    setValidity(`Enter a time like ${display('09:30')}.`)
    return false
  }
  commit(parsed)
  return true
}

function onNativeChange() {
  if (dirty) commitText()
}

// The list option at or just before a time, so the list opens near it.
function nearestIndex(time) {
  if (!time) return options.value.indexOf('09:00')
  let index = 0
  options.value.forEach((option, i) => { if (option <= time) index = i })
  return index
}

function scrollActiveIntoView() {
  nextTick(() => {
    const el = activeIndex.value >= 0 && document.getElementById(optionId(activeIndex.value))
    el?.scrollIntoView?.({ block: 'nearest' })
  })
}

function onType(event) {
  text.value = event.target.value
  dirty = true
  navigated = false
  setValidity('')
  const parsed = parseTimeText(text.value)
  if (parsed && open.value) {
    activeIndex.value = nearestIndex(parsed)
    scrollActiveIntoView()
  }
}

function openPanel() {
  if (props.disabled || open.value) return
  activeIndex.value = nearestIndex(parseTimeText(text.value) || current.value)
  navigated = false
  show()
  nextTick(() => {
    const el = document.getElementById(optionId(activeIndex.value))
    if (el && listRef.value) listRef.value.scrollTop = el.offsetTop - listRef.value.clientHeight / 2
  })
}

function toggleFromIcon() {
  if (open.value) hide()
  else {
    inputRef.value?.focus()
    openPanel()
  }
}

function pick(time) {
  commit(time)
  hide()
  inputRef.value?.focus()
}

function onKeydown(event) {
  if (props.disabled) return
  const { key } = event
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    event.preventDefault()
    if (!open.value) { openPanel(); return }
    const last = options.value.length - 1
    activeIndex.value = Math.min(Math.max(activeIndex.value + (key === 'ArrowDown' ? 1 : -1), 0), last)
    navigated = true
    scrollActiveIntoView()
    return
  }
  if (key === 'Escape') {
    if (open.value || dirty) {
      // Only the picker closes; a surrounding modal stays open.
      event.preventDefault()
      event.stopPropagation()
      if (open.value) hide()
      else {
        dirty = false
        text.value = display(current.value)
        setValidity('')
      }
    }
    return
  }
  if (key === 'Enter') {
    if (open.value && navigated && activeIndex.value >= 0) {
      // An option chosen with the arrow keys wins over half-typed text.
      event.preventDefault()
      pick(options.value[activeIndex.value])
      return
    }
    if (dirty) {
      // Typed text is committed as written.
      if (!commitText()) {
        event.preventDefault()
        inputRef.value?.reportValidity?.()
        return
      }
      if (open.value) { event.preventDefault(); hide() }
    } else if (open.value) {
      // The list opens on the nearest option for orientation only; Enter
      // without arrowing just closes it and keeps the value as it was.
      event.preventDefault()
      hide()
      return
    }
  }
  if (key === 'Tab') hide()
  forwardKeydown(event)
}

defineExpose({ inputRef })
</script>
