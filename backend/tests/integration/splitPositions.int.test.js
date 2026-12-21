const db = require('../../src/config/database');
const feed = require('../../src/utils/finnhub');
const splits = require('../../src/services/splitPositions');

let user;
const fill = (action, quantity, price, datetime) => ({ action, quantity, price, datetime, commission: 0, fees: 0 });

async function addTrade(values) {
  const trade = { symbol: 'ACME', instrument_type: 'stock', side: 'long', quantity: 10, entry_price: 1000,
    entry_time: '2026-05-01T14:30:00Z', trade_date: '2026-05-01', created_at: '2026-05-01T20:00:00Z',
    executions: [fill('buy', 10, 1000, '2026-05-01T14:30:00Z')], ...values };
  if (trade.executions) trade.executions = JSON.stringify(trade.executions);
  const names = Object.keys(trade);
  const { rows: [{ id }] } = await db.query(`INSERT INTO trades (user_id, ${names.join(', ')})
    VALUES ($1, ${names.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [user, ...Object.values(trade)]);
  return id;
}
const load = async id => (await db.query('SELECT * FROM trades WHERE id = $1', [id])).rows[0];
const numbers = trade => [trade.quantity, trade.entry_price, trade.stop_loss, trade.pnl].map(value => value == null ? null : Number(value));
const addSplit = (symbol = 'ACME', date = '2026-06-10', to = 10, from = 1) => db.query(`INSERT INTO stock_splits
  (symbol, split_date, from_factor, to_factor, ratio) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [symbol, date, from, to, to / from]);
const addPrice = (symbol, date, close, written, source = 'finnhub') => db.query(`INSERT INTO historical_prices
  (symbol, price_date, open, high, low, close, volume, data_source, updated_at) VALUES ($1, $2, $3, $3, $3, $3, 100, $5, $4)`, [symbol, date, close, written, source]);

beforeEach(async () => {
  await db.query('TRUNCATE users, stock_splits, stock_split_history, historical_prices, job_queue CASCADE');
  ({ rows: [{ id: user }] } = await db.query(`INSERT INTO users (email, username, password_hash)
    VALUES ('splits@example.test', 'splits', 'x') RETURNING id`));
  jest.spyOn(feed, 'isConfigured').mockReturnValue(true);
  jest.spyOn(feed, 'getStockCandles').mockResolvedValue([]);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => db.pool.end());

test('a held position moves to post-split units everywhere, exactly once', async () => {
  const id = await addTrade({ stop_loss: 900, take_profit: 1500,
    take_profit_targets: JSON.stringify([{ price: 1200, shares: 5 }]), quality_grade: 'A' });
  await addSplit();
  await splits.applyAll();
  await splits.applyAll();
  const trade = await load(id);
  expect(numbers(trade)).toEqual([100, 100, 90, null]);
  expect(Number(trade.take_profit)).toBe(150);
  expect(trade.take_profit_targets).toEqual([{ price: 120, shares: 50 }]);
  expect(trade.executions[0]).toMatchObject({ quantity: 100, price: 100, split: { original: { quantity: 10, price: 1000 } } });
  expect(trade).toMatchObject({ split_adjusted: true, quality_grade: null });
  expect((await db.query("SELECT 1 FROM job_queue WHERE type = 'quality_backfill'")).rowCount).toBe(1);
});

test('positions the previous adjuster half-converted are repaired', async () => {
  const id = await addTrade({ quantity: 100, entry_price: 100, stop_loss: 900, split_adjusted: true, original_quantity: 10, original_entry_price: 1000 });
  const { rows: [split] } = await addSplit();
  await db.query(`INSERT INTO trade_split_adjustments (trade_id, split_id, original_quantity, adjusted_quantity,
    original_price, adjusted_price, adjustment_ratio) VALUES ($1, $2, 10, 100, 1000, 100, 10)`, [id, split.id]);
  await splits.applyAll();
  const trade = await load(id);
  expect(numbers(trade)).toEqual([100, 100, 90, null]);
  expect(trade.executions[0]).toMatchObject({ quantity: 100, price: 100 });
  expect(Number(trade.original_quantity)).toBe(10);
});

test('a sale booked against unadjusted fills is recomputed', async () => {
  const id = await addTrade({ quantity: 10, pnl: -8800, executions: [
    fill('buy', 10, 1000, '2026-05-01T14:30:00Z'), fill('sell', 100, 120, '2026-07-01T14:30:00Z')] });
  await addSplit();
  await splits.applyAll();
  const trade = await load(id);
  expect(numbers(trade)).toEqual([100, 100, null, 2000]);
  expect(Number(trade.exit_price)).toBe(120);
  expect((await db.query("SELECT 1 FROM job_queue WHERE type = 'mae_recalc'")).rowCount).toBe(1);
});

describe('positions imported after the split', () => {
  const created_at = '2026-09-01T12:00:00Z';
  test('raw broker prices are restated and restated ones are left alone', async () => {
    const raw = await addTrade({ created_at });
    const restated = await addTrade({ created_at, quantity: 100, entry_price: 101,
      executions: [fill('buy', 100, 101, '2026-05-01T14:30:00Z')] });
    await addSplit();
    await addPrice('ACME', '2026-05-01', 100, '2026-08-01');
    await splits.applyAll();
    expect(numbers(await load(raw))).toEqual([100, 100, null, null]);
    expect(numbers(await load(restated))).toEqual([100, 101, null, null]);
    expect((await load(restated)).split_adjusted).toBe(false);
  });

  test('without price evidence nothing changes, and it is retried later', async () => {
    const id = await addTrade({ created_at });
    await addSplit();
    expect(await splits.applyAll({ fetch: false })).toMatchObject({ adjusted: 0, unresolved: 1 });
    expect(numbers(await load(id))).toEqual([10, 1000, null, null]);
    feed.getStockCandles.mockResolvedValue([{ time: Date.parse('2026-05-01') / 1000, close: 99 }]);
    await splits.applyAll();
    expect(numbers(await load(id))).toEqual([100, 100, null, null]);
  });

  test('a restated position that was adjusted anyway is put back', async () => {
    const id = await addTrade({ created_at, quantity: 1000, entry_price: 10.1, split_adjusted: true, stop_loss: 95,
      executions: [fill('buy', 100, 101, '2026-05-01T14:30:00Z')] });
    const { rows: [split] } = await addSplit();
    await db.query(`INSERT INTO trade_split_adjustments (trade_id, split_id, original_quantity, adjusted_quantity,
      original_price, adjusted_price, adjustment_ratio) VALUES ($1, $2, 100, 1000, 101, 10.1, 10)`, [id, split.id]);
    await addPrice('ACME', '2026-05-01', 100, '2026-08-01');
    await splits.applyAll();
    const trade = await load(id);
    expect(numbers(trade)).toEqual([100, 101, 95, null]);
    expect(trade.split_adjusted).toBe(false);
  });
});

test('options, closed trades and later entries on the same ticker are untouched', async () => {
  const ids = [
    await addTrade({ instrument_type: 'option', strike_price: 1000, expiration_date: '2027-01-15', option_type: 'call', underlying_symbol: 'ACME', contract_size: 100 }),
    await addTrade({ exit_price: 1100, exit_time: '2026-05-05T15:00:00Z', pnl: 1000 }),
    await addTrade({ entry_time: '2026-06-10T13:31:00Z', trade_date: '2026-06-10', executions: [fill('buy', 10, 1000, '2026-06-10T13:31:00Z')] })
  ];
  await addSplit();
  await splits.applyAll();
  for (const id of ids) expect(numbers(await load(id)).slice(0, 2)).toEqual([10, 1000]);
});

test('history-only and reverse splits apply, with the exact ratio', async () => {
  const id = await addTrade({ quantity: 300, entry_price: 1, executions: [fill('buy', 300, 1, '2026-05-01T14:30:00Z')] });
  await db.query(`INSERT INTO stock_split_history VALUES ('ACME', '2026-01-01', '2026-12-01', $1)`,
    [JSON.stringify([{ date: '2026-06-10', ratio: 1 / 3 }])]);
  await splits.applyAll();
  expect(numbers(await load(id)).slice(0, 2)).toEqual([100, 3]);
});

test('cached prices from before a split are restated once, and real moves are not', async () => {
  await addSplit('ACME', '2026-06-10', 3);
  await addSplit('CRASH', '2026-06-10', 3);
  for (const [date, close, written] of [['2026-06-08', 297, '2026-06-08 22:00'], ['2026-06-09', 300, '2026-06-09 22:00'],
    ['2026-06-10', 101, '2026-06-10 22:00'], ['2026-06-11', 102, '2026-06-11 22:00']]) await addPrice('ACME', date, close, written);
  for (const [date, close, written] of [['2026-06-09', 100, '2026-06-20'], ['2026-06-10', 98, '2026-06-20']]) await addPrice('CRASH', date, close, written);
  await splits.repairCachedPrices();
  await splits.repairCachedPrices();
  const { rows } = await db.query("SELECT symbol, close::float FROM historical_prices ORDER BY symbol, price_date");
  expect(rows.map(row => row.close)).toEqual([99, 100, 101, 102, 100, 98]);
});

test('manual investment lots follow the split and linked accounts do not', async () => {
  const { rows: [holding] } = await db.query(`INSERT INTO investment_holdings (user_id, symbol, total_shares, average_cost_basis, total_cost_basis)
    VALUES ($1, 'ACME', 20, 1000, 20000) RETURNING id`, [user]);
  await db.query(`INSERT INTO investment_lots (holding_id, user_id, shares, cost_per_share, total_cost, purchase_date, source, created_at)
    VALUES ($1, $2, 10, 1000, 10000, '2026-05-01', 'manual', '2026-05-02'), ($1, $2, 10, 1000, 10000, '2026-05-01', 'plaid', '2026-05-02')`, [holding.id, user]);
  await addSplit();
  await splits.applyAll();
  await splits.applyAll();
  const { rows } = await db.query('SELECT source, shares::float, cost_per_share::float, total_cost::float FROM investment_lots ORDER BY source');
  expect(rows).toEqual([
    { source: 'manual', shares: 100, cost_per_share: 100, total_cost: 10000 },
    { source: 'plaid', shares: 10, cost_per_share: 1000, total_cost: 10000 }
  ]);
});

test('prices from before repeated reverse splits fit once restated', async () => {
  await addSplit('TINY', '2026-06-10', 1, 100);
  await addPrice('TINY', '2019-01-04', 4483200000, '2026-06-09T20:00:00Z');
  await addPrice('TINY', '2026-06-09', 0.05, '2026-06-09T20:00:00Z');
  await addPrice('TINY', '2026-06-10', 5, '2026-06-11T20:00:00Z');
  await splits.repairCachedPrices();
  const { rows } = await db.query('SELECT close::float FROM historical_prices ORDER BY price_date');
  expect(rows.map(row => row.close)).toEqual([448320000000, 5, 5]);
});

test('a price cache failure does not hold up open positions', async () => {
  const id = await addTrade({});
  await addSplit();
  const query = db.query;
  jest.spyOn(db, 'query').mockImplementation((text, ...args) => /UPDATE historical_prices/.test(text)
    ? Promise.reject(new Error('numeric field overflow')) : query(text, ...args));
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
  await splits.applyAll();
  expect(numbers(await load(id)).slice(0, 2)).toEqual([100, 100]);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('numeric field overflow'));
});
