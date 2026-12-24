import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { bigLossSentence, countNote, styleSentence } from '@/utils/behaviorStory'
import BehaviorOverview from './BehaviorOverview.vue'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
vi.mock('@/composables/useCurrencyFormatter', () => ({ useCurrencyFormatter: () => ({
  formatCurrency: v => `$${Math.abs(v).toFixed(2)}`, formatSignedCurrency: v => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`
}) }))

const band = (hold_time, trade_count, net_pnl = 0) => ({ hold_time, trade_count, wins: trade_count, losses: 0, net_pnl, win_rate: trade_count ? 1 : null })
const losses = (changes = {}) => ({
  count: 20, followed: 4, trade_count: 8, lost_count: 5, follow_up_pnl: -900, first_reentry_minutes: 3,
  day_count: 2, last_date: '2026-01-07', sensitivity: 'medium', rule: 'The rule.', ...changes
})
const overview = (changes = {}) => ({
  trade_count: 200,
  win_loss: { wins: 120, losses: 80, net_pnl: 400, avg_win: 40, avg_loss: 50, win_rate: 0.6, break_even_win_rate: 5 / 9 },
  big_losses: losses(),
  style: {
    active_days: 50, trades_per_active_day: 4, median_hold_minutes: 5, usual_size: 1000, low_size: 400, high_size: 2000,
    hold_bands: [band('< 15 min', 150, 500), band('15 min-4 hours', 49, -100), band('4-24 hours', 1), band('1-7 days', 0), band('1+ weeks', 0)]
  },
  ...changes
})
const RouterLink = { name: 'RouterLink', props: ['to'], template: '<a><slot /></a>' }
const render = async (data, filters = {}) => {
  api.get.mockResolvedValue({ data: { data } })
  const wrapper = mount(BehaviorOverview, { props: { filters }, global: { stubs: { RouterLink } } })
  await flushPromises()
  return wrapper
}
beforeEach(() => api.get.mockReset())

it('states what happened after big losses, with trades lost and the first wait', async () => {
  const wrapper = await render(overview())
  expect(wrapper.get('[data-testid="big-losses"]').text()).toBe('4 of your 20 big losses were followed by revenge trades, on 2 days, most recently Jan 7, 2026.')
  const facts = wrapper.get('dl').text()
  expect(facts).toContain('5 of 8')
  expect(facts).toContain('3 minutes')
  expect(facts).toContain('-$900.00')
  expect(wrapper.text()).not.toMatch(/risk score|confidence|personality/i)
  await wrapper.findAll('button').find(b => b.text() === 'See each one').trigger('click')
  await wrapper.findAll('button').find(b => b.text() === 'Change how strict this is').trigger('click')
  expect(Object.keys(wrapper.emitted())).toEqual(expect.arrayContaining(['open-patterns', 'open-settings']))
})

it('links each hold time to exactly the trades it counted', async () => {
  const wrapper = await render(overview(), { startDate: '2026-01-01', endDate: '', accounts: 'A' })
  expect(api.get).toHaveBeenCalledWith('/behavioral-analytics/overview?startDate=2026-01-01&accounts=A')
  const links = wrapper.findAllComponents(RouterLink)
  expect(links.map(link => link.props('to').query.holdTime)).toEqual(['< 15 min', '15 min-4 hours', '4-24 hours'])
  expect(links[0].props('to')).toEqual({ path: '/trades', query: { startDate: '2026-01-01', accounts: 'A', status: 'closed', holdTime: '< 15 min' } })
  expect(wrapper.get('tbody').text()).toContain('<1%')
})

it('leaves out figures it cannot work out', async () => {
  const data = overview({ big_losses: losses({ count: 0, followed: 0, trade_count: 0 }) })
  data.win_loss = { ...data.win_loss, avg_loss: null, break_even_win_rate: null }
  data.style.usual_size = null
  const wrapper = await render(data)
  expect(wrapper.text()).toContain('No loss in this period was big enough to count.')
  expect(wrapper.findAll('button').some(b => b.text() === 'See each one')).toBe(false)
  expect(wrapper.text()).not.toMatch(/Average win|Usual position size|NaN|null/)
})

it('says so when there are no trades, and offers a retry when loading fails', async () => {
  expect((await render(overview({ trade_count: 0 }))).text()).toBe('No closed trades in this period.')
  api.get.mockRejectedValueOnce(new Error('offline'))
  const wrapper = mount(BehaviorOverview, { props: { filters: {} }, global: { stubs: { RouterLink } } })
  await flushPromises()
  expect(wrapper.text()).toContain('We could not load your overview.')
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('No closed trades')
})

it('explains why the trade list can show more rows', async () => {
  expect((await render(overview())).text()).not.toContain('left out')
  expect((await render(overview({ no_result_count: 2 }))).text()).toContain('2 closed trades are left out because no profit or loss is recorded.')
  expect(countNote({ no_result_count: 1, multi_leg_count: 3 })).toBe('1 closed trade is left out because no profit or loss is recorded. A trade with several legs counts once here, but the Trades page can list each leg.')
})

it('words single and unusual cases correctly', () => {
  const day = value => value
  expect(bigLossSentence(losses({ count: 1, followed: 0, trade_count: 0 }), day)).toBe('You had 1 big loss and did not follow it with a revenge trade.')
  expect(bigLossSentence(losses({ count: 1, followed: 1, trade_count: 1, day_count: 1 }), day)).toBe('Your 1 big loss was followed by 1 revenge trade, on 2026-01-07.')
  expect(bigLossSentence(losses({ count: 5, followed: 1, day_count: 1 }), day)).toBe('1 of your 5 big losses was followed by revenge trades, on 2026-01-07.')
  expect(bigLossSentence(losses({ count: 0, followed: 0, trade_count: 1, day_count: 1 }), day)).toBe('You made 1 revenge trade on 2026-01-07.')
  expect(styleSentence(overview())).toBe('Most often you hold a trade for under 15 minutes: 150 of 200 trades. A typical trade lasts 5 minutes.')
})
