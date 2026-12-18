import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import DisciplineSimulator from './DisciplineSimulator.vue'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { settings: { display_currency: 'USD' } } }) }))
vi.mock('vue-chartjs', () => ({ Line: { name: 'Line', props: ['data', 'options'], template: '<canvas />' } }))

const bucket = { trades: 3, win_rate: 33.3, avg_pnl: -30 }
const result = {
  ready: true, trade_count: 12, trading_days: 1, rules: { stop_cap_amount: 90 },
  summary: {
    actual_pnl: -150, simulated_pnl: 50, delta_pnl: 200, actual_win_rate: 25, simulated_win_rate: 50,
    actual_profit_factor: 0.7, simulated_profit_factor: 1.1, median_loss: 30, flipped_profitable: true,
    trades_affected: 4, losses_capped: 1, trades_removed: 3
  },
  actual_equity_curve: [{ date: '2026-01-05', cumulative_pnl: -150 }],
  simulated_equity_curve: [{ date: '2026-01-05', cumulative_pnl: 50 }],
  individual_rules: {
    daily_loss_lockout: { enabled_value: 2, delta_pnl: 45 }, hard_stop_cap: { enabled_value: 3, delta_pnl: 155 },
    daily_trade_cap: { enabled_value: 5, delta_pnl: -20 }, exclude_one_off_tickers: { unique_one_off_symbols: 2, delta_pnl: 100 }
  },
  diagnostics: {
    tilt_spiral: { fresh_day: bucket, after_win: bucket, after_one_loss: bucket, after_two_plus_losses: bucket },
    tail_risk: { worst_loss: 245, biggest_win: 100, worst_loss_to_best_win_ratio: 2.45, outlier_loss_count: 1, outlier_loss_share_pct: 60 },
    ticker_focus: { unique_symbols: 3, top_three_share_pct: 100, core_trades: 9, core_win_rate: 33.3, core_pnl: -50,
      one_off_trades: 3, one_off_win_rate: 0, one_off_pnl: -100 },
    green_to_red: { available: true, losing_trades_analyzed: 5, went_green_count: 4, went_green_pct: 80,
      reached_half_loss_count: 3, reached_half_loss_pct: 60, reached_full_r_count: 1, reached_full_r_pct: 20 },
    journaling_balance: { noted_trades: 6, unnoted_trades: 6, noted_win_rate: 0, unnoted_win_rate: 50, loss_note_bias: true }
  }
}
const response = data => ({ data: { data, display_currency: 'EUR' } })
const current = () => api.get.mock.calls.at(-1)[1].params
const render = async () => {
  const wrapper = mount(DisciplineSimulator, { props: { filters: { startDate: '2026-01-01', accounts: ['A', 'B'] } } })
  await flushPromises()
  return wrapper
}

describe('DisciplineSimulator', () => {
  beforeEach(() => api.get.mockReset().mockResolvedValue(response(result)))

  it('renders the comparison, chart in display currency, and personalized diagnostics', async () => {
    const wrapper = await render()
    for (const text of ['Actual Net P&L', '-€150.00', 'Simulated Net P&L', '€50.00', 'Flips Profitable!', '+€200.00',
      '3 skipped · 1 capped', 'Profit Factor 0.7 → 1.1', 'Limit per trade €90.00', 'Individual Rule Impact',
      'Same-Day Tilt Spiral', 'After 2+ Consecutive Losses', 'Ticker Focus', 'Tail Risk', '2.45×',
      'Green-to-Red & Journaling Balance', '4 (80%)', 'log your top winning setups too']) {
      expect(wrapper.text()).toContain(text)
    }
    const chart = wrapper.getComponent({ name: 'Line' })
    expect(chart.props('data').datasets.map(d => d.data)).toEqual([[-150], [50]])
    expect(chart.props('options').scales.y.ticks.callback(100)).toBe('€100.00')
  })

  it('sends current limits and filters, and switches presets without intermediate requests', async () => {
    const wrapper = await render()
    expect(api.get).toHaveBeenCalledWith('/behavioral-analytics/discipline-simulator', { params: expect.objectContaining({
      accounts: 'A,B', startDate: '2026-01-01', lockoutLosses: 2, stopCapMultiplier: 3, excludeOneOffTickers: false, maxTradesPerDay: 0
    }) })
    await wrapper.get('[aria-label="Daily Loss Lockout"]').setValue(false)
    expect(current().lockoutLosses).toBe(0)
    await wrapper.get('[aria-label="Blowup Loss Cap limit"]').setValue('1.5')
    expect(current().stopCapMultiplier).toBe(1.5)
    await wrapper.get('[aria-label="Daily Trade Cap"]').setValue(true)
    expect(current().maxTradesPerDay).toBe(5)
    await wrapper.findAll('button').find(b => b.text() === 'FOMO Filter Only').trigger('click')
    expect(api.get).toHaveBeenCalledTimes(5)
    expect(current()).toMatchObject({ lockoutLosses: 0, stopCapMultiplier: 0, excludeOneOffTickers: true, maxTradesPerDay: 0 })
    await wrapper.setProps({ filters: { endDate: '2026-01-31', accounts: 'C' } })
    expect(current()).toMatchObject({ endDate: '2026-01-31', accounts: 'C' })
  })

  it('ignores an older response after a rapid toggle', async () => {
    let resolve
    api.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const wrapper = await render()
    await wrapper.get('[aria-label="Exclude 1–2× One-Off Tickers"]').setValue(true)
    await flushPromises()
    resolve(response({ ready: false, trade_count: 2 }))
    await flushPromises()
    expect(wrapper.text()).toContain('Flips Profitable!')
  })

  it('supports retry and a short history without rendering a chart', async () => {
    api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response({ ready: false, trade_count: 4 }))
    const wrapper = await render()
    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('at least 5 closed trades. We found 4')
    expect(wrapper.find('canvas').exists()).toBe(false)
  })
})
