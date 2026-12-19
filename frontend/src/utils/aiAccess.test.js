import { describe, expect, it } from 'vitest'
import { isAITierRestricted, usesConfiguredAIProvider } from './aiAccess'

describe('isAITierRestricted', () => {
  it.each([
    ['not loaded', null, false],
    ['server flag', { tier_restricted: true, allocated: 0, unlimited: false }, true],
    ['zero allocation from an older server', { allocated: 0, unlimited: false }, true],
    ['free tier with a monthly allowance', { allocated: 200, remaining: 190, unlimited: false, tier_restricted: false }, false],
    ['allowance used up this month', { allocated: 200, remaining: 0, unlimited: false }, false],
    ['self-hosted', { allocated: null, unlimited: true }, false]
  ])('%s', (_label, credits, expected) => {
    expect(isAITierRestricted(credits)).toBe(expected)
  })
})

describe('usesConfiguredAIProvider', () => {
  it('is true for self-hosted or own-key accounts only', () => {
    expect(usesConfiguredAIProvider({ unlimited: true })).toBe(true)
    expect(usesConfiguredAIProvider({ unlimited: true, own_provider: true })).toBe(true)
    expect(usesConfiguredAIProvider({ unlimited: false, allocated: 200 })).toBe(false)
    expect(usesConfiguredAIProvider(undefined)).toBe(false)
  })
})
