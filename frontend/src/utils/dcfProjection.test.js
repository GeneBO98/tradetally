import { describe, expect, it } from 'vitest'
import {
  describeCashFlow,
  discountProjection,
  fairValueAtGrowth,
  impliedGrowth,
  resolveScenario
} from './dcfProjection'

const projection = {
  methods: ['pe'],
  discount_rate: 0.1,
  base_cash_flow: 10,
  years: [
    { year: 1, cash_flow: 11, present_value: 10 },
    { year: 2, cash_flow: 12.1, present_value: 10 }
  ],
  cash_flow_present_value: 20,
  terminal_price: 121,
  terminal_present_value: 100
}

describe('discountProjection', () => {
  it('reproduces the backend figures at the projection rate', () => {
    const result = discountProjection(projection, projection.discount_rate)

    expect(result.years.map(item => item.present_value)).toEqual([
      expect.closeTo(10, 8), expect.closeTo(10, 8)
    ])
    expect(result.cash_flow_value).toBeCloseTo(projection.cash_flow_present_value, 8)
    expect(result.terminal_value).toBeCloseTo(projection.terminal_present_value, 8)
    expect(result.total).toBeCloseTo(120, 8)
  })

  it('leaves amounts undiscounted at zero and lowers them as the rate rises', () => {
    expect(discountProjection(projection, 0).total).toBeCloseTo(11 + 12.1 + 121, 8)
    expect(discountProjection(projection, 0.2).total).toBeLessThan(120)
  })
})

describe('describeCashFlow', () => {
  it('names the figures behind the fair value', () => {
    expect(describeCashFlow(['pe'])).toBe('Earnings')
    expect(describeCashFlow(['pfcf'])).toBe('Free cash flow')
    expect(describeCashFlow(['pe', 'pfcf'])).toBe('Average of earnings and free cash flow')
  })
})

describe('growth the price needs', () => {
  // 10 a share today, growing 10%, sold for 10x in year 2.
  const growing = { ...projection, growth_rate: 0.1 }

  it('matches the fair value at the growth the user entered', () => {
    expect(fairValueAtGrowth(growing, 0.1)).toBeCloseTo(120, 8)
    // 10*0.9/1.1 + 10*0.81/1.21 + 100*0.81/1.21
    expect(fairValueAtGrowth(growing, -0.1)).toBeCloseTo(81.8182, 3)
  })

  it('finds the growth that makes the fair value equal the price', () => {
    expect(impliedGrowth(growing, 120)).toBeCloseTo(0.1, 8)
    for (const price of [5, 81.8, 200, 2000]) {
      expect(fairValueAtGrowth(growing, impliedGrowth(growing, price))).toBeCloseTo(price, 6)
    }
    expect(impliedGrowth(growing, 50)).toBeLessThan(0)
  })

  it('has no answer without a usable price or for an absurd one', () => {
    expect(impliedGrowth(growing, null)).toBeNull()
    expect(impliedGrowth(growing, 0)).toBeNull()
    expect(impliedGrowth(growing, 1e9)).toBeNull()
    expect(impliedGrowth({ ...growing, growth_rate: -1 }, 100)).toBeNull()
  })
})

describe('resolveScenario', () => {
  it('keeps the choice when it can and falls back to Base first', () => {
    const results = { projection_low: null, projection_medium: {}, projection_high: {} }
    expect(resolveScenario(results, 'high')).toBe('high')
    expect(resolveScenario(results, 'low')).toBe('medium')
    expect(resolveScenario({}, 'medium')).toBeNull()
  })
})
