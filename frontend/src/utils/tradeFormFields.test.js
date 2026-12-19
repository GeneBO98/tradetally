import { describe, expect, it } from 'vitest'
import {
  datetimeInputStep,
  toMinutePrecision,
  normalizeConfidence,
  takeProfitQuantityErrors,
  takeProfitQuantityWarning
} from './tradeFormFields'

describe('datetimeInputStep', () => {
  it.each([
    ['', 60],
    [null, 60],
    ['2026-12-19T16:00', 60],
    ['2026-12-19T16:00:00', 60],
    ['2026-12-19T16:00:00.000', 60],
    ['2026-12-19T16:00:37', 1],
    ['2026-12-19T16:00:37.000', 1],
    ['not a date', 60]
  ])('%s -> %s', (value, step) => {
    expect(datetimeInputStep(value)).toBe(step)
  })
})

describe('toMinutePrecision', () => {
  it('drops seconds from datetime-local values and leaves other values alone', () => {
    expect(toMinutePrecision('2026-12-19T16:04:37')).toBe('2026-12-19T16:04')
    expect(toMinutePrecision('2026-12-19T16:04')).toBe('2026-12-19T16:04')
    expect(toMinutePrecision('')).toBe('')
    expect(toMinutePrecision(null)).toBeNull()
  })
})

describe('normalizeConfidence', () => {
  it.each([
    [null, null], [undefined, null], ['', null], [0, null], [11, null], [5.5, null], ['abc', null],
    [1, 1], ['7', 7], [10, 10]
  ])('%s -> %s', (value, expected) => {
    expect(normalizeConfidence(value)).toBe(expected)
  })
})

describe('takeProfitQuantityErrors', () => {
  it('accepts targets with whole-number quantities and targets without a quantity', () => {
    expect(takeProfitQuantityErrors({
      takeProfit: 200, takeProfitQty: 5, takeProfitTargets: [{ price: 210, shares: null }]
    })).toEqual([])
  })

  it('reports quantities that would be truncated or dropped', () => {
    expect(takeProfitQuantityErrors({
      takeProfit: null, takeProfitQty: 6,
      takeProfitTargets: [{ price: 210, shares: 2.5 }, { price: 220, shares: 0 }]
    }, 'Execution 1')).toEqual([
      'Execution 1: TP1 has a quantity but no price',
      'Execution 1: TP2 quantity must be a whole number greater than 0',
      'Execution 1: TP3 quantity must be a whole number greater than 0'
    ])
  })
})

describe('takeProfitQuantityWarning', () => {
  it('flags target quantities above the position size', () => {
    expect(takeProfitQuantityWarning({ takeProfitQty: 12500 }, 10))
      .toBe('Target quantity (12500) is larger than the position (10).')
    expect(takeProfitQuantityWarning({ takeProfitQty: 6, takeProfitTargets: [{ shares: 4 }] }, '10')).toBe('')
    expect(takeProfitQuantityWarning({ takeProfitQty: 6 }, '')).toBe('')
  })
})
