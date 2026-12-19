// Helpers for driving the shared BaseSelect dropdown in component tests.
// They go through the component's own events, the same ones a pick from the
// open list fires, so tests don't depend on the teleported panel markup.
import { nextTick } from 'vue'
import BaseSelect from '@/components/common/BaseSelect.vue'

// `selector` may match the dropdown's wrapper or its trigger button (where
// `id` and `aria-*` land). Without one, `index` picks the nth dropdown.
export function findSelect(wrapper, selector, index = 0) {
  const all = wrapper.findAllComponents(BaseSelect)
  const matches = selector
    ? all.filter(select => {
      // A stubbed BaseSelect has no trigger; its attributes sit on the stub root.
      const trigger = select.find('button')
      return select.element.matches?.(selector) || (trigger.exists() && trigger.element.matches(selector))
    })
    : all
  const found = matches[index]
  if (!found) throw new Error(`No BaseSelect matches ${selector || `index ${index}`}`)
  return found
}

export async function pick(wrapper, selector, value, index = 0) {
  const select = findSelect(wrapper, selector, index)
  select.vm.$emit('update:modelValue', value)
  select.vm.$emit('change', value)
  await nextTick()
}

export const selectedValue = (wrapper, selector, index = 0) => findSelect(wrapper, selector, index).props('modelValue')
export const optionsOf = (wrapper, selector, index = 0) => findSelect(wrapper, selector, index).props('options')

// A handle with the small slice of the native <select> wrapper API tests
// used: `setValue`, the current `value`, and the option `labels`.
export function selectHandle(wrapper, selector, index = 0) {
  const select = findSelect(wrapper, selector, index)
  const { valueKey, labelKey } = select.props()
  return {
    component: select,
    async setValue(value) {
      select.vm.$emit('update:modelValue', value)
      select.vm.$emit('change', value)
      await nextTick()
    },
    get value() { return select.props('modelValue') },
    get disabled() { return select.props('disabled') },
    labels: () => select.props('options')
      .flatMap(option => Array.isArray(option?.options) ? option.options : [option])
      .map(option => option !== null && typeof option === 'object' ? String(option[labelKey] ?? option[valueKey]) : String(option))
  }
}
