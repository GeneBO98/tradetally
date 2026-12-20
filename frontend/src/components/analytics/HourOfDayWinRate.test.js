import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({ formatCurrency: v => `$${Number(v).toFixed(0)}` })
}))
vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ use12Hour: { value: false } })
}))
vi.mock('@/components/analytics/HourOfDayBarChart.vue', () => ({
  default: { name: 'HourOfDayBarChart', props: ['config', 'height'], template: '<div data-testid="bar-chart" />' }
}))

import HourOfDayWinRate from '@/components/analytics/HourOfDayWinRate.vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'

const row = (hour, trades, wins, o = {}) => ({
  hour: String(hour), total_trades: String(trades), winning_trades: String(wins),
  losing_trades: String(trades - wins), breakeven_trades: '0',
  total_pnl: '100', avg_pnl: '5', avg_win_pnl: '40', avg_loss_pnl: '-20',
  total_r_value: '2.5', avg_r_value: '0.2', trades_with_r: String(trades), avg_win_r: '1.5', avg_loss_r: '-1', ...o
})
// 9/10 = 90% raw but wide interval; 40/50 = 80% raw but tighter -> ranks first by Wilson lower bound.
const stats = [
  row(9, 10, 9), row(10, 50, 40), row(11, 40, 12), row(13, 30, 6), row(15, 2, 2)
]
const sectionByTitle = (w, title) => w.findAll('section').find(s => s.find('h4').text() === title)
const cardHours = s => s.findAll('.callout-success, .callout-danger, .card-dense').map(c => c.find('span').text())

describe('HourOfDayWinRate', () => {
  it('orders best cards by Wilson lower bound, not raw win rate', () => {
    const w = mount(HourOfDayWinRate, { props: { stats } })
    const best = sectionByTitle(w, 'Best win rate')
    expect(cardHours(best)).toEqual(['10:00', '09:00'])
    expect(best.find('.callout-success').text()).toContain('10:00')
    expect(best.text()).toContain('likely at least')
  })

  it('shows lowest hours with an upper bound and danger callout', () => {
    const w = mount(HourOfDayWinRate, { props: { stats } })
    const worst = sectionByTitle(w, 'Lowest win rate')
    expect(worst.find('.callout-danger').text()).toContain('13:00')
    expect(worst.text()).toContain('likely at most')
    expect(worst.text()).toContain('30 trades · 6 wins / 24 losses')
  })

  it('does not rank hours below the minimum sample and says so', () => {
    const w = mount(HourOfDayWinRate, { props: { stats } })
    expect(w.text()).not.toContain('15:00 ')
    expect(w.text()).toMatch(/fewer than 5 trades aren't ranked/)
    expect(w.text()).toContain('shown in gray on the chart')
    expect(w.text()).toContain('Your overall win rate is')
    expect(w.text()).toMatch(/Best: 10:00 at 80% \(50 trades, likely at least \d+%\)/)
  })

  it('shows the payoff line with a check or cross against break-even', () => {
    const w = mount(HourOfDayWinRate, { props: { stats } })
    const best = sectionByTitle(w, 'Best win rate')
    const line = best.find('[data-testid="payoff-line"]')
    expect(line.text()).toMatch(/Avg win \$40 vs avg loss \$20 · needs 33% to break even/)
    expect(line.text()).toContain('✓')
    expect(line.text()).toContain('(beats break-even)')
    const worstLine = sectionByTitle(w, 'Lowest win rate').find('[data-testid="payoff-line"]')
    expect(worstLine.text()).toContain('✗')
    expect(worstLine.text()).toContain('(below break-even)')
  })

  it('omits the payoff line when there is no average loss', () => {
    const w = mount(HourOfDayWinRate, { props: { stats: [row(9, 10, 9, { avg_loss_pnl: null }), row(10, 10, 2, { avg_loss_pnl: null })] } })
    expect(w.find('[data-testid="payoff-line"]').exists()).toBe(false)
  })

  it('says no hour can be ranked when every hour is too small', () => {
    const w = mount(HourOfDayWinRate, { props: { stats: [row(9, 3, 2), row(10, 2, 1)] } })
    expect(w.text()).toContain('No hour has enough trades to rank yet')
    expect(w.findAll('.callout-success, .callout-danger')).toHaveLength(0)
    expect(w.findAll('section').every(s => s.attributes('style')?.includes('display: none'))).toBe(true)
  })

  it('handles empty data without a chart config', () => {
    const w = mount(HourOfDayWinRate, { props: { stats: [] } })
    expect(w.text()).toContain('Your overall win rate is 0%')
    expect(w.findComponent(HourOfDayBarChart).props('config')).toBeNull()
  })

  it('passes a bar chart config with one bar per hour and gray small samples', () => {
    const w = mount(HourOfDayWinRate, { props: { stats } })
    const cfg = w.findComponent(HourOfDayBarChart).props('config')
    expect(cfg.data.labels).toContain('15:00 (n=2)')
    expect(cfg.data.datasets[0].data).toHaveLength(5)
    expect(cfg.data.datasets[0].backgroundColor[0]).toBe('rgba(156, 163, 175, 0.55)')
  })

  it('formats totals and payoff as R in R mode', () => {
    const w = mount(HourOfDayWinRate, { props: { stats, rValueMode: true } })
    const best = sectionByTitle(w, 'Best win rate')
    expect(best.text()).toContain('+2.5R')
    expect(best.text()).toContain('Avg win 1.5R vs avg loss 1.0R')
    expect(best.text()).not.toMatch(/Avg win \+|avg loss \+/)
    expect(best.text()).not.toContain('$')
  })
})
