import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import HourOfDayDetails from '@/components/analytics/HourOfDayDetails.vue'
import HourOfDayWinRate from '@/components/analytics/HourOfDayWinRate.vue'

vi.mock('@/composables/useCurrencyFormatter', () => ({
  useCurrencyFormatter: () => ({ formatCurrency: v => `$${Number(v).toFixed(0)}` })
}))
vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ use12Hour: { value: false } })
}))
vi.mock('@/components/analytics/HourOfDayBarChart.vue', () => ({
  default: { name: 'HourOfDayBarChart', template: '<div />' }
}))

const row = (hour, o = {}) => ({
  hour: String(hour), total_trades: '29', winning_trades: '8', losing_trades: '21', breakeven_trades: '0',
  total_pnl: '420', avg_pnl: '14', avg_win_pnl: '120', avg_loss_pnl: '-30', top2_pnl: '780',
  total_r_value: '3', avg_r_value: '0.4', trades_with_r: '8', avg_win_r: '1.2', avg_loss_r: '-1.1', top2_r: '2.4', ...o
})
const stats = [
  row(14, { total_pnl: '-512', top2_pnl: '420' }),
  row(8, { total_trades: '6', winning_trades: '3', avg_win_pnl: '40', avg_loss_pnl: '-80', total_pnl: '-40', top2_pnl: '110' }),
  row(13)
]
const hoursOrder = w => w.findAll('[data-testid="details-row"]').map(r => r.find('.badge-primary').text())

describe('HourOfDayDetails', () => {
  it('renders rows by hour with break-even verdicts', () => {
    const w = mount(HourOfDayDetails, { props: { stats } })
    expect(hoursOrder(w)).toHaveLength(3)
    const text = w.text()
    expect(text).toContain('Beats break-even')
    expect(text).toContain('Below break-even')
    expect(text).toContain('Without 2 best trades')
    expect(w.find('[aria-sort="ascending"]').text()).toContain('Hour')
  })

  it('shows the Breakeven column only when some hour has breakeven trades', async () => {
    const w = mount(HourOfDayDetails, { props: { stats } })
    expect(w.text()).not.toContain('Breakeven')
    await w.setProps({ stats: [row(9, { breakeven_trades: '2' })] })
    expect(w.find('thead').text()).toContain('Breakeven')
  })

  it('sorts via header buttons and updates aria-sort', async () => {
    const w = mount(HourOfDayDetails, { props: { stats } })
    const before = hoursOrder(w)
    await w.find('[data-sort-key="total"]').trigger('click')
    expect(w.find('[data-sort-key="total"]').element.closest('th').getAttribute('aria-sort')).toBe('descending')
    const desc = hoursOrder(w)
    expect(desc[0]).not.toBe(before[0]) // 13:00 (+420) first
    await w.find('[data-sort-key="total"]').trigger('click')
    expect(w.find('[data-sort-key="total"]').element.closest('th').getAttribute('aria-sort')).toBe('ascending')
    expect(hoursOrder(w)).toEqual([...desc].reverse())
  })

  it('uses R headings and values in R mode', () => {
    const w = mount(HourOfDayDetails, { props: { stats, rValueMode: true } })
    const head = w.find('thead').text()
    expect(head).toContain('Avg win (R)')
    expect(head).toContain('Total R')
    expect(w.text()).toContain('+1.2R')
  })
})

describe('HourOfDayDetails sticky hour column', () => {
  it('pins the Hour header and hour cells to the left with opaque backgrounds', () => {
    const w = mount(HourOfDayDetails, { props: { stats } })
    const th = w.find('thead th')
    expect(th.classes()).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-10']))
    const cells = w.findAll('[data-testid="hour-cell"]')
    expect(cells).toHaveLength(3)
    for (const c of cells) expect(c.classes()).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-10', 'bg-white']))
  })
})

describe('HourOfDayWinRate payoff line', () => {
  it('shows avg win vs loss and break-even verdict', () => {
    const many = [row(13, { total_trades: '29' }), row(8, { total_trades: '10', winning_trades: '5', avg_win_pnl: '44', avg_loss_pnl: '-87' }),
      row(9, { total_trades: '10', winning_trades: '5', avg_loss_pnl: null })]
    const w = mount(HourOfDayWinRate, { props: { stats: many } })
    const lines = w.findAll('[data-testid="payoff-line"]').map(l => l.text())
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join(' ')).toMatch(/Avg win \$\d+ vs avg loss \$\d+ · needs \d+% to break even/)
  })
})
