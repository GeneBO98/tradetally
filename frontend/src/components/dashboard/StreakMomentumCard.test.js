import { mount } from '@vue/test-utils'
import { describe, it, expect, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import StreakMomentumCard from './StreakMomentumCard.vue'

const run = (type, length) => ({ type, length, pnl: 0, startDate: null, endDate: null })

// Server payload (analytics.streaks). The recent outcomes deliberately do not
// match a naive sign-of-P&L count, so the test proves the card renders the
// server's numbers rather than recomputing them.
const streaks = {
  byDay: {
    current: run('win', 2),
    longestWin: run('win', 5),
    longestLoss: run('loss', 3),
    recent: [
      { date: '2026-12-15', pnl: -40, trades: 2, outcome: 'loss' },
      { date: '2026-12-16', pnl: -3, trades: 1, outcome: 'breakeven' },
      { date: '2026-12-17', pnl: 80, trades: 3, outcome: 'win' },
      { date: '2026-12-18', pnl: 25, trades: 1, outcome: 'win' }
    ]
  },
  byTrade: {
    current: run('loss', 4),
    longestWin: run('win', 7),
    longestLoss: run('loss', 6),
    recent: [
      { date: '2026-12-17', pnl: 50, outcome: 'win' },
      { date: '2026-12-18', pnl: -1.5, outcome: 'breakeven' },
      { date: '2026-12-18', pnl: -20, outcome: 'loss' }
    ]
  }
}

describe('StreakMomentumCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const mountCard = (props = { streaks }) => mount(StreakMomentumCard, {
    props,
    global: { plugins: [createPinia()] }
  })

  it('renders the server by-day streak and strip outcomes', () => {
    const wrapper = mountCard()

    expect(wrapper.get('[data-testid="momentum-streak"]').text()).toBe('2W')
    expect(wrapper.text()).toContain('winning days in a row')
    expect(wrapper.get('[data-testid="momentum-best"]').text()).toBe('5W')
    expect(wrapper.get('[data-testid="momentum-worst"]').text()).toBe('3L')
    expect(wrapper.text()).toContain('Last 4 days')

    const cells = wrapper.findAll('[data-testid="momentum-cell"]')
    expect(cells).toHaveLength(4)
    // A -$3 breakeven day is grey, not red.
    expect(cells[1].classes()).toContain('bg-gray-300')
    expect(cells[1].attributes('title')).toContain('breakeven')
    expect(cells[2].classes()).toContain('bg-green-500/80')
  })

  it('switches to the server by-trade streak', async () => {
    const wrapper = mountCard()
    await wrapper.findAll('button').find(b => b.text() === 'By trade').trigger('click')

    expect(wrapper.get('[data-testid="momentum-streak"]').text()).toBe('4L')
    expect(wrapper.text()).toContain('losing trades in a row')
    expect(wrapper.get('[data-testid="momentum-best"]').text()).toBe('7W')
    expect(wrapper.get('[data-testid="momentum-worst"]').text()).toBe('6L')
    expect(wrapper.text()).not.toContain('excl. BE')

    const cells = wrapper.findAll('[data-testid="momentum-cell"]')
    expect(cells.map(c => c.classes().find(k => k.startsWith('bg-')))).toEqual([
      'bg-green-500/80', 'bg-gray-300', 'bg-red-500/80'
    ])
  })

  it('shows the empty state when the server has no closed trades', () => {
    const wrapper = mountCard({ streaks: null })
    expect(wrapper.text()).toContain('Close a trade to start tracking your streak.')
    expect(wrapper.find('[data-testid="momentum-streak"]').exists()).toBe(false)
  })
})
