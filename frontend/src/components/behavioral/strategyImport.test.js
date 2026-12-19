import { expect, it } from 'vitest'
import { parseStrategy } from './strategyImport'

const base = { version: 1, name: 'Overnight', entry_start: '21:30', entry_end: '02:00' }

it('supports overnight windows and explicit false values', () => {
  const strategy = { ...base, stop_cap_multiplier: 1.5, include_mae_stopouts: false }
  expect(parseStrategy(JSON.stringify(strategy))).toEqual(strategy)
})

it.each([
  { version: 2 }, { entry_start: '24:00' }, { entry_end: '21:30' }, { entry_side: 'both' },
  { max_trades_per_day: '5' }, { skip_same_symbol_after_loss: 'false' },
  { stop_cap_percent: 2, stop_cap_multiplier: 3 }, { take_profit: 20 },
  { stop_loss_percent: 1 }, { take_profit_percent: 1 }, { take_profit_percent: 100, stop_loss_percent: 1 },
  { stop_loss_percent: '1', take_profit_percent: 2 }, { stop_loss_percent: 1, take_profit_percent: 2, stop_cap_percent: 1 },
  { stop_loss_percent: 1, take_profit_percent: 2, include_mae_stopouts: false },
  { candle_replay: true }, { signals: [] }, { signals: ['ema'] }
])('rejects unsupported or ambiguous rules %j', fields => {
  expect(() => parseStrategy(JSON.stringify({ ...base, ...fields }))).toThrow()
})
