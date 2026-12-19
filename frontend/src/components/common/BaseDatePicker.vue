<template>
  <div class="relative" :data-anchored="uid" v-bind="wrapperAttrs" @focusout="onFocusOut">
    <input
      ref="inputRef"
      type="text"
      autocomplete="off"
      spellcheck="false"
      :inputmode="coarsePointer ? 'none' : undefined"
      :aria-invalid="invalidMessage ? 'true' : undefined"
      :title="invalidMessage || undefined"
      aria-haspopup="dialog"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="open ? panelId : undefined"
      v-bind="triggerAttrs"
      :value="text"
      :placeholder="placeholder"
      :required="required"
      :disabled="disabled"
      class="input w-full pr-9"
      :class="[size === 'sm' ? 'input-sm' : '', { 'opacity-60 cursor-not-allowed': disabled, '!border-red-500 dark:!border-red-500': invalidMessage }]"
      @input="onType"
      @click="openPanel()"
      @keydown="onInputKeydown"
      @change="onNativeChange"
    />
    <button
      type="button"
      tabindex="-1"
      aria-label="Open calendar"
      :disabled="disabled"
      class="absolute inset-y-0 right-0 flex items-center px-2.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 disabled:cursor-not-allowed"
      @mousedown.prevent
      @click="toggleFromIcon"
    >
      <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
      </svg>
    </button>

    <!-- Teleported so a modal's overflow never clips it. -->
    <Teleport to="body">
      <div
        v-if="open"
        :id="panelId"
        :data-anchored-panel="uid"
        role="dialog"
        aria-label="Choose date"
        :style="panelStyle"
        class="dropdown-menu z-[60] overflow-auto p-3"
        @mousedown.prevent
        @focusout="onFocusOut"
      >
        <div class="flex items-center justify-between mb-2">
          <button
            type="button"
            tabindex="-1"
            class="p-1.5 rounded-md text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            :aria-label="stepLabel('Previous')"
            :disabled="!canStep(-1)"
            @click="step(-1)"
          >
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" /></svg>
          </button>
          <button
            :id="titleId"
            type="button"
            tabindex="-1"
            class="px-2 py-1 rounded-md text-sm font-semibold text-gray-900 dark:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:hover:bg-transparent disabled:cursor-default"
            :disabled="view === 'years'"
            :aria-label="view === 'days' ? `${title}, choose month` : view === 'months' ? `${title}, choose year` : title"
            @click="zoomOut"
          >
            {{ title }}
          </button>
          <button
            type="button"
            tabindex="-1"
            class="p-1.5 rounded-md text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            :aria-label="stepLabel('Next')"
            :disabled="!canStep(1)"
            @click="step(1)"
          >
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" /></svg>
          </button>
        </div>

        <div
          ref="gridRef"
          role="grid"
          tabindex="0"
          :aria-labelledby="titleId"
          :aria-activedescendant="cellId(activeKey)"
          class="focus:outline-none"
          @keydown="onGridKeydown"
          @focus="gridFocused = true"
          @blur="gridFocused = false"
        >
          <template v-if="view === 'days'">
            <div role="row" class="grid grid-cols-7 mb-1">
              <div v-for="day in WEEKDAYS" :key="day" role="columnheader" class="text-center text-xs font-medium text-gray-500 dark:text-gray-400 py-1">{{ day }}</div>
            </div>
            <div v-for="(week, w) in weeks" :key="w" role="row" class="grid grid-cols-7">
              <div
                v-for="cell in week"
                :id="cellId(cell.iso)"
                :key="cell.iso"
                role="gridcell"
                :aria-selected="cell.selected ? 'true' : 'false'"
                :aria-disabled="cell.disabled ? 'true' : undefined"
                :aria-label="formatIsoDate(cell.iso)"
                :data-date="cell.iso"
                class="h-9 flex items-center justify-center rounded-md text-sm select-none"
                :class="cellClass(cell)"
                @click="!cell.disabled && pick(cell.iso)"
              >
                {{ cell.day }}
              </div>
            </div>
          </template>

          <div v-else role="row" class="grid grid-cols-3 gap-1">
            <div
              v-for="cell in zoomCells"
              :id="cellId(cell.key)"
              :key="cell.key"
              role="gridcell"
              :aria-selected="cell.selected ? 'true' : 'false'"
              :aria-disabled="cell.disabled ? 'true' : undefined"
              :data-key="cell.key"
              class="h-10 flex items-center justify-center rounded-md text-sm select-none"
              :class="cellClass(cell)"
              @click="!cell.disabled && zoomIn(cell)"
            >
              {{ cell.label }}
            </div>
          </div>
        </div>

        <div class="mt-2 pt-2 flex items-center justify-between border-t border-gray-200 dark:border-gray-700">
          <button
            type="button"
            tabindex="-1"
            class="text-sm font-medium text-primary-700 dark:text-primary-400 hover:underline disabled:opacity-40 disabled:no-underline disabled:cursor-not-allowed"
            :disabled="!inRange(today, min, max)"
            @click="pick(today)"
          >
            Today
          </button>
          <button
            v-if="!required && hasValue"
            type="button"
            tabindex="-1"
            class="text-sm text-gray-600 dark:text-gray-300 hover:underline"
            @click="pick('')"
          >
            Clear
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, useAttrs, watch } from 'vue'
import { useAnchoredPanel } from '@/composables/useAnchoredPanel'
import {
  MONTHS, MONTH_NAMES, WEEKDAYS, addDays, addMonths, daysInMonth, formatIsoDate, inRange,
  isIsoDate, isoFromParts, localeDayFirst, parseDateText, partsOfIso, todayIso, weekdayOf
} from '@/utils/dateInput'

// Numeric dates follow the browser's order, as a native date input did.
const dayFirst = localeDayFirst()
// On a touch screen the calendar is the way in; the on-screen keyboard
// would cover it.
const coarsePointer = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches

// A themed date field. The value stays YYYY-MM-DD ('' when empty), like a
// native date input. Traders can type a date or pick it from the calendar.
// `change` fires once per committed value: on a pick, Enter or leaving the field.
defineOptions({ inheritAttrs: false })

const props = defineProps({
  modelValue: { type: String, default: '' },
  min: { type: String, default: '' },
  max: { type: String, default: '' },
  required: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  placeholder: { type: String, default: 'Select date' },
  size: { type: String, default: 'md' }
})
const emit = defineEmits(['update:modelValue', 'change'])
const attrs = useAttrs()

const inputRef = ref(null)
const gridRef = ref(null)
const { uid, open, panelStyle, show, hide, onFocusOut } = useAnchoredPanel(inputRef, {
  width: 288,
  height: 360,
  onClose: () => { view.value = 'days' }
})
const panelId = `${uid}-panel`
const titleId = `${uid}-title`

// id, title, name, aria-* and data-test* belong on the text field; class and the rest on
// the wrapper. A parent's keydown listener runs after this field's own handling.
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

// API values can carry a time ("2026-12-18T00:00:00"); the field shows the date.
const normalized = value => {
  const head = String(value || '').slice(0, 10)
  return isIsoDate(head) ? head : ''
}
const current = computed(() => normalized(props.modelValue))
const hasValue = computed(() => current.value !== '')
const today = todayIso()

const text = ref(formatIsoDate(current.value))
let dirty = false
// Shown as an error border and tooltip, since a filter bar outside a <form>
// never displays the browser's validation bubble.
const invalidMessage = ref('')

function setValidity(message) {
  invalidMessage.value = message
  inputRef.value?.setCustomValidity?.(message)
}

// A value set from outside (a preset, Reset) replaces whatever was typed,
// including text that failed to parse.
watch(current, value => {
  dirty = false
  text.value = formatIsoDate(value)
  setValidity('')
})

function commit(iso) {
  dirty = false
  text.value = formatIsoDate(iso)
  setValidity('')
  if (iso !== current.value) {
    emit('update:modelValue', iso)
    emit('change', iso)
  }
}

function rangeMessage() {
  if (isIsoDate(props.min) && isIsoDate(props.max)) {
    return `Choose a date from ${formatIsoDate(props.min)} to ${formatIsoDate(props.max)}.`
  }
  return isIsoDate(props.min)
    ? `Choose a date on or after ${formatIsoDate(props.min)}.`
    : `Choose a date on or before ${formatIsoDate(props.max)}.`
}

// Applies the typed text. Returns false, with a validation message on the
// field, when it is not a date in range.
function commitText() {
  const parsed = parseDateText(text.value, { dayFirst })
  if (parsed === null) {
    setValidity(`Enter a date like ${formatIsoDate(today)}.`)
    return false
  }
  if (parsed && !inRange(parsed, props.min, props.max)) {
    setValidity(rangeMessage())
    return false
  }
  commit(parsed)
  return true
}

// The browser fires change when the field loses focus after an edit, so
// leaving the field applies whatever was typed.
function onNativeChange() {
  if (dirty) commitText()
}

function onType(event) {
  text.value = event.target.value
  dirty = true
  setValidity('')
  const parsed = parseDateText(text.value, { dayFirst })
  if (parsed) cursor.value = parsed
}

// ---- Calendar ----

const view = ref('days')
const gridFocused = ref(false)

function clampToRange(iso) {
  if (isIsoDate(props.min) && iso < props.min) return props.min
  if (isIsoDate(props.max) && iso > props.max) return props.max
  return iso
}
const cursor = ref(current.value || clampToRange(today))
const cursorParts = computed(() => partsOfIso(cursor.value))

const weeks = computed(() => {
  const { year, month } = cursorParts.value
  const first = isoFromParts(year, month, 1)
  const start = addDays(first, -weekdayOf(first))
  const rows = []
  for (let w = 0; w < 6; w++) {
    rows.push(Array.from({ length: 7 }, (_, d) => {
      const iso = addDays(start, w * 7 + d)
      const parts = partsOfIso(iso)
      return {
        iso,
        key: iso,
        day: parts.day,
        outside: parts.month !== month,
        disabled: !inRange(iso, props.min, props.max),
        selected: iso === current.value,
        today: iso === today
      }
    }))
  }
  return rows
})

const monthOverlapsRange = (year, month) =>
  !(isIsoDate(props.max) && isoFromParts(year, month, 1) > props.max) &&
  !(isIsoDate(props.min) && isoFromParts(year, month, daysInMonth(year, month)) < props.min)
const yearOverlapsRange = year =>
  !(isIsoDate(props.max) && `${year}-01-01` > props.max) &&
  !(isIsoDate(props.min) && `${year}-12-31` < props.min)

const pageStart = computed(() => Math.floor(cursorParts.value.year / 12) * 12)
const selectedParts = computed(() => partsOfIso(current.value))

const zoomCells = computed(() => {
  const { year } = cursorParts.value
  if (view.value === 'months') {
    return MONTHS.map((label, i) => ({
      key: `m-${i + 1}`,
      label,
      month: i + 1,
      disabled: !monthOverlapsRange(year, i + 1),
      selected: selectedParts.value?.year === year && selectedParts.value?.month === i + 1,
      active: cursorParts.value.month === i + 1
    }))
  }
  return Array.from({ length: 12 }, (_, i) => {
    const y = pageStart.value + i
    return {
      key: `y-${y}`,
      label: String(y),
      year: y,
      disabled: !yearOverlapsRange(y),
      selected: selectedParts.value?.year === y,
      active: cursorParts.value.year === y
    }
  })
})

const activeKey = computed(() => {
  if (view.value === 'days') return cursor.value
  return view.value === 'months' ? `m-${cursorParts.value.month}` : `y-${cursorParts.value.year}`
})
const cellId = key => `${uid}-cell-${key}`

const title = computed(() => {
  const { year, month } = cursorParts.value
  if (view.value === 'days') return `${MONTH_NAMES[month - 1]} ${year}`
  if (view.value === 'months') return String(year)
  return `${pageStart.value} – ${pageStart.value + 11}`
})

function cellClass(cell) {
  const active = (cell.key ?? cell.iso) === activeKey.value && gridFocused.value
  if (cell.disabled) return ['text-gray-300 dark:text-gray-600 cursor-not-allowed', active ? 'ring-2 ring-primary-500' : '']
  if (cell.selected) return ['bg-primary-700 text-white font-semibold cursor-pointer', active ? 'ring-2 ring-offset-1 ring-primary-500 dark:ring-offset-gray-800' : '']
  return [
    'cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700',
    cell.outside ? 'text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100',
    cell.today ? 'font-semibold ring-1 ring-inset ring-primary-500' : '',
    active ? 'bg-gray-100 dark:bg-gray-700 ring-2 ring-primary-500' : ''
  ]
}

const stepLabel = direction =>
  `${direction} ${view.value === 'days' ? 'month' : view.value === 'months' ? 'year' : 'years'}`

function stepTarget(direction) {
  if (view.value === 'days') return addMonths(cursor.value, direction)
  return addMonths(cursor.value, direction * (view.value === 'months' ? 12 : 144))
}
function canStep(direction) {
  const target = partsOfIso(stepTarget(direction))
  if (!target) return false
  if (view.value === 'days') return monthOverlapsRange(target.year, target.month)
  if (view.value === 'months') return yearOverlapsRange(target.year)
  const first = Math.floor(target.year / 12) * 12
  return Array.from({ length: 12 }, (_, i) => first + i).some(yearOverlapsRange)
}
function step(direction) {
  if (canStep(direction)) cursor.value = stepTarget(direction)
}

function zoomOut() {
  if (view.value === 'days') view.value = 'months'
  else if (view.value === 'months') view.value = 'years'
}
function zoomIn(cell) {
  const { year, month, day } = cursorParts.value
  if (view.value === 'years') {
    cursor.value = isoFromParts(cell.year, month, Math.min(day, daysInMonth(cell.year, month)))
    view.value = 'months'
  } else {
    cursor.value = isoFromParts(year, cell.month, Math.min(day, daysInMonth(year, cell.month)))
    view.value = 'days'
  }
}

function pick(iso) {
  commit(iso)
  closePanel({ focusInput: true })
}

// ---- Opening and keyboard ----

function openPanel({ focusGrid = false } = {}) {
  if (props.disabled) return
  if (!open.value) {
    cursor.value = current.value || clampToRange(today)
    view.value = 'days'
    show()
  }
  if (focusGrid) nextTick(() => gridRef.value?.focus())
}
function closePanel({ focusInput = false } = {}) {
  hide()
  if (focusInput) inputRef.value?.focus()
}
function toggleFromIcon() {
  if (open.value) closePanel()
  else {
    inputRef.value?.focus()
    openPanel()
  }
}

function onInputKeydown(event) {
  if (props.disabled) return
  const { key } = event
  if (key === 'ArrowDown') {
    event.preventDefault()
    if (dirty) commitText()
    openPanel({ focusGrid: true })
    return
  }
  if (key === 'Escape') {
    if (open.value || dirty) {
      // Only the picker closes; a surrounding modal stays open.
      event.preventDefault()
      event.stopPropagation()
      if (open.value) closePanel()
      else {
        dirty = false
        text.value = formatIsoDate(current.value)
        setValidity('')
      }
    }
    return
  }
  if (key === 'Enter') {
    if (dirty && !commitText()) {
      event.preventDefault()
      inputRef.value?.reportValidity?.()
      return
    }
    if (open.value) {
      event.preventDefault()
      closePanel()
    }
  }
  if (key === 'Tab') closePanel()
  forwardKeydown(event)
}

function moveCursor(next) {
  if (next) cursor.value = next
}

function onGridKeydown(event) {
  const { key, shiftKey } = event
  const handled = () => { event.preventDefault(); event.stopPropagation() }
  if (key === 'Escape') {
    handled()
    if (view.value !== 'days') view.value = view.value === 'years' ? 'months' : 'days'
    else closePanel({ focusInput: true })
    return
  }
  if (key === 'Tab') {
    closePanel()
    return
  }
  const zoomStep = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 }
  if (view.value === 'days') {
    const dayStep = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    if (key in dayStep) { handled(); moveCursor(addDays(cursor.value, dayStep[key])) }
    else if (key === 'PageUp' || key === 'PageDown') {
      handled()
      moveCursor(addMonths(cursor.value, (key === 'PageUp' ? -1 : 1) * (shiftKey ? 12 : 1)))
    } else if (key === 'Home') { handled(); moveCursor(addDays(cursor.value, -weekdayOf(cursor.value))) }
    else if (key === 'End') { handled(); moveCursor(addDays(cursor.value, 6 - weekdayOf(cursor.value))) }
    else if (key === 'Enter' || key === ' ') {
      handled()
      if (inRange(cursor.value, props.min, props.max)) pick(cursor.value)
    }
    return
  }
  const unit = view.value === 'months' ? 1 : 12
  if (key in zoomStep) { handled(); moveCursor(addMonths(cursor.value, zoomStep[key] * unit)) }
  else if (key === 'PageUp' || key === 'PageDown') {
    handled()
    moveCursor(addMonths(cursor.value, (key === 'PageUp' ? -1 : 1) * unit * 12))
  } else if (key === 'Enter' || key === ' ') {
    handled()
    const cell = zoomCells.value.find(c => c.key === activeKey.value)
    if (cell && !cell.disabled) zoomIn(cell)
  }
}

watch(open, isOpen => {
  if (!isOpen) gridFocused.value = false
})
defineExpose({ inputRef })
</script>
