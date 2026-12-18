jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const { annotate, validSignals } = require('../../src/services/strategyCandles');
const { simulateTrades } = require('../../src/services/disciplineSimulatorService');
const open = Date.parse('2026-04-01T13:30:00Z') / 1000;
const at = minute => new Date((open + 60 * minute) * 1000);
const bars = Array.from({ length: 50 }, (_, i) => ({
  ts: open + i * 60, close: 100 + i * i / 100, low: 99 + i * i / 100, high: 101 + i * i / 100, volume: 10
}));
const fixture = require('../../../tests/fixtures/trading-calculation-contracts.json').candle_replay;
const { signals } = fixture;
const pair = { candle_replay: true, stop_loss_percent: 1, take_profit_percent: 2 };

test('checks indicators on completed bars only, with warmup and gap handling', () => {
  const rows = [33, 34, 35].map(n => ({ entry_time: at(n) }));
  annotate(rows, bars.map((b,i) => i === 34 ? { ...b, close: 1, high: 1, low: 1 } : b), open, { signals });
  expect(rows.map(r => r.signal_match)).toEqual([undefined, true, false]);
  const missing = { entry_time: at(40) };
  annotate([missing], bars.filter((_, i) => i !== 12), open, { signals });
  expect(missing.signal_match).toBeUndefined();
  expect(validSignals(signals)).toBe(true);
  expect(validSignals(['ema_bull','ema_bear'])).toBe(false);
});

test('signal coverage is separate from later daily lockouts and the actual baseline', () => {
  const rows = [undefined, false, true, true, true].map((signal_match, i) => ({
    entry_time: at(i), exit_time: at(i + 0.5), signal_match, symbol: 'A', pnl: -10
  }));
  const result = simulateTrades(rows, { signals, lockoutLosses: 1 });
  expect(result.signal_coverage).toEqual({ eligible: 5, missing: 1, matched: 3 });
  expect(result.summary).toMatchObject({ actual_pnl: fixture.actual_pnl, simulated_pnl: fixture.simulated_pnl });
});

test.each([
  ['long', 0, 102, 100, 'target'], ['short', 0, 102, 100, 'stop'],
  ['short', 0, 100, 98, 'target'], ['long', 0, 103, 98, null],
  ['long', 0.25, 102, 100, null]
])('orders touches on complete candles only (%s, %s, %s, %s)', (side, minute, high, low, touch) => {
  const row = { side, entry_time: at(minute), exit_time: at(2), entry_price: 100 };
  annotate([row], [{ ...bars[0], high, low }], open, pair);
  expect(row.first_touch).toBe(touch);
});

test('an observed target overrides ambiguous excursions in both scenarios, including fees', () => {
  const trades = bars.slice(0, 5).map((_, i) => ({
    entry_time: at(i), exit_time: at(i + 1), side: 'long', symbol: 'A', entry_price: 100,
    quantity: 10, pnl: 3, mae: 12, mfe: 24, fees: 1
  }));
  annotate(trades, bars.map(b => ({ ...b, high: 102, low: 100 })), open, pair);
  const result = simulateTrades(trades, pair);
  for (const key of ['stop_first', 'target_first']) {
    expect(result.exit_scenarios[key]).toMatchObject({ candle_resolved: 5, simulated_pnl: fixture.target_net_after_fees, both: 0 });
  }
});
