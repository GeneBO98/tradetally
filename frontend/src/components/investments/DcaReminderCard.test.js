import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const mocks = vi.hoisted(() => ({
  dcaReminder: null,
  saveDcaReminder: vi.fn(),
  completeDcaReminder: vi.fn(),
  deleteDcaReminder: vi.fn(),
  showSuccess: vi.fn(),
  showError: vi.fn()
}))

const dcaReminderRef = ref(null)

vi.mock('@/stores/investments', () => ({
  useInvestmentsStore: () => ({
    get dcaReminder() {
      return dcaReminderRef.value
    },
    saveDcaReminder: mocks.saveDcaReminder,
    completeDcaReminder: mocks.completeDcaReminder,
    deleteDcaReminder: mocks.deleteDcaReminder
  })
}))

vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({
    showSuccess: mocks.showSuccess,
    showError: mocks.showError
  })
}))

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({
    formatCurrency: (val) => `$${Number(val || 0).toFixed(2)}`
  })
}))

import DcaReminderCard from './DcaReminderCard.vue'
import { pick, selectHandle, optionsOf, selectedValue } from '@/test/baseSelect'

describe('DcaReminderCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dcaReminderRef.value = null
  })

  it('renders empty state and saves a new DCA reminder schedule', async () => {
    mocks.saveDcaReminder.mockImplementation(async (payload) => {
      dcaReminderRef.value = {
        id: 'rem-1',
        ...payload,
        symbols: ['VOO', 'QQQ'],
        status: 'upcoming',
        days_until_due: 7,
        is_due: false
      }
      return dcaReminderRef.value
    })

    const wrapper = mount(DcaReminderCard)
    expect(wrapper.text()).toContain('Not set')
    expect(wrapper.text()).toContain('Set Up DCA Reminder')

    await wrapper.find('button').trigger('click')
    await pick(wrapper, '#dca-cadence', 'biweekly')
    await wrapper.find('#dca-next-due-date').setValue('2026-12-21')
    await wrapper.find('#dca-amount').setValue('500')
    await wrapper.find('#dca-symbols').setValue('VOO, QQQ')
    await wrapper.find('#dca-notes').setValue('Roth IRA')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mocks.saveDcaReminder).toHaveBeenCalledWith({
      cadence: 'biweekly',
      next_due_date: '2026-12-21',
      amount: 500,
      symbols: 'VOO, QQQ',
      notes: 'Roth IRA',
      enabled: true,
      notify_in_app: true
    })
    expect(wrapper.emitted('updated')).toBeTruthy()
    expect(wrapper.text()).toContain('Upcoming')
  })

  it('shows due callout, marks completed, and emits add-position when due today', async () => {
    dcaReminderRef.value = {
      id: 'rem-1',
      enabled: true,
      cadence: 'monthly',
      next_due_date: '2026-12-07',
      amount: 500,
      symbols: ['VOO'],
      notes: 'Monthly buy',
      notify_in_app: true,
      status: 'due_today',
      days_until_due: 0,
      is_due: true
    }

    mocks.completeDcaReminder.mockResolvedValue({
      ...dcaReminderRef.value,
      next_due_date: '2027-01-07',
      status: 'upcoming',
      days_until_due: 31,
      is_due: false
    })

    const wrapper = mount(DcaReminderCard)
    expect(wrapper.text()).toContain('Due today')
    expect(wrapper.text()).toContain('Your DCA contribution is due today.')

    const buttons = wrapper.findAll('button')
    const markCompleteBtn = buttons.find(b => b.text().includes('Mark Completed'))
    const addPositionBtn = buttons.find(b => b.text().includes('Add Position'))

    await addPositionBtn.trigger('click')
    expect(wrapper.emitted('add-position')).toBeTruthy()

    await markCompleteBtn.trigger('click')
    await flushPromises()
    expect(mocks.completeDcaReminder).toHaveBeenCalled()
    expect(wrapper.emitted('updated')).toBeTruthy()
  })
})
