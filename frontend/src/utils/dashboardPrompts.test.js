import { describe, expect, it } from 'vitest'
import { pickDashboardPrompt, readDashboardStatusSnapshot, writeDashboardStatusSnapshot } from './dashboardPrompts'

describe('dashboard prompts', () => {
  it('picks one banner: billing, then onboarding, review focus, Wrapped, announcements', () => {
    const all = [
      { id: 'news', kind: 'announcement', visible: true },
      { id: 'wrapped', kind: 'year-wrapped', visible: true },
      { id: 'focus', kind: 'review-focus', visible: true },
      { id: 'tour', kind: 'onboarding', visible: true },
      { id: 'trial', kind: 'billing', visible: true }
    ]
    const shown = []
    let remaining = all
    while (pickDashboardPrompt(remaining)) {
      const id = pickDashboardPrompt(remaining)
      shown.push(id)
      remaining = remaining.filter(candidate => candidate.id !== id)
    }
    expect(shown).toEqual(['trial', 'tour', 'focus', 'wrapped', 'news'])
    expect(pickDashboardPrompt(all.map(candidate => ({ ...candidate, visible: false })))).toBeNull()
    expect(pickDashboardPrompt([{ id: 'x', kind: 'unknown', visible: true }])).toBeNull()
  })

  it('merges remembered status per user', () => {
    writeDashboardStatusSnapshot('u1', { sampleData: true })
    writeDashboardStatusSnapshot('u1', { billing: { billingAvailable: false, subscription: null } })
    expect(readDashboardStatusSnapshot('u1')).toMatchObject({ sampleData: true, billing: { billingAvailable: false, subscription: null } })
    expect(readDashboardStatusSnapshot('u2')).toBeNull()
    expect(readDashboardStatusSnapshot(null)).toBeNull()
  })

  it('ignores a remembered status older than a week', () => {
    const then = Date.UTC(2026, 11, 1)
    writeDashboardStatusSnapshot('u1', { sampleData: true }, then)
    expect(readDashboardStatusSnapshot('u1', then + 6 * 86400000)).toMatchObject({ sampleData: true })
    expect(readDashboardStatusSnapshot('u1', then + 8 * 86400000)).toBeNull()
  })
})
