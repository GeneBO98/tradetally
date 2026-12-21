import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import EquityHistoryView from './EquityHistoryView.vue'
import api from '@/services/api'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn(), showDangerConfirmation: vi.fn() })
}))
vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({ formatCurrency: value => `$${Number(value).toFixed(2)}`, currencySymbol: '$' })
}))

const mountView = async () => {
  const wrapper = mount(EquityHistoryView)
  await flushPromises()
  return wrapper
}

// East of UTC a local midnight is still the previous day in UTC; west of UTC a
// date-only string parses to the evening before.
describe.each(['Asia/Tokyo', 'America/Los_Angeles', 'UTC'])('EquityHistoryView in %s', (zone) => {
  beforeEach(() => {
    vi.stubEnv('TZ', zone)
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-15T20:00:00') })
    api.get.mockResolvedValue({ data: { data: [
      { id: 's1', equity_amount: '1000.00', snapshot_date: '2026-03-01', notes: null },
      { id: 's2', equity_amount: '1500.00', snapshot_date: '2026-03-31', notes: null }
    ] } })
    api.post.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('requests the visible weeks and shows each snapshot on its own day', async () => {
    const wrapper = await mountView()

    expect(new Date(2026, 2, 1).getTimezoneOffset() === 0).toBe(zone === 'UTC')
    expect(api.get.mock.calls[0][1].params).toMatchObject({ startDate: '2026-03-01', endDate: '2026-04-04' })
    const days = wrapper.vm.calendarDays
    expect(days.filter(day => day.equity).map(day => [day.day, day.date.getMonth(), day.equity]))
      .toEqual([[1, 2, '1000.00'], [31, 2, '1500.00']])
    expect(days.every(day => Number(day.dateStr.slice(8)) === day.day)).toBe(true)
  })

  it('counts snapshots on the first and last day in the month they belong to', async () => {
    const wrapper = await mountView()

    expect(wrapper.vm.monthStartEquity).toBe('1000.00')
    expect(wrapper.vm.monthEndEquity).toBe('1500.00')
  })

  it('saves to the day that was clicked', async () => {
    const wrapper = await mountView()
    wrapper.vm.selectDay(wrapper.vm.calendarDays.find(day => day.day === 10 && day.isCurrentMonth))
    wrapper.vm.equityForm.amount = '1200'
    await wrapper.vm.saveEquity()

    expect(api.post).toHaveBeenCalledWith('/equity/snapshots', expect.objectContaining({ snapshotDate: '2026-03-10' }))
  })
})
