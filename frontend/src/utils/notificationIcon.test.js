import { describe, expect, it } from 'vitest'
import { ArrowTrendingDownIcon, ArrowTrendingUpIcon, BellIcon } from '@heroicons/vue/24/outline'
import { notificationIcon } from './notificationIcon'

describe('notificationIcon', () => {
  it('points down for a drawdown and up only for a level gained', () => {
    const drawdown = notificationIcon({ type: 'portfolio_alert', metadata: { category: 'drawdown' } })
    expect(drawdown.icon).toBe(ArrowTrendingDownIcon)
    expect(drawdown.color).toContain('red')
    expect(notificationIcon({ type: 'level_up' }).icon).toBe(ArrowTrendingUpIcon)
  })

  it('never shows a trend arrow for other or unknown alerts', () => {
    for (const category of ['allocation_drift', 'dca_reminder', 'thesis', undefined]) {
      const { icon } = notificationIcon({ type: 'portfolio_alert', metadata: { category } })
      expect([ArrowTrendingUpIcon, ArrowTrendingDownIcon]).not.toContain(icon)
    }
    expect(notificationIcon({ type: 'something_new' }).icon).toBe(BellIcon)
    expect(notificationIcon(null).icon).toBe(BellIcon)
  })
})
