import { describe, expect, test } from 'vitest'
import {
  buildTradeLevels,
  directionalPercentFromEntry,
  stackLabelPositions,
} from './tradeChartLevels'

describe('directionalPercentFromEntry', () => {
  test('is positive above entry for a long', () => {
    expect(directionalPercentFromEntry(100, 110, 'long')).toBeCloseTo(10)
  })

  test('is positive below entry for a short', () => {
    expect(directionalPercentFromEntry(100, 90, 'short')).toBeCloseTo(10)
    expect(directionalPercentFromEntry(100, 105, 'short')).toBeCloseTo(-5)
  })

  test('returns null without a usable entry', () => {
    expect(directionalPercentFromEntry(null, 10)).toBeNull()
    expect(directionalPercentFromEntry(0, 10)).toBeNull()
  })
})

describe('buildTradeLevels', () => {
  test('labels a native quote in the chart currency when the account uses euros', () => {
    const levels = buildTradeLevels({
      entry_price: 150, exit_price: 151, quantity: 1, currency: 'EUR', effective_currency: 'JPY',
    })
    expect(levels.find(level => level.id === 'exit').label).toContain('+¥1.00')
  })

  const long_trade = {
    side: 'long',
    entryPrice: 50,
    exitPrice: 53,
    stop_loss: 48,
    take_profit: 56,
    pnl: 300,
  }

  test('labels every level with its move from entry', () => {
    const levels = buildTradeLevels(long_trade)
    expect(levels.map(({ id, label }) => [id, label])).toEqual([
      ['entry', 'Entry'],
      ['stop', 'Stop -4.00%'],
      ['target', 'Target +12.00%'],
      ['exit', 'Exit +6.00%'],
    ])
  })

  test('colours entry and exit like their markers: buys green, sells red', () => {
    const color = (levels, id) => levels.find((level) => level.id === id).color
    const long_levels = buildTradeLevels({ ...long_trade, exitPrice: 50.01, pnl: -4 })
    expect(color(long_levels, 'entry')).toBe('#15803d')
    expect(color(long_levels, 'exit')).toBe('#dc2626')

    const short_levels = buildTradeLevels({ side: 'short', entry_price: 20, exit_price: 18, pnl: 50 })
    expect(color(short_levels, 'entry')).toBe('#dc2626')
    expect(color(short_levels, 'exit')).toBe('#15803d')
  })

  test('reads a short trade from its own side', () => {
    const levels = buildTradeLevels({
      side: 'short', entry_price: 20, exit_price: 18, stop_loss: 21, take_profit: 17,
    })
    expect(levels.find(({ id }) => id === 'stop').label).toBe('Stop -5.00%')
    expect(levels.find(({ id }) => id === 'target').label).toBe('Target +15.00%')
    expect(levels.find(({ id }) => id === 'exit').label).toBe('Exit +10.00%')
  })

  test('adds the dollar amount at each level when the trade has a quantity', () => {
    const short_trade = {
      side: 'short', entryPrice: 100, exitPrice: 98, stop_loss: 99.5, quantity: 10,
      instrumentType: 'stock', currency: 'USD',
      risk_level_history: [{ type: 'stop_loss', old_value: 101, new_value: 99.5, timestamp: '2026-01-01T09:00:00Z' }],
    }
    expect(buildTradeLevels(short_trade).map(({ id, label }) => [id, label])).toEqual([
      ['entry', 'Entry'],
      ['original_stop', 'Original stop -1.00% · -$10.00'],
      ['stop', 'Stop +0.50% · +$5.00'],
      ['exit', 'Exit +2.00% · +$20.00'],
    ])
  })

  test('uses the futures point value and option contract size for the dollar amount', () => {
    const future = { ...long_trade, quantity: 2, instrumentType: 'future', point_value: 50 }
    expect(buildTradeLevels(future).find(({ id }) => id === 'stop').label).toBe('Stop -4.00% · -$200.00')
    const option = { ...long_trade, quantity: 1, instrumentType: 'option', contractSize: 100 }
    expect(buildTradeLevels(option).find(({ id }) => id === 'stop').label).toBe('Stop -4.00% · -$200.00')
    const unknown_future = { ...long_trade, quantity: 2, instrumentType: 'future' }
    expect(buildTradeLevels(unknown_future).find(({ id }) => id === 'stop').label).toBe('Stop -4.00%')
  })

  test('adds the original stop from the stop history when the stop was moved', () => {
    const history = [
      { type: 'stop_loss', old_value: 0, timestamp: '2025-12-31T00:00:00Z' },
      { type: 'stop_loss', old_value: 42, timestamp: 'unknown' },
      { type: 'take_profit', old_value: 60, new_value: 58, timestamp: '2026-01-01T10:00:00Z' },
      { type: 'stop_loss', old_value: 49, new_value: 50.5, timestamp: '2026-01-01T11:00:00Z' },
      { type: 'stop_loss', old_value: 47, new_value: 49, timestamp: '2026-01-01T09:00:00Z' },
    ]
    const levels = buildTradeLevels({ ...long_trade, stop_loss: 50.5, risk_level_history: history })
    const original = levels.find(({ id }) => id === 'original_stop')
    expect(original).toMatchObject({ price: 47, color: '#ea580c', label: 'Original stop -6.00%' })
    expect(levels.map(({ id }) => id)).toEqual(['entry', 'original_stop', 'stop', 'target', 'exit'])
  })

  test('adds no original stop when the history has none or it equals the stop', () => {
    expect(buildTradeLevels(long_trade).some(({ id }) => id === 'original_stop')).toBe(false)
    const unchanged = [{ type: 'stop_loss', old_value: 48, new_value: 48, timestamp: '2026-01-01T09:00:00Z' }]
    expect(buildTradeLevels({ ...long_trade, risk_level_history: unchanged }).some(({ id }) => id === 'original_stop')).toBe(false)
    expect(buildTradeLevels({ ...long_trade, risk_level_history: JSON.stringify([
      { type: 'stop_loss', old_value: 46, new_value: 48, timestamp: '2026-01-01T09:00:00Z' },
    ]) }).find(({ id }) => id === 'original_stop').price).toBe(46)
  })

  test('leaves out levels the trade does not have', () => {
    const levels = buildTradeLevels({ side: 'long', entryPrice: 10, exitPrice: null, stop_loss: '' })
    expect(levels.map(({ id }) => id)).toEqual(['entry'])
  })

  test('draws nothing when chart prices are not the trade prices', () => {
    expect(buildTradeLevels(long_trade, { price_comparable: false })).toEqual([])
  })
})

describe('stackLabelPositions', () => {
  test('leaves labels that are already apart where they are', () => {
    const result = stackLabelPositions([{ id: 'a', y: 40 }, { id: 'b', y: 200 }], { gap: 18, height: 400 })
    expect(result.map(({ label_y }) => label_y)).toEqual([40, 200])
  })

  test('pushes overlapping labels apart and keeps input order', () => {
    const result = stackLabelPositions(
      [{ id: 'exit', y: 105 }, { id: 'entry', y: 100 }],
      { gap: 18, height: 400 }
    )
    expect(result.map(({ id }) => id)).toEqual(['exit', 'entry'])
    expect(result.find(({ id }) => id === 'entry').label_y).toBe(100)
    expect(result.find(({ id }) => id === 'exit').label_y).toBe(118)
  })

  test('keeps a stack at the bottom edge inside the pane', () => {
    const result = stackLabelPositions(
      [{ id: 'a', y: 395 }, { id: 'b', y: 398 }],
      { gap: 18, height: 400 }
    )
    expect(result.map(({ label_y }) => label_y)).toEqual([373, 391])
  })

  test('drops labels whose level is off the pane', () => {
    const result = stackLabelPositions(
      [{ id: 'stop', y: 2400 }, { id: 'entry', y: 150 }, { id: 'target', y: -80 }],
      { gap: 18, height: 400 }
    )
    expect(result.map(({ id }) => id)).toEqual(['entry'])
  })
})
