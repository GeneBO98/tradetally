jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');
const { partial_exit_analytics } = require('../../../tests/fixtures/trading-calculation-contracts.json');

test('partial exits are ordered by closing time and a one-tick move is a scratch', async () => {
  db.query.mockResolvedValue({ rows: partial_exit_analytics });
  expect(await Trade.getPartialExitAnalytics('u')).toMatchObject({
    total_trades: 2, max_partials: 2,
    partials: [
      { eligible_trades: 2, profitable_count: 1, be_scratch_count: 1, absolute_hit_rate: 50, avg_sl_pts: 2 },
      { profitable_count: 1, loss_count: 1, absolute_hit_rate: 50, conditional_hit_rate: 100, avg_r_at_exit: 0.5 }
    ]
  });
  expect((await Trade.getPartialExitAnalytics('u', { minPartials: 3 })).total_trades).toBe(0);
});

test('zero-price exits count, invalid prices and stops on the wrong side do not contribute R', async () => {
  db.query.mockResolvedValue({ rows: [{ side: 'short', entry_price: 2, stop_loss: 1,
    executions: [{ action: 'cover', price: 1 }, { action: 'buy', price: 0 }, { action: 'buy' }] }] });
  const report = await Trade.getPartialExitAnalytics('u');
  expect(report.max_partials).toBe(2);
  expect(report.partials[1]).toMatchObject({ avg_exit_pts: 2, avg_r_at_exit: null, absolute_hit_rate: 100 });
});

test.each([
  [100, 110, 'long', 19, 2, 'stock', null, null, 9.5],
  [100, 90, 'short', 990, 2, 'future', 50, null, 9.9],
  [2, 0, 'long', -201, 1, 'option', null, 100, -100.5],
  [10, 11, 'long', null, null, 'stock', null, null, 10],
  [10, 11, 'short', null, null, 'stock', null, null, -10]
])('net return or price-only fallback %#', (entry, exit, side, pnl, quantity, instrument, point, contract, expected) => {
  expect(Trade.calculatePnLPercent(entry, exit, side, pnl, quantity, instrument, point, contract)).toBeCloseTo(expected);
});

test('execution-level stops weight decimal quantities, mixed field names and zero exits', () => {
  const legs = [
    { quantity: '0.5', entry_price: 12, stop_loss: 8, exit_price: 0 },
    { quantity: '1.5', entryPrice: 8, stopLoss: 6, exitPrice: 0 }
  ];
  expect(Trade.weightedExecutionStops(legs)).toEqual({ entry_price: 9, stop_loss: 6.5, exit_price: 0 });
  delete legs[0].exit_price;
  expect(Trade.weightedExecutionStops(legs).exit_price).toBeNull();
});
