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

import HourOfDayActivity from '@/components/analytics/HourOfDayActivity.vue'
import HourOfDayBarChart from '@/components/analytics/HourOfDayBarChart.vue'

const row = (hour, trades, wins, losses, o = {}) => ({
  hour: String(hour), total_trades: String(trades), winning_trades: String(wins), losing_trades: String(losses),
  breakeven_trades: String(trades - wins - losses), total_pnl: '200', total_r_value: '1.5', ...o
})
const stats = [
  row(9, 20, 10, 8, { total_pnl: '300' }), // 2 breakeven
  row(10, 30, 12, 18, { total_pnl: '-120' }),
  row(11, 10, 5, 5),
  row(14, 40, 20, 19, { total_pnl: '50' }),
  row(15, 5, 2, 3)
]
const cards = w => w.findAll('.callout-info, .card-dense')

describe('HourOfDayActivity', () => {
  it('renders the busiest three hours ordered by trade count', () => {
    const w = mount(HourOfDayActivity, { props: { stats } })
    const c = cards(w)
    expect(c).toHaveLength(3)
    expect(c.map(x => x.find('span').text())).toEqual(['14:00', '10:00', '09:00'])
    expect(c.map(x => x.find('span:nth-child(2)').text())).toEqual(['#1', '#2', '#3'])
    expect(c[0].classes()).toContain('callout-info')
    expect(c[1].classes()).not.toContain('callout-info')
  })

  it('shows trades, share, and wins / losses / breakeven counts', () => {
    const w = mount(HourOfDayActivity, { props: { stats } })
    const first = cards(w)[0].text()
    expect(first).toContain('40 trades')
    expect(first).toContain('(38% of all)')
    expect(first).toContain('20 wins · 19 losses · 1 breakeven')
    expect(cards(w)[2].text()).toContain('10 wins · 8 losses · 2 breakeven')
  })

  it('colors and formats each hour total', () => {
    const w = mount(HourOfDayActivity, { props: { stats } })
    const neg = cards(w)[1].find('.text-sm.font-semibold:last-child')
    expect(neg.text()).toBe('$-120')
    expect(neg.classes().join(' ')).toContain('red')
  })

  it('writes a summary sentence for the top hours', () => {
    const w = mount(HourOfDayActivity, { props: { stats } })
    expect(w.text()).toMatch(/You place 8\d% of your trades in 14:00, 10:00, 09:00, and those hours made \$230\./)
  })

  it('uses a contiguous range when top hours are adjacent', () => {
    const w = mount(HourOfDayActivity, { props: { stats: [row(9, 10, 5, 5), row(10, 20, 10, 10), row(11, 30, 15, 15), row(20, 1, 1, 0)] } })
    expect(w.text()).toContain('between 09:00 and 12:00')
  })

  it('uses singular wording for a single trade and a single hour', () => {
    const w = mount(HourOfDayActivity, { props: { stats: [row(9, 1, 1, 0)] } })
    expect(w.text()).toContain('1 trade')
    expect(w.text()).not.toContain('1 trades')
    expect(w.text()).toContain('in the 09:00 hour')
    expect(w.text()).toContain('that hour made')
  })

  it('says "lost" when the busiest hours lost money', () => {
    const w = mount(HourOfDayActivity, { props: { stats: [row(9, 10, 2, 8, { total_pnl: '-80' })] } })
    expect(w.text()).toContain('that hour lost $80.')
  })

  it('shows no cards and a null chart config for empty data', () => {
    const w = mount(HourOfDayActivity, { props: { stats: [] } })
    expect(w.text()).not.toContain('Busiest hours')
    expect(cards(w)).toHaveLength(0)
    expect(w.findComponent(HourOfDayBarChart).props('config')).toBeNull()
  })

  it('builds stacked wins/losses/breakeven datasets', () => {
    const w = mount(HourOfDayActivity, { props: { stats } })
    const cfg = w.findComponent(HourOfDayBarChart).props('config')
    expect(cfg.data.datasets.map(d => d.label)).toEqual(['Wins', 'Losses', 'Breakeven'])
    expect(cfg.data.datasets[0].data[0]).toBe(20) // busiest hour first
  })

  it('formats totals as R in R mode', () => {
    const w = mount(HourOfDayActivity, { props: { stats, rValueMode: true } })
    expect(cards(w)[0].text()).toContain('+1.5R')
    expect(cards(w)[0].text()).not.toContain('$')
    expect(w.text()).toMatch(/made \+?4\.5R/)
  })
})
