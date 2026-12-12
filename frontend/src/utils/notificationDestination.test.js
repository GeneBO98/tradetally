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
})
