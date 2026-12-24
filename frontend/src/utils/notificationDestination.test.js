import { describe, it, expect } from 'vitest'
import { notificationDestination as destination } from './notificationDestination'

describe('in-app destinations', () => {
  it.each(['import_review', 'import_partial', 'import_done'])('opens the specific %s result', type => {
    expect(destination({ type, metadata: { importId: 'abc' } })).toEqual({ path: '/import', query: { result: 'abc' } })
    expect(destination({ type, metadata: { importId: 'abc', resolved: true } })).toBe('/import')
  })

  it('uses the date of the reminder when opened later', () => {
    expect(destination({ type: 'journal_prompt', metadata: { date: '2026-04-03' } }))
      .toEqual({ path: '/diary/new', query: { date: '2026-04-03' } })
  })

  it('only uses known destinations for product notices', () => {
    expect(destination({ type: 'feature_available', metadata: { area: 'broker_sync' } })).toBe('/broker-sync')
    expect(destination({ type: 'feature_available', metadata: { area: 'https://other.example' } })).toBe('/import')
  })

  it('opens the trades that need a check', () => {
    const open = metadata => destination({ type: 'trade_review', metadata })
    expect(open({ count: 3 })).toEqual({ path: '/trades', query: { needs_review: 'true' } })
    expect(open({ count: 1, trade_id: 'abc' })).toBe('/trades/abc')
    expect(open({ count: 9, area: 'imports' })).toBe('/import')
    expect(open({ count: 1, trade_id: 'abc', resolved: true })).toBe('/trades')
  })

  it('opens the reason a warning is about, and leaves other portfolio alerts alone', () => {
    const open = metadata => destination({ type: 'portfolio_alert', metadata })
    expect(open({ category: 'thesis', symbol: 'INTC', is_contract: false })).toEqual({ path: '/analysis', query: { tab: 'holdings', thesis: 'INTC' } })
    expect(open({ category: 'thesis', symbol: 'INTC', is_contract: true }).query).toEqual({ tab: 'holdings', thesis: 'INTC', contracts: 'true' })
    expect(open({ category: 'thesis', symbol: 'INTC', resolved: true })).toBeUndefined()
    expect(open({ category: 'drawdown' })).toBeUndefined()
  })

  it('opens the trades that were updated', () => {
    expect(destination({ type: 'trades_updated', metadata: { count: 4 } })).toBe('/trades')
    expect(destination({ type: 'trades_updated', metadata: { count: 1, trade_id: 'abc' } })).toBe('/trades/abc')
  })
})
