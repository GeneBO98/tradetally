import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import BaseTimePicker from './BaseTimePicker.vue'

// Pin the locale so the tests read the same on any machine.
const locale = vi.hoisted(() => ({ dayFirst: false, uses24h: false }))
vi.mock('@/utils/dateInput', async importOriginal => ({
  ...(await importOriginal()),
  localeDayFirst: () => locale.dayFirst,
  localeUses24h: () => locale.uses24h
}))

const list = () => document.querySelector('[role="listbox"]')
const mountPicker = (props = {}) => mount(BaseTimePicker, {
  props: { modelValue: '09:30', ...props },
  attrs: { id: 'sync-time', 'data-testid': 'sync-time' },
  attachTo: document.body
})

describe('BaseTimePicker', () => {
  afterEach(() => {
    locale.uses24h = false
    setActivePinia(undefined)
    document.body.innerHTML = ''
  })

  it('shows 24-hour time where the locale uses it', () => {
    locale.uses24h = true
    const wrapper = mountPicker({ modelValue: '21:05' })
    expect(wrapper.find('input').element.value).toBe('21:05')
    wrapper.unmount()
  })

  it('follows the 12/24-hour choice in Profile over the locale', async () => {
    setActivePinia(createPinia())
    useAuthStore().user = { settings: { time_display_format: '24h' } }
    const wrapper = mountPicker({ modelValue: '21:05' })
    const input = wrapper.find('input')
    expect(input.element.value).toBe('21:05')
    useAuthStore().user = { settings: { time_display_format: '12h' } }
    await nextTick()
    expect(input.element.value).toBe('9:05 PM')
    wrapper.unmount()
  })

  it('shows 12-hour time and keeps id, test id and required on the field', () => {
    const wrapper = mountPicker({ required: true, modelValue: '21:05:00' })
    const input = wrapper.find('[data-testid="sync-time"]')
    expect(input.attributes('id')).toBe('sync-time')
    expect(input.element.value).toBe('9:05 PM')
    expect(input.attributes('required')).toBeDefined()
    wrapper.unmount()
  })

  it('commits any typed minute once, when the field is left', async () => {
    const wrapper = mountPicker()
    const input = wrapper.find('input')
    input.element.value = '4:07 pm'
    await input.trigger('input')
    expect(wrapper.emitted('change')).toBeUndefined()
    await input.trigger('change')
    expect(wrapper.emitted('change')).toEqual([['16:07']])
    expect(input.element.value).toBe('4:07 PM')
    wrapper.unmount()
  })

  it('flags text that is not a time', async () => {
    const wrapper = mountPicker()
    const input = wrapper.find('input')
    input.element.value = 'after lunch'
    await input.trigger('input')
    await input.trigger('change')
    expect(input.element.validationMessage).toBe('Enter a time like 9:30 AM.')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    wrapper.unmount()
  })

  it('picks from the list with the keyboard', async () => {
    const wrapper = mountPicker()
    const input = wrapper.find('input')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(list()).not.toBeNull()
    expect(input.attributes('aria-activedescendant')).toBe(document.querySelector('[data-time="09:30"]').id)
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('change')).toEqual([['09:45']])
    expect(list()).toBeNull()
    wrapper.unmount()
  })

  it('picks with a click and Escape closes only the list', async () => {
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    const wrapper = mountPicker()
    await wrapper.find('input').trigger('click')
    await wrapper.find('input').trigger('keydown', { key: 'Escape' })
    expect(list()).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    await wrapper.find('input').trigger('click')
    document.querySelector('[data-time="18:00"]').click()
    await nextTick()
    expect(wrapper.emitted('change')).toEqual([['18:00']])
    document.removeEventListener('keydown', outer)
    wrapper.unmount()
  })

  it('Enter on the list without arrowing keeps the value', async () => {
    const wrapper = mountPicker({ modelValue: '09:37' })
    const input = wrapper.find('input')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(list()).not.toBeNull()
    await input.trigger('keydown', { key: 'Enter' })
    expect(list()).toBeNull()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(input.element.value).toBe('9:37 AM')
    wrapper.unmount()
  })

  it('Enter picks the option reached with the arrow keys', async () => {
    const wrapper = mountPicker({ modelValue: '09:37' })
    const input = wrapper.find('input')
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('change')).toEqual([['09:45']])
    wrapper.unmount()
  })

  it('an empty field stays empty when the list is opened and closed with Enter', async () => {
    const wrapper = mountPicker({ modelValue: '' })
    const input = wrapper.find('input')
    await input.trigger('click')
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(input.element.value).toBe('')
    wrapper.unmount()
  })

  it('marks bad text as invalid until a new value arrives from outside', async () => {
    const wrapper = mountPicker()
    const input = wrapper.find('input')
    input.element.value = 'after lunch'
    await input.trigger('input')
    await input.trigger('change')
    expect(input.attributes('aria-invalid')).toBe('true')
    await wrapper.setProps({ modelValue: '14:00' })
    expect(input.element.value).toBe('2:00 PM')
    expect(input.attributes('aria-invalid')).toBeUndefined()
    wrapper.unmount()
  })
})
