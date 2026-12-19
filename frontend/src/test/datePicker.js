// Helpers for setting the shared date and time fields in component tests.
// They type into the field and commit it the way a trader does (typing, then
// leaving the field), so the component's own parsing and events run.
import { nextTick } from 'vue'
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import BaseTimePicker from '@/components/common/BaseTimePicker.vue'

async function typeAndCommit(wrapper, selector, text) {
  const input = wrapper.find(selector)
  if (!input.exists()) throw new Error(`No field matches ${selector}`)
  input.element.value = text
  await input.trigger('input')
  await input.trigger('change')
  await nextTick()
  return input
}

// `iso` is YYYY-MM-DD, or '' to clear the field.
export const setDate = (wrapper, selector, iso) => typeAndCommit(wrapper, selector, iso)

// `time` is HH:MM, or '' to clear the field.
export const setTime = (wrapper, selector, time) => typeAndCommit(wrapper, selector, time)

// For shallow mounts, where the pickers are stubs: emit what a pick emits.
// `selector` may match the picker's wrapper or its text field; without one,
// `index` picks the nth date picker.
function findPicker(wrapper, component, selector, index) {
  const all = wrapper.findAllComponents(component)
  const matches = selector
    ? all.filter(picker => {
      const field = picker.find('input')
      return picker.element.matches?.(selector) || (field.exists() && field.element.matches(selector))
    })
    : all
  const found = matches[index]
  if (!found) throw new Error(`No ${component.__name || 'picker'} matches ${selector || `index ${index}`}`)
  return found
}

async function emitPick(picker, value) {
  picker.vm.$emit('update:modelValue', value)
  picker.vm.$emit('change', value)
  await nextTick()
}

export const pickDate = (wrapper, selector, iso, index = 0) =>
  emitPick(findPicker(wrapper, BaseDatePicker, selector, index), iso)

export const pickTime = (wrapper, selector, time, index = 0) =>
  emitPick(findPicker(wrapper, BaseTimePicker, selector, index), time)
