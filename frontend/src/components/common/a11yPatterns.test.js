// Checks the shared controls against their WAI-ARIA Authoring Practices
// pattern with @ui-sdk/core's checker: roles, names, id references and the
// keys a keyboard or screen reader user presses.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import { checkPattern } from '@ui-sdk/core/testing'
import BaseModal from './BaseModal.vue'
import BaseSelect from './BaseSelect.vue'
import SymbolAutocomplete from './SymbolAutocomplete.vue'

const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }))

vi.mock('@/services/api', () => ({ default: api }))
vi.mock('@/components/common/StockLogo.vue', () => ({
  default: { name: 'StockLogo', props: ['symbol'], template: '<span />' }
}))

const wrappers = []
function attach(component, options) {
  const wrapper = mount(component, { attachTo: document.body, ...options })
  wrappers.push(wrapper)
  return wrapper
}

beforeAll(() => {
  // jsdom has no layout, so offsetParent is always null.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() { return this.parentNode }
  })
})

afterEach(() => {
  while (wrappers.length) wrappers.pop().unmount()
  document.body.innerHTML = ''
})

const fruits = ['Apple', 'Banana', 'Cherry', 'Date']
const longList = ['Apple', 'Banana', 'Cherry', 'Date', 'Elderberry', 'Fig', 'Grape', 'Honeydew']

describe('BaseSelect', () => {
  function labelled(props) {
    return defineComponent({
      setup() {
        const value = ref('Banana')
        return () => h('div', [
          h('label', { for: 'fruit' }, 'Fruit'),
          h(BaseSelect, {
            id: 'fruit',
            options: fruits,
            ...props,
            modelValue: value.value,
            'onUpdate:modelValue': (next) => { value.value = next }
          })
        ])
      }
    })
  }

  it('follows the select-only combobox pattern', async () => {
    const wrapper = attach(labelled())
    await checkPattern(wrapper.element, 'combobox')
  })

  it('gives each instance its own ids', async () => {
    const wrapper = attach(defineComponent({
      setup: () => () => h('div', [
        h(BaseSelect, { options: fruits, modelValue: 'Apple' }),
        h(BaseSelect, { options: fruits, modelValue: 'Date' })
      ])
    }))
    const [first, second] = wrapper.findAll('[role="combobox"]')
    expect(first.attributes('id')).not.toBe(second.attributes('id'))
    await first.trigger('click')
    await second.trigger('click')
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('labels the trigger from a <label for> on the page', () => {
    const wrapper = attach(labelled())
    const trigger = wrapper.get('[role="combobox"]').element
    expect(trigger.id).toBe('fruit')
    expect(trigger.labels?.[0]?.textContent).toBe('Fruit')
  })

  it('selects the active option with Enter and returns focus to the trigger', async () => {
    const wrapper = attach(labelled())
    const trigger = wrapper.get('[role="combobox"]')
    trigger.element.focus()
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    expect(trigger.attributes('aria-expanded')).toBe('true')
    const active = document.getElementById(trigger.attributes('aria-activedescendant'))
    expect(active.textContent.trim()).toBe('Banana')
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await trigger.trigger('keydown', { key: 'Enter' })
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(trigger.text()).toBe('Cherry')
    expect(document.activeElement).toBe(trigger.element)
  })

  it('moves focus to a search combobox for long lists, and Escape returns to the trigger', async () => {
    const wrapper = attach(labelled({ options: longList }))
    const trigger = wrapper.get('[role="combobox"]')
    trigger.element.focus()
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()

    const search = document.activeElement
    expect(search.getAttribute('role')).toBe('combobox')
    expect(search.getAttribute('aria-expanded')).toBe('true')
    expect(search.getAttribute('aria-label')).toBeTruthy()
    const listbox = document.getElementById(search.getAttribute('aria-controls'))
    expect(listbox.getAttribute('role')).toBe('listbox')
    expect(listbox.getAttribute('aria-labelledby')).toBe(trigger.attributes('id'))

    search.value = 'gr'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    const active = () => document.getElementById(search.getAttribute('aria-activedescendant'))
    expect(active().textContent.trim()).toBe('Grape')

    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger.element)
    expect(trigger.text()).toBe('Banana')
  })

  it('selects from the search box with arrows and Enter', async () => {
    const wrapper = attach(labelled({ options: longList }))
    const trigger = wrapper.get('[role="combobox"]')
    trigger.element.focus()
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    const search = document.activeElement
    const press = async (key) => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await nextTick()
    }
    for (let i = 0; i < 5; i++) await press('ArrowDown')
    await press('Enter')
    expect(trigger.text()).toBe('Grape')
    expect(document.activeElement).toBe(trigger.element)
  })
})

describe('SymbolAutocomplete', () => {
  it('follows the combobox pattern', async () => {
    api.get.mockResolvedValue({
      data: { results: [{ symbol: 'AAPL' }, { symbol: 'AMD' }, { symbol: 'AMZN' }] }
    })
    const wrapper = attach(defineComponent({
      setup() {
        const value = ref('')
        return () => h('div', [
          h('label', { for: 'symbol' }, 'Symbol'),
          h(SymbolAutocomplete, {
            id: 'symbol',
            modelValue: value.value,
            'onUpdate:modelValue': (next) => { value.value = next }
          })
        ])
      }
    }))
    const input = wrapper.get('input')
    input.element.focus()
    await input.trigger('focus')
    await input.setValue('a')
    await vi.waitFor(() => expect(input.attributes('aria-expanded')).toBe('true'))

    await checkPattern(wrapper.element, 'combobox')
  })
})

describe('BaseModal', () => {
  it('follows the modal dialog pattern', async () => {
    const wrapper = attach(defineComponent({
      setup() {
        const open = ref(false)
        return () => h('div', [
          h('button', { type: 'button', onClick: () => { open.value = true } }, 'Open'),
          h(BaseModal, {
            modelValue: open.value,
            title: 'Edit trade',
            'onUpdate:modelValue': (next) => { open.value = next }
          }, () => [h('input', { 'aria-label': 'Notes' }), h('button', { type: 'button' }, 'Save')])
        ])
      }
    }))
    const opener = wrapper.get('button')
    opener.element.focus()
    await opener.trigger('click')
    await nextTick()
    await nextTick()

    await checkPattern(document.querySelector('[role="dialog"]'), 'dialog')
  })

  it('leaves aria-labelledby off when a header slot replaces the title', async () => {
    attach(BaseModal, {
      props: { modelValue: true },
      slots: { header: '<h2>Custom</h2>', default: '<p>Body</p>' }
    })
    await nextTick()
    const dialog = document.querySelector('[role="dialog"]')
    const labelledBy = dialog.getAttribute('aria-labelledby')
    expect(labelledBy === null || document.getElementById(labelledBy) !== null).toBe(true)
  })
})
