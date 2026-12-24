<template>
  <div class="relative" :class="{ 'inline-block max-w-full align-middle': autoWidth }" :data-base-select="uid" v-bind="wrapperAttrs">
    <button
      ref="buttonRef"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="open ? listboxId : undefined"
      :aria-activedescendant="open && !showSearch ? activeOptionId : undefined"
      v-bind="triggerAttrs"
      :disabled="disabled"
      @click.stop="toggleOpen"
      @keydown="onTriggerKeydown"
      @keyup.space.prevent
      @focusout="onFocusOut"
      class="input text-left flex items-center justify-between"
      :class="[ { 'opacity-60 cursor-not-allowed': disabled }, size === 'sm' ? 'input-sm' : '', autoWidth ? '!w-auto max-w-full' : 'w-full' ]"
    >
      <span class="truncate" :class="(selectedOption || hasValue) ? '' : 'text-gray-400 dark:text-gray-500'">
        {{ displayLabel }}
      </span>
      <svg
        class="h-4 w-4 text-gray-400 flex-shrink-0 ml-2 transition-transform duration-200"
        :class="{ 'rotate-180': open }"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
      </svg>
    </button>

    <!-- Teleported to body so the panel is never clipped by overflow ancestors. -->
    <Teleport to="body">
      <div
        v-if="open"
        :data-base-select-panel="uid"
        :style="panelStyle"
        class="dropdown-menu z-[60] max-h-72 overflow-hidden focus:outline-none flex flex-col"
        @focusout="onFocusOut"
      >
        <!-- Search (auto-shown for longer lists) -->
        <div v-if="showSearch" class="p-2 border-b border-gray-200 dark:border-gray-600">
          <input
            ref="searchInput"
            v-model="search"
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            :aria-controls="listboxId"
            :aria-activedescendant="activeOptionId"
            :aria-label="`Search ${noun}`"
            :placeholder="`Search ${noun}...`"
            class="input input-sm"
            autocomplete="off"
            @click.stop
            @keydown="onSearchKeydown"
          />
        </div>

        <!-- Options -->
        <div
          :id="listboxId"
          role="listbox"
          :aria-labelledby="triggerId"
          class="overflow-auto py-1 flex-1"
          @mousedown.prevent
        >
          <div
            v-if="hasClearRow"
            :id="optionId(0)"
            role="option"
            :aria-selected="!selectedOption && !hasValue ? 'true' : 'false'"
            @click="selectClear"
            @mousemove="activeIndex = 0"
            class="menu-item cursor-pointer"
            :class="rowClass(navOptions[0])"
          >
            {{ placeholder }}
          </div>

          <div
            v-for="(group, gi) in filteredGroups"
            :key="`g-${gi}`"
            :role="group.label ? 'group' : undefined"
            :aria-labelledby="group.label ? `${uid}-group-${gi}` : undefined"
          >
            <div v-if="group.label" :id="`${uid}-group-${gi}`" class="text-label px-3 pt-2 pb-1">
              {{ group.label }}
            </div>
            <div
              v-for="opt in group.options"
              :key="String(opt.value)"
              :id="optionId(opt.index)"
              role="option"
              :aria-selected="isSelected(opt.value) ? 'true' : 'false'"
              :aria-disabled="opt.disabled ? 'true' : undefined"
              @click="!opt.disabled && select(opt.value)"
              @mousemove="!opt.disabled && (activeIndex = opt.index)"
              class="menu-item justify-between"
              :class="[rowClass(opt), opt.disabled ? '' : 'cursor-pointer']"
            >
              <span class="truncate">{{ opt.label }}</span>
              <svg v-if="isSelected(opt.value)" class="h-4 w-4 flex-shrink-0 ml-2 text-primary-700 dark:text-primary-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
              </svg>
            </div>
          </div>

          <div v-if="filteredOptions.length === 0" class="px-3 py-2 text-sm text-gray-500 dark:text-gray-400">
            {{ emptyText }}
          </div>
        </div>

        <!-- Optional add / manage actions (used by the strategy/setup dropdowns) -->
        <div v-if="addLabel || (manageLabel && showManage)" class="border-t border-gray-200 dark:border-gray-600 py-1">
          <button
            v-if="addLabel"
            type="button"
            @click="onAdd"
            class="focus-inset flex items-center w-full px-3 py-2 text-sm text-primary-700 dark:text-primary-400 hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            <svg class="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
            </svg>
            {{ addLabel }}
          </button>
          <button
            v-if="manageLabel && showManage"
            type="button"
            @click="onManage"
            class="focus-inset flex items-center w-full px-3 py-2 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            <svg class="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            {{ manageLabel }}
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script>
// Module scope, so each instance gets its own ids.
let counter = 0
</script>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick, useAttrs } from 'vue'

defineOptions({ inheritAttrs: false })

const props = defineProps({
  modelValue: { type: [String, Number, Boolean, null], default: '' },
  // Each option may be a primitive (string/number) or an object.
  // Objects use `valueKey`/`labelKey` (defaults: value/label) plus optional `disabled`.
  options: { type: Array, default: () => [] },
  valueKey: { type: String, default: 'value' },
  labelKey: { type: String, default: 'label' },
  // When set, renders a leading "empty" row that clears the selection.
  placeholder: { type: String, default: '' },
  // false keeps the placeholder as trigger text only, like a disabled first
  // <option>: once a value is chosen it cannot be cleared from the list.
  clearable: { type: Boolean, default: true },
  // Size the trigger to its label and let the panel grow to its longest
  // option, for compact inline pickers.
  autoWidth: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  // 'sm' renders a 32px control for dense lists; 'md' keeps the 44px touch target.
  size: { type: String, default: 'md' },
  searchable: { type: Boolean, default: true },
  emptyText: { type: String, default: 'No matches' },
  noun: { type: String, default: 'options' },
  // Optional footer actions (strategy/setup dropdowns)
  addLabel: { type: String, default: '' },
  manageLabel: { type: String, default: '' },
  showManage: { type: Boolean, default: false }
})

const emit = defineEmits(['update:modelValue', 'add', 'manage', 'change'])

const uid = `bs-${++counter}`
const listboxId = `${uid}-listbox`
const open = ref(false)
const search = ref('')
const searchInput = ref(null)
const buttonRef = ref(null)
const panelStyle = ref({})
const activeIndex = ref(-1)

// `id`, `title` and `aria-*` name the control, so they go on the trigger, where
// a page's <label for> finds them. Everything else stays on the wrapper.
const attrs = useAttrs()
const isTriggerAttr = (key) => key === 'id' || key === 'title' || key.startsWith('aria-')
const wrapperAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([key]) => !isTriggerAttr(key)))
)
const triggerAttrs = computed(() => {
  const own = Object.fromEntries(Object.entries(attrs).filter(([key]) => isTriggerAttr(key)))
  const named = own.id || own['aria-label'] || own['aria-labelledby']
  return {
    id: triggerId.value,
    ...(named ? {} : { 'aria-label': props.placeholder || `Select ${props.noun}` }),
    ...own
  }
})
const triggerId = computed(() => attrs.id || `${uid}-trigger`)

function normalizeOption(opt) {
  if (opt !== null && typeof opt === 'object') {
    return {
      value: opt[props.valueKey],
      label: String(opt[props.labelKey] ?? opt[props.valueKey] ?? ''),
      disabled: !!opt.disabled
    }
  }
  return { value: opt, label: String(opt), disabled: false }
}

// An option is a group when it has a nested `options` array, enabling
// <optgroup>-style headers. Otherwise the list is flat (one unlabeled group).
const isGrouped = computed(() =>
  props.options.some(o => o !== null && typeof o === 'object' && Array.isArray(o.options))
)

const renderGroups = computed(() => {
  if (!isGrouped.value) {
    return [{ label: null, options: props.options.map(normalizeOption) }]
  }
  return props.options.map(g => ({
    label: g.label ?? null,
    options: (g.options || []).map(normalizeOption)
  }))
})

const flatOptions = computed(() => renderGroups.value.flatMap(g => g.options))

const hasValue = computed(() =>
  props.modelValue !== '' && props.modelValue !== null && props.modelValue !== undefined
)

const selectedOption = computed(() =>
  flatOptions.value.find(o => o.value === props.modelValue) || null
)

const displayLabel = computed(() => {
  if (selectedOption.value) return selectedOption.value.label
  if (hasValue.value) return String(props.modelValue)
  return props.placeholder
})

const hasClearRow = computed(() => !!props.placeholder && props.clearable)

const showSearch = computed(() => props.searchable && flatOptions.value.length > 7)

// Each visible option carries its position in `navOptions`, the list the
// keyboard moves through. The placeholder row, when present, is position 0.
const filteredGroups = computed(() => {
  const q = search.value.trim().toLowerCase()
  let index = hasClearRow.value ? 1 : 0
  return renderGroups.value
    .map(g => ({
      label: g.label,
      options: q ? g.options.filter(o => o.label.toLowerCase().includes(q)) : g.options
    }))
    .filter(g => g.options.length > 0)
    .map(g => ({ ...g, options: g.options.map(o => ({ ...o, index: index++ })) }))
})

const filteredOptions = computed(() => filteredGroups.value.flatMap(g => g.options))

const navOptions = computed(() => [
  ...(hasClearRow.value ? [{ value: null, label: props.placeholder, disabled: false, index: 0, clear: true }] : []),
  ...filteredOptions.value
])

const optionId = (index) => `${uid}-option-${index}`

const activeOptionId = computed(() =>
  navOptions.value[activeIndex.value] ? optionId(activeIndex.value) : undefined
)

function isSelected(value) {
  return value === props.modelValue
}

function isActive(opt) {
  return !!opt && opt.index === activeIndex.value
}

function rowClass(opt) {
  if (!opt) return ''
  if (opt.disabled) return 'text-gray-400 dark:text-gray-500 cursor-not-allowed'
  const selected = opt.clear ? !selectedOption.value && !hasValue.value : isSelected(opt.value)
  if (selected) return 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300'
  return isActive(opt)
    ? 'bg-gray-100 dark:bg-gray-700 text-gray-900 dark:text-white'
    : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'
}

function computePosition() {
  const el = buttonRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const spaceBelow = window.innerHeight - rect.bottom
  const panelMax = 288 // matches max-h-72
  const openUp = spaceBelow < Math.min(panelMax, 260) && rect.top > spaceBelow
  // The list is at least as wide as the trigger and grows to fit its longest
  // option, like a native select: up to 20rem, or to the viewport edge when
  // the trigger itself is sized to its label.
  const room = window.innerWidth - rect.left - 8
  const cap = props.autoWidth ? room : Math.min(room, 320)
  panelStyle.value = {
    position: 'fixed',
    left: `${rect.left}px`,
    minWidth: `${rect.width}px`,
    width: 'max-content',
    maxWidth: `${Math.max(rect.width, cap)}px`,
    ...(openUp
      ? { bottom: `${window.innerHeight - rect.top + 4}px`, maxHeight: `${Math.min(panelMax, rect.top - 8)}px` }
      : { top: `${rect.bottom + 4}px`, maxHeight: `${Math.min(panelMax, spaceBelow - 8)}px` })
  }
}

function firstEnabled(from = 0, step = 1) {
  const list = navOptions.value
  for (let i = from; i >= 0 && i < list.length; i += step) {
    if (!list[i].disabled) return i
  }
  return -1
}

function scrollActiveIntoView() {
  nextTick(() => {
    const el = activeOptionId.value && document.getElementById(activeOptionId.value)
    el?.scrollIntoView?.({ block: 'nearest' })
  })
}

function setActive(index) {
  if (index < 0) return
  activeIndex.value = index
  scrollActiveIntoView()
}

async function openPanel() {
  if (props.disabled || open.value) return
  search.value = ''
  open.value = true
  const selected = navOptions.value.findIndex(o =>
    o.clear ? !hasValue.value : o.value === props.modelValue
  )
  activeIndex.value = selected >= 0 && !navOptions.value[selected].disabled ? selected : firstEnabled()
  computePosition()
  await nextTick()
  searchInput.value?.focus()
  scrollActiveIntoView()
}

function closePanel({ focusTrigger = false } = {}) {
  open.value = false
  typeahead = ''
  if (focusTrigger) buttonRef.value?.focus()
}

function toggleOpen() {
  if (open.value) closePanel()
  else openPanel()
}

function select(value) {
  const next = value === null ? '' : value
  emit('update:modelValue', next)
  emit('change', next)
  closePanel({ focusTrigger: true })
}

function selectClear() {
  select(null)
}

function selectActive() {
  const opt = navOptions.value[activeIndex.value]
  if (opt && !opt.disabled) select(opt.value)
}

// Arrow keys move the active option without wrapping; returns true when handled.
function moveActive(key) {
  const last = navOptions.value.length - 1
  if (key === 'ArrowDown') {
    const next = firstEnabled(activeIndex.value + 1)
    setActive(next >= 0 ? next : activeIndex.value)
  } else if (key === 'ArrowUp') {
    const prev = firstEnabled(activeIndex.value - 1, -1)
    setActive(prev >= 0 ? prev : activeIndex.value)
  } else if (key === 'Home') {
    setActive(firstEnabled())
  } else if (key === 'End') {
    setActive(firstEnabled(last, -1))
  } else {
    return false
  }
  return true
}

let typeahead = ''
let typeaheadTimer = null

function onTypeahead(char) {
  clearTimeout(typeaheadTimer)
  typeaheadTimer = setTimeout(() => { typeahead = '' }, 500)
  const repeated = typeahead === char
  typeahead = repeated ? char : typeahead + char
  const list = navOptions.value
  const startAt = repeated || typeahead.length === 1 ? activeIndex.value + 1 : activeIndex.value
  for (let step = 0; step < list.length; step++) {
    const i = (Math.max(startAt, 0) + step) % list.length
    if (!list[i].disabled && list[i].label.toLowerCase().startsWith(typeahead)) {
      setActive(i)
      return
    }
  }
}

const isPrintable = (event) =>
  event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey

function onTriggerKeydown(event) {
  if (props.disabled) return
  const { key } = event

  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Home', 'End'].includes(key)) {
      event.preventDefault()
      openPanel().then(() => {
        if (key === 'Home' || key === 'End') moveActive(key)
      })
    } else if (isPrintable(event)) {
      event.preventDefault()
      openPanel().then(() => {
        if (showSearch.value) search.value = event.key
        else onTypeahead(event.key.toLowerCase())
      })
    }
    return
  }

  if (key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closePanel()
  } else if (key === 'Enter' || key === ' ') {
    event.preventDefault()
    selectActive()
  } else if (key === 'Tab') {
    closePanel()
  } else if (moveActive(key)) {
    event.preventDefault()
  } else if (isPrintable(event)) {
    event.preventDefault()
    onTypeahead(event.key.toLowerCase())
  }
}

function onSearchKeydown(event) {
  const { key } = event
  if (key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closePanel({ focusTrigger: true })
  } else if (key === 'Enter') {
    event.preventDefault()
    selectActive()
  } else if (key === 'ArrowDown' || key === 'ArrowUp') {
    event.preventDefault()
    moveActive(key)
  }
}

// Typing in the search box makes the first match active.
watch(search, () => {
  if (!open.value) return
  const firstMatch = filteredOptions.value.find(o => !o.disabled)
  activeIndex.value = firstMatch ? firstMatch.index : firstEnabled()
})

function onFocusOut(event) {
  const next = event.relatedTarget
  if (!next || !open.value) return
  const inside = next.closest?.(`[data-base-select="${uid}"], [data-base-select-panel="${uid}"]`)
  if (!inside) closePanel()
}

function onAdd() {
  open.value = false
  emit('add')
}

function onManage() {
  open.value = false
  emit('manage')
}

function handleClickOutside(event) {
  const inWrapper = event.target.closest(`[data-base-select="${uid}"]`)
  const inPanel = event.target.closest(`[data-base-select-panel="${uid}"]`)
  if (!inWrapper && !inPanel && open.value) open.value = false
}

function onReposition() {
  if (open.value) computePosition()
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('scroll', onReposition, true)
    window.addEventListener('resize', onReposition)
  } else {
    window.removeEventListener('scroll', onReposition, true)
    window.removeEventListener('resize', onReposition)
  }
})

onMounted(() => document.addEventListener('click', handleClickOutside))
onUnmounted(() => {
  clearTimeout(typeaheadTimer)
  document.removeEventListener('click', handleClickOutside)
  window.removeEventListener('scroll', onReposition, true)
  window.removeEventListener('resize', onReposition)
})
</script>
