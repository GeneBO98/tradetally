import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import TransactionForm from '@/components/cashflow/TransactionForm.vue'

describe('TransactionForm', () => {
  const draft = () => ({ accountId: 'a1', type: 'deposit', amount: '', date: '2026-12-01', description: '' })
  const mountForm = (props = {}) => mount(TransactionForm, {
    props: { modelValue: draft(), accounts: [{ id: 'a1', accountName: 'Main' }], ...props },
    global: { plugins: [createPinia()], stubs: { BaseSelect: true, BaseDatePicker: true } }
  })

  it('writes to the draft the page owns, so card and dialog share it', async () => {
    const modelValue = draft()
    const wrapper = mountForm({ modelValue })
    await wrapper.find('input[type="number"]').setValue('250')
    expect(Number(modelValue.amount)).toBe(250)
  })

  it('submits once and is blocked without an account', async () => {
    const wrapper = mountForm()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('submit')).toHaveLength(1)
    const blocked = mountForm({ modelValue: { ...draft(), accountId: '' } })
    expect(blocked.find('button[type="submit"]').attributes('disabled')).toBeDefined()
  })
})
