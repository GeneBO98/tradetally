import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BaseDatePicker from './BaseDatePicker.vue'

// Pin the locale so the tests read the same on any machine.
const locale = vi.hoisted(() => ({ dayFirst: false, uses24h: false }))
vi.mock('@/utils/dateInput', async importOriginal => ({
  ...(await importOriginal()),
  localeDayFirst: () => locale.dayFirst,
  localeUses24h: () => locale.uses24h
}))

const panel = () => document.querySelector('[data-anchored-panel]')
const cell = iso => document.querySelector(`[data-date="${iso}"]`)
const mountPicker = (props = {}, attrs = {}) => mount(BaseDatePicker, {
  props: { modelValue: '2026-12-18', ...props },
  attrs: { id: 'when', ...attrs },
  attachTo: document.body
})
async function type(wrapper, text, commitWith = 'change') {
  const input = wrapper.find('input')
  input.element.value = text
  await input.trigger('input')
  if (commitWith === 'change') await input.trigger('change')
  else await input.trigger('keydown', { key: commitWith })
  return input
}

describe('BaseDatePicker', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 18, 10))
  })
  afterEach(() => {
    locale.dayFirst = false
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('shows the value in words and keeps the id and required on the text field', () => {
    const wrapper = mountPicker({ required: true })
    const input = wrapper.find('input#when')
    expect(input.element.value).toBe('Dec 18, 2026')
    expect(input.attributes('required')).toBeDefined()
    expect(wrapper.find('input[type="date"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('commits a typed date once, when the field is left', async () => {
    const wrapper = mountPicker()
    const input = wrapper.find('input')
    input.element.value = '1/5/2026'
    await input.trigger('input')
    expect(wrapper.emitted('change')).toBeUndefined()
    await input.trigger('change')
    expect(wrapper.emitted('update:modelValue')).toEqual([['2026-01-05']])
    expect(wrapper.emitted('change')).toEqual([['2026-01-05']])
    expect(input.element.value).toBe('Jan 05, 2026')
    wrapper.unmount()
  })

  it('applies a typed date before the parent sees Enter', async () => {
    const seen = []
    const wrapper = mount({
      components: { BaseDatePicker },
      data: () => ({ date: '2026-12-18' }),
      methods: { apply() { seen.push(this.date) } },
      template: '<BaseDatePicker id="when" v-model="date" @keydown.enter="apply" />'
    }, { attachTo: document.body })
    await type(wrapper, '2026-11-02', 'Enter')
    expect(seen).toEqual(['2026-11-02'])
    wrapper.unmount()
  })

  it('flags text that is not a date and does not change the value', async () => {
    const wrapper = mountPicker()
    const input = await type(wrapper, 'next tuesday')
    expect(input.element.validationMessage).toBe('Enter a date like Dec 18, 2026.')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    wrapper.unmount()
  })

  it('reads numeric dates in the locale order', async () => {
    const us = mountPicker()
    await type(us, '3/4/2026')
    expect(us.emitted('change')).toEqual([['2026-03-04']])
    us.unmount()
    locale.dayFirst = true
    const gb = mountPicker()
    await type(gb, '3/4/2026')
    expect(gb.emitted('change')).toEqual([['2026-04-03']])
    gb.unmount()
  })

  it('marks bad text as invalid until a new value arrives from outside', async () => {
    const wrapper = mountPicker()
    const input = await type(wrapper, 'next tuesday')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.classes()).toContain('!border-red-500')
    await wrapper.setProps({ modelValue: '2026-01-05' })
    expect(input.element.value).toBe('Jan 05, 2026')
    expect(input.attributes('aria-invalid')).toBeUndefined()
    expect(input.element.validationMessage).toBe('')
    wrapper.unmount()
  })

  it('flags a typed date outside min and max, and treats an empty bound as none', async () => {
    const wrapper = mountPicker({ min: '2026-12-01', max: '' })
    const input = await type(wrapper, '2026-11-30')
    expect(input.element.validationMessage).toBe('Choose a date on or after Dec 01, 2026.')
    await type(wrapper, '2030-01-01')
    expect(input.element.validationMessage).toBe('')
    expect(wrapper.emitted('change')).toEqual([['2030-01-01']])
    wrapper.unmount()
  })

  it('a required empty field fails native validation', async () => {
    const wrapper = mountPicker({ modelValue: '', required: true })
    expect(wrapper.find('input').element.checkValidity()).toBe(false)
    wrapper.unmount()
  })

  it('picks a day from the calendar and disables days out of range', async () => {
    const wrapper = mountPicker({ max: '2026-12-20' })
    await wrapper.find('input').trigger('click')
    expect(panel()).not.toBeNull()
    expect(cell('2026-12-21').getAttribute('aria-disabled')).toBe('true')
    cell('2026-12-21').click()
    expect(wrapper.emitted('change')).toBeUndefined()
    cell('2026-12-03').click()
    await nextTick()
    expect(wrapper.emitted('change')).toEqual([['2026-12-03']])
    expect(panel()).toBeNull()
    wrapper.unmount()
  })

  it('moves by keyboard in the grid and selects with Enter', async () => {
    const wrapper = mountPicker()
    await wrapper.find('input').trigger('keydown', { key: 'ArrowDown' })
    await nextTick()
    const grid = document.querySelector('[role="grid"]')
    for (const key of ['ArrowRight', 'ArrowDown', 'PageDown']) {
      grid.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      await nextTick()
    }
    grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('change')).toEqual([['2027-01-26']])
    wrapper.unmount()
  })

  it('jumps by month and year for dates years back', async () => {
    const wrapper = mountPicker({ modelValue: '' })
    await wrapper.find('input').trigger('click')
    const title = () => document.getElementById(document.querySelector('[role="grid"]').getAttribute('aria-labelledby'))
    title().click()
    await nextTick()
    title().click()
    await nextTick()
    expect(title().textContent.trim()).toBe('2016 – 2027')
    document.querySelector('[data-key="y-2019"]').click()
    await nextTick()
    document.querySelector('[data-key="m-3"]').click()
    await nextTick()
    cell('2019-03-14').click()
    await nextTick()
    expect(wrapper.emitted('change')).toEqual([['2019-03-14']])
    wrapper.unmount()
  })

  it('Escape closes only the picker', async () => {
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    const wrapper = mountPicker()
    await wrapper.find('input').trigger('click')
    await wrapper.find('input').trigger('keydown', { key: 'Escape' })
    expect(panel()).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    document.removeEventListener('keydown', outer)
    wrapper.unmount()
  })

  it('offers Clear unless the field is required', async () => {
    const wrapper = mountPicker()
    await wrapper.find('input').trigger('click')
    const clear = [...panel().querySelectorAll('button')].find(b => b.textContent.trim() === 'Clear')
    clear.click()
    await nextTick()
    expect(wrapper.emitted('change')).toEqual([['']])
    wrapper.unmount()

    const required = mountPicker({ required: true })
    await required.find('input').trigger('click')
    expect([...panel().querySelectorAll('button')].some(b => b.textContent.trim() === 'Clear')).toBe(false)
    required.unmount()
  })

  it('shows the date part of a timestamp value', () => {
    const wrapper = mountPicker({ modelValue: '2026-03-04T00:00:00.000Z' })
    expect(wrapper.find('input').element.value).toBe('Mar 04, 2026')
    wrapper.unmount()
  })
})
