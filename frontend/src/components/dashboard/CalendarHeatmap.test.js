import { expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import CalendarHeatmap from './CalendarHeatmap.vue'

vi.mock('vue-router', async importOriginal => ({ ...(await importOriginal()), useRouter: () => ({ push: vi.fn() }) }))

it('numbers every day, traded or not, and marks today inside its own cell', () => {
  setActivePinia(createPinia())
  const now = new Date()
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const wrapper = mount(CalendarHeatmap, { props: { dailyPnL: [] } })
  const days = wrapper.findAll('button')
  expect(days).toHaveLength(daysInMonth)
  expect(days.map(day => day.text())).toEqual(Array.from({ length: daysInMonth }, (_, i) => String(i + 1)))

  const today = wrapper.get('[data-today="true"]')
  expect(today.text()).toBe(String(now.getDate()))
  expect(today.attributes('aria-current')).toBe('date')
  expect(today.classes()).toContain('ring-inset')
  // No marker positioned outside the cell edges.
  expect(wrapper.find('[class*="-right-"]').exists()).toBe(false)
})
