// The trade form reads times through useUserTimezone: toUTC() on save and
// toLocalInput() on load (TradeFormView.vue). These checks pin that a time
// typed under a non-UTC profile is stored as the right instant, not just
// labelled with the zone.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

const authState = reactive({ user: null })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState }))

import { useUserTimezone } from './useUserTimezone'

describe('useUserTimezone form conversion', () => {
  beforeEach(() => {
    authState.user = { id: 1, timezone: 'America/Chicago', settings: {} }
  })

  it('converts a Chicago winter entry time (CST, UTC-6) to the UTC instant', () => {
    const { toUTC, timezoneLabel } = useUserTimezone()
    expect(timezoneLabel.value).toBe('CT')
    expect(toUTC('2026-01-15T09:30')).toBe('2026-01-15T15:30:00.000Z')
  })

  it('converts a Chicago summer entry time (CDT, UTC-5) to the UTC instant', () => {
    const { toUTC } = useUserTimezone()
    expect(toUTC('2026-07-15T09:30')).toBe('2026-07-15T14:30:00.000Z')
  })

  it('round-trips a stored instant back to the same form value', () => {
    const { toUTC, toLocalInput } = useUserTimezone()
    const stored = toUTC('2026-03-20T15:45')
    expect(toLocalInput(stored)).toBe('2026-03-20T15:45:00')
  })

  it('follows a timezone switch without a reload', () => {
    authState.user = { id: 1, timezone: 'UTC', settings: {} }
    const { toUTC, timezoneLabel } = useUserTimezone()
    expect(timezoneLabel.value).toBe('UTC')
    expect(toUTC('2026-01-15T09:30')).toBe('2026-01-15T09:30:00.000Z')

    // What TimezoneSwitchPrompt does after a successful Switch.
    authState.user.timezone = 'America/Chicago'
    expect(timezoneLabel.value).toBe('CT')
    expect(toUTC('2026-01-15T09:30')).toBe('2026-01-15T15:30:00.000Z')
  })
})
