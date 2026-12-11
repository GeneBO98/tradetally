import { describe, it, expect } from 'vitest'
import { describeTradeFilters, formatDateRange } from './filterSummary'

const labels = (filters, options) => describeTradeFilters(filters, options).map((chip) => chip.label)

describe('describeTradeFilters', () => {
  it('returns nothing for empty filters', () => {
    expect(describeTradeFilters({})).toEqual([])
    expect(describeTradeFilters(null)).toEqual([])
    expect(describeTradeFilters({ symbol: '', strategies: [], side: null, minPrice: '' })).toEqual([])
  })

  it('labels dates, presets and the dashboard opt-out', () => {
    expect(labels({ startDate: '2026-11-08', endDate: '2026-12-08' })).toEqual(['Nov 8 - Dec 8, 2026'])
    expect(labels({ startDate: '2025-12-01', endDate: '2026-01-15' })).toEqual(['Dec 1, 2025 - Jan 15, 2026'])
    expect(labels({ startDate: '2026-12-08' })).toEqual(['Since Dec 8, 2026'])
    expect(labels({ date_preset: 'this_month', startDate: '2026-12-01', endDate: '2026-12-31' })).toEqual(['This month'])
    expect(labels({ startDate: '2026-12-08' }, { includeDates: false })).toEqual([])
  })

  it('handles arrays and comma strings for multi-value fields', () => {
    expect(labels({ strategies: 'ORB' })).toEqual(['Strategy: ORB'])
    expect(labels({ strategies: ['ORB', 'VWAP'] })).toEqual(['Strategies: ORB, VWAP'])
    expect(labels({ tags: 'a,b,c,d' })).toEqual(['Tags: a, b +2'])
  })

  it('labels enum and range filters', () => {
    expect(labels({
      side: 'short',
      status: 'closed',
      pnlType: 'loss',
      hasNews: 'true',
      daysOfWeek: '1,5',
      instrumentTypes: ['option'],
      minPrice: 5,
      maxPrice: 20,
      minQuantity: 100,
      maxPnl: -50
    })).toEqual([
      'Short only',
      'Closed trades',
      'Losers',
      'With news',
      'Days: Mon, Fri',
      'Options',
      'Price: $5 to $20',
      'Qty: from 100',
      'P&L: up to -$50'
    ])
  })

  it('folds in legacy drill-down keys', () => {
    expect(labels({ strategy: 'ORB', broker: 'schwab', sector: 'Tech', minHoldTime: 5, includeArchived: true }))
      .toEqual(['Strategy: ORB', 'Sector: Tech', 'Broker: schwab', 'Hold (min): from 5', 'Incl. archived'])
    expect(labels({ strategy: 'ORB', strategies: ['VWAP'] })).toEqual(['Strategy: VWAP'])
    expect(labels({ includeArchived: false, minHoldTime: null })).toEqual([])
  })

  it('prefers the account display name and marks exact symbols', () => {
    expect(labels({ accounts: 'U123', symbol: 'aapl', symbolExact: 'true' }, { accountLabel: 'Main' }))
      .toEqual(['Account: Main', 'Symbol: AAPL (exact)'])
    expect(labels({ accounts: 'U1,U2' })).toEqual(['Accounts: U1, U2'])
  })
})

describe('formatDateRange', () => {
  it('collapses a single day and never shifts across timezones', () => {
    expect(formatDateRange('2026-07-04', '2026-07-04')).toBe('Jul 4, 2026')
    expect(formatDateRange('', '')).toBe('')
  })
})
