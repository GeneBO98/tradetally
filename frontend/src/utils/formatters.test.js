import { describe, it, expect } from 'vitest'

describe('formatDecimal', () => {
  it('adds separators, fixes decimals and puts the sign first', async () => {
    const { formatDecimal } = await import('./formatters')
    expect(formatDecimal(2382.9417)).toBe('2,382.94')
    expect(formatDecimal(-460)).toBe('-460.00')
    expect(formatDecimal(0.84, { digits: 1, showSign: true })).toBe('+0.8')
    expect(formatDecimal(-0.004)).toBe('0.00')
    expect(formatDecimal(null)).toBe('-')
    expect(formatDecimal('12.5', { digits: 0 })).toBe('13')
  })
})

describe('formatProfitFactor', () => {
  it('renders every "no losses" encoding as ∞ with an accessible title', async () => {
    const { formatProfitFactor, profitFactorTitle } = await import('./formatters')
    const { profitFactorClass, GAIN } = await import('./metricTone')
    // /analytics/overview sends 'Infinite'; the trade summary sends 999.99.
    for (const value of ['Infinite', 999.99, Infinity, '∞']) {
      expect(formatProfitFactor(value)).toBe('∞')
      expect(profitFactorTitle(value)).toBe('No losing trades')
      expect(profitFactorClass(value)).toBe(GAIN)
    }
    expect(formatProfitFactor('1.5')).toBe('1.50')
    expect(profitFactorTitle('1.50')).toBeUndefined()
  })
})
