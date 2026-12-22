import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { bigPicture, habits } from '@/utils/behaviorStory'
import BehaviorPatterns from './BehaviorPatterns.vue'

const money = v => `$${Math.abs(v).toFixed(2)}`
const signed = v => `${v < 0 ? '-' : '+'}${money(v)}`
const format = { money, signed }
vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/composables/useUserTimezone', () => ({ useUserTimezone: () => ({ formatTime: () => '10:00' }) }))
vi.mock('@/composables/useCurrencyFormatter', () => ({ useCurrencyFormatter: () => ({
  formatCurrency: v => `$${Math.abs(v).toFixed(2)}`, formatSignedCurrency: v => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`
}) }))

const same = { strength: 'none', direction: 'same' }
const story = (changes = {}) => ({
  trade_count: 100,
  win_loss: { wins: 60, losses: 40, net_pnl: 400, avg_win: 40, avg_loss: 50, win_rate: 0.6, break_even_win_rate: 5 / 9 },
  hold: { winner_minutes: 10, loser_minutes: 12, ...same },
  after_wins: { streak_length: 3, trade_count: 20, other_count: 70, size_ratio: 1, other_size_ratio: 1, net_pnl: 50, other_net_pnl: 350, result: same, ...same },
  chase: { trade_count: 2, follow_up_pnl: -300, pause_minutes: 120, rule: 'The rule.', episodes: [{
    id: 'a', session_date: '2026-01-05', symbols: ['ABC'], first_loss_pnl: -500, follow_up_pnl: -300, follow_up_count: 2, minutes: 15,
    trades: [{ id: 'a', symbol: 'ABC', pnl: -500, follow_up: false }, { id: 'b', symbol: 'ABC', pnl: -400, follow_up: true }, { id: 'c', symbol: 'ABC', pnl: 100, follow_up: true }]
  }] },
  ...changes
})
const missed = { tradesWithRealPriceData: 0, topMissedTrades: [] }
const find = (facts, id, prices = missed) => habits(facts, prices, format).find(h => h.id === id)

const respond = data => api.get.mockImplementation(async path => ({ data: { data: path.includes('/story') ? data : missed } }))
const render = filters => mount(BehaviorPatterns, {
  props: { filters: filters || {} }, global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, SessionActivityTimeline: true } }
})
beforeEach(() => { api.get.mockReset(); Element.prototype.scrollIntoView = vi.fn() })

it('leads with the headline, the clearest problem and its evidence', async () => {
  respond(story())
  const wrapper = render({ startDate: '2026-01-01', endDate: '2026-01-31', accounts: 'A' })
  await flushPromises()
  expect(api.get.mock.calls[0][0]).toBe('/behavioral-analytics/story?startDate=2026-01-01&endDate=2026-01-31&accounts=A')
  expect(wrapper.text()).toContain('For every $1.00 you win, you give back $0.83.')
  expect(wrapper.get('[data-testid="worst-habit"]').text()).toContain('+$700.00 instead of +$400.00')
  expect(wrapper.text()).toContain('You lost $500.00, then traded ABC 2 more times within 15 minutes. Those lost another $300.00.')
  expect(api.get.mock.calls.some(([path]) => path.includes('session-timeline'))).toBe(false)
  await wrapper.findAll('button').find(b => b.text() === 'See the whole day').trigger('click')
  await flushPromises()
  expect(api.get.mock.calls.at(-1)[0]).toContain('session_date=2026-01-05')
})

it('asks for more trades instead of drawing conclusions from a few', async () => {
  respond(story({ trade_count: 0, win_loss: { wins: 0, losses: 0, net_pnl: 0, avg_win: null, avg_loss: null, win_rate: null, break_even_win_rate: null },
    chase: { trade_count: 0, follow_up_pnl: 0, episodes: [] }, after_wins: { trade_count: 0, other_count: 0, size_ratio: null, other_size_ratio: null, net_pnl: 0, other_net_pnl: 0, result: same, ...same } }))
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain('We need a few more trades first.')
  expect(wrapper.text()).not.toContain('Your habits')
})

it('offers a retry when loading fails', async () => {
  api.get.mockRejectedValueOnce(new Error('offline'))
  const wrapper = render()
  await flushPromises()
  respond(story())
  await wrapper.get('[role="alert"] button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Your habits')
})

it('ignores a slow answer for filters that have since changed', async () => {
  let finishOld
  api.get.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
  const wrapper = render({ accounts: 'old' })
  respond(story())
  await wrapper.setProps({ filters: { accounts: 'new' } })
  await flushPromises()
  finishOld({ data: { data: story({ trade_count: 999 }) } })
  await flushPromises()
  expect(wrapper.text()).toContain('after 100 trades')
})

it('says a losing account loses', () => {
  const facts = story({ win_loss: { wins: 50, losses: 50, net_pnl: -500, avg_win: 40, avg_loss: 50, win_rate: 0.5, break_even_win_rate: 5 / 9 } })
  expect(bigPicture(facts, format).headline).toBe('For every $1.00 you win, you lose $1.25.')
})

it('never calls quick re-entries that made money a cost', () => {
  const facts = story()
  facts.chase.follow_up_pnl = 80
  expect(find(facts, 'chase')).toMatchObject({ status: 'watch', figure: '+$80.00' })
  expect(find(story({ chase: { trade_count: 0, episodes: [] } }), 'chase').status).toBe('good')
})

it('does not blame a bad total the evidence does not support', () => {
  const facts = story()
  facts.after_wins.net_pnl = -900
  const habit = find(facts, 'after_wins')
  expect(habit).toMatchObject({ status: 'unknown', comparison: true })
  expect(habit.figure).toBeUndefined()
  facts.after_wins.result = { strength: 'strong', direction: 'lower' }
  expect(find(facts, 'after_wins')).toMatchObject({ status: 'problem', cost: -900 })
})

it('counts only winners checked against real prices', () => {
  const trade = (real, optimal) => ({ hasRealPriceData: real, potentialAdditionalProfit: { optimal } })
  const few = find(story(), 'early', { tradesWithRealPriceData: 3, topMissedTrades: [trade(true, 10), trade(false, 999)] })
  expect(few.status).toBe('unknown')
  expect(few.answer).toBe('We could only check 3 winners, which is too few to judge.')
  expect(few.trades).toHaveLength(1)
  expect(find(story(), 'early', { tradesWithRealPriceData: 10, topMissedTrades: Array(8).fill(trade(true, 5)) }).status).toBe('watch')
})
