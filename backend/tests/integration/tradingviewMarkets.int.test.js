// TradingView crypto, pairs and CFDs against real Postgres: relabelling stored
// trades must agree with the parser, change no result, and leave a repeated
// upload recognisable.
const request = require('supertest');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('../../src/config/database');
const { app } = require('../../src/server');
const { generateToken } = require('../../src/middleware/auth');
const cases = require('../fixtures/tradingviewMarkets');

const jobQueue = require('../../src/utils/jobQueue');
const migrations = ['968_tradingview_instrument_types.sql', '969_index_cfds_and_point_values.sql']
  .map(name => fs.readFileSync(path.join(__dirname, '../../migrations', name), 'utf8'));
const relabel = async () => { for (const sql of migrations) await db.query(sql); };
const users = [];
let user;

async function newUser() {
  const suffix = randomUUID().slice(0, 8);
  const created = (await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user') RETURNING *`,
    [`int-tv-${suffix}@example.com`, `int_tv_${suffix}`])).rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [created.id]);
  users.push(created.id);
  return created;
}
beforeEach(async () => { user = await newUser(); });
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await db.pool.end();
});

const HEADER = 'Symbol,Side,Type,Quantity,Fill Price,Status,Commission,Placing Time,Closing Time,Order ID';
const order = (symbol, side, qty, price, time, id) =>
  `${symbol},${side},Market,${qty},${price},Filled,0,2026-09-01 ${time}:00,2026-09-01 ${time}:00,${id}`;

const upload = (...rows) => uploadFile([HEADER, ...rows]);
async function uploadFile(lines, broker = 'tradingview') {
  const res = await request(app).post('/api/trades/import')
    .set('Authorization', `Bearer ${generateToken(user)}`)
    .field('broker', broker)
    .attach('file', Buffer.from(lines.join('\n')), 'orders.csv');
  expect(res.status).toBe(202);
  for (let i = 0; i < 300; i++) {
    const { rows: [log] } = await db.query('SELECT * FROM import_logs WHERE id = $1', [res.body.importId]);
    if (log.status !== 'processing') {
      expect(log.status).toBe('completed');
      return log;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('import did not finish');
}
const trades = async () => (await db.query(
  `SELECT symbol, instrument_type AS type, quantity::float AS qty, exit_price::float AS exit, pnl::float AS pnl, original_currency AS currency
   FROM trades WHERE user_id = $1 ORDER BY symbol, entry_time`, [user.id])).rows;
const asOldImport = () => db.query(`UPDATE trades SET instrument_type = 'stock' WHERE user_id = $1`, [user.id]);

const addTrade = (symbol, fields = {}) => {
  const trade = {
    user_id: user.id, symbol, side: 'long', trade_date: '2026-06-01', entry_time: '2026-06-01T14:00:00Z', exit_time: '2026-06-01T15:00:00Z',
    entry_price: 10, exit_price: 11, quantity: 2, pnl: 2, instrument_type: 'stock', broker: 'tradingview', ...fields
  };
  const names = Object.keys(trade);
  return db.query(`INSERT INTO trades (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(trade));
};

test('stored trades get the type and currency the parser gives new ones', async () => {
  const expected = Object.entries(cases.types).flatMap(([type, symbols]) => symbols.map(symbol => [symbol, type]));
  const wanted = { ...Object.fromEntries(expected.map(([symbol, type]) => [symbol, [type, 'USD']])), ...cases.priced };
  for (const symbol of Object.keys(wanted)) await addTrade(symbol);
  await relabel();
  await relabel();
  const stored = await trades();
  expect(Object.fromEntries(stored.map(trade => [trade.symbol, [trade.type, trade.currency]]))).toEqual(wanted);
  expect(stored.every(trade => trade.pnl === 2)).toBe(true);
  // Only a new currency changes a reported total, so only those are copied and told, once.
  const { rows: copies } = await db.query(`SELECT original->>'symbol' AS symbol, original->>'original_currency' AS currency FROM trade_repair_log
    WHERE user_id = $1 AND reason = 'quote_currency'`, [user.id]);
  const foreign = Object.keys(cases.priced).filter(symbol => cases.priced[symbol][1] !== 'USD');
  expect(copies.map(row => row.symbol).sort()).toEqual(foreign.sort());
  expect(copies.every(row => row.currency === 'USD')).toBe(true);
  await jobQueue.processPositionRepair(user.id);
  const { rows: [told] } = await db.query(`SELECT data->>'message' AS message FROM notifications WHERE user_id = $1 AND type = 'trades_updated'`, [user.id]);
  expect(told.message).toContain(`${foreign.length} trades`);
  expect(told.message).toContain('now converted instead of being counted as dollars');
});

test('other sources are typed without guessing a currency, and set types and unexplained results stay', async () => {
  await addTrade('OANDA:XAUUSD', { broker: 'generic' });
  await addTrade('FX:GER30', { broker: 'generic' });
  await addTrade('OANDA:USDJPY', { broker: 'generic' });
  await addTrade('TVC:SILVER', { instrument_type: 'crypto' });
  await addTrade('TVC:GOLD', { pnl: 200 });
  await addTrade('TVC:DJI', { exit_time: null, exit_price: null, pnl: null });
  await addTrade('TVC:DEU40', { original_currency: 'EUR', exchange_rate: 1.1 });
  const { rows: [connection] } = await db.query(`INSERT INTO broker_connections (user_id, broker_type) VALUES ($1, 'webull') RETURNING id`, [user.id]);
  await addTrade('BTCUSD', { broker: 'webull', broker_connection_id: connection.id });
  await relabel();
  expect((await trades()).map(trade => [trade.symbol, trade.type, trade.currency])).toEqual([
    ['BTCUSD', 'stock', 'USD'],
    ['FX:GER30', 'cfd', 'USD'], ['OANDA:USDJPY', 'stock', 'USD'], ['OANDA:XAUUSD', 'forex', 'USD'], ['TVC:DEU40', 'stock', 'EUR'],
    ['TVC:DJI', 'cfd', 'USD'], ['TVC:GOLD', 'stock', 'USD'], ['TVC:SILVER', 'crypto', 'USD']]);
});

test('futures imported at $50 a point are corrected with a copy, and hand-entered ones are asked about', async () => {
  const import_id = (await db.query(`INSERT INTO import_logs (user_id, broker, file_name, status) VALUES ($1, 'tradingview', 'f.csv', 'completed') RETURNING id`, [user.id])).rows[0].id;
  const future = (symbol, asset, more = {}) => addTrade(symbol, { instrument_type: 'future', underlying_asset: asset, contract_month: '08', contract_year: 2026, created_at: '2026-06-02', point_value: 50, quantity: 1, pnl: 50, commission: 0, fees: 0, import_id,
    executions: JSON.stringify([{ action: 'buy', quantity: 1, price: 10, datetime: '2026-06-01T14:00:00Z' }, { action: 'sell', quantity: 1, price: 11, datetime: '2026-06-01T15:00:00Z', pnl: 50 }]), ...more });
  await future('MGCQ6', 'MGC');
  await future('BLACKBULL:NAS100', 'NAS');
  await future('ESU6', 'ES');
  await future('MNQ1!', 'Nasdaq', { import_id: null, broker: 'Lucid' });
  await relabel();
  expect((await db.query(`SELECT 1 FROM job_queue WHERE user_id = $1 AND type = 'position_repair' AND status = 'pending'`, [user.id])).rowCount).toBe(1);
  expect(await jobQueue.processPositionRepair(user.id)).toMatchObject({ correctProfits: 0, correctPointValues: 2, flagged: 1 });
  expect((await trades()).map(trade => [trade.symbol, trade.type, trade.pnl])).toEqual([
    ['BLACKBULL:NAS100', 'cfd', 1], ['ESU6', 'future', 50], ['MGCQ6', 'future', 10], ['MNQ1!', 'future', 50]]);
  const { rows } = await db.query(`SELECT reason, (original->>'pnl')::float AS pnl FROM trade_repair_log WHERE user_id = $1 AND reason <> 'asked'`, [user.id]);
  expect(rows).toEqual([{ reason: 'point_value', pnl: 50 }, { reason: 'point_value', pnl: 50 }]);
  const { rows: [flagged] } = await db.query(`SELECT import_warnings FROM trades WHERE user_id = $1 AND symbol = 'MNQ1!'`, [user.id]);
  expect(flagged.import_warnings).toMatchObject([{ code: 'profit_unclear', message: expect.stringContaining('$50.00 per point, but the contract is worth $2.00') }]);
  expect(await jobQueue.processPositionRepair(user.id)).toMatchObject({ correctPointValues: 0 });
});

const history = [
  order('TVC:GOLD', 'Buy', 2, 100, '09:00', 1), order('TVC:GOLD', 'Sell', 2, 110, '10:00', 2),
  order('BINANCE:BTCUSDT', 'Buy', 0.5, 80000, '09:00', 3), order('BINANCE:BTCUSDT', 'Sell', 0.5, 80100, '10:00', 4),
  order('OANDA:EURUSD', 'Sell', 1000, 1.2, '09:00', 5), order('OANDA:EURUSD', 'Buy', 1000, 1.1, '10:00', 6)
];
const saved = [
  { symbol: 'BINANCE:BTCUSDT', type: 'crypto', qty: 0.5, pnl: 50 },
  { symbol: 'OANDA:EURUSD', type: 'forex', qty: 1000, pnl: 100 },
  { symbol: 'TVC:GOLD', type: 'cfd', qty: 2, pnl: 20 }
];

test.each([['relabelled', true], ['still stored as stocks', false]])('a repeated upload adds nothing when the trades are %s', async (_, migrate) => {
  await upload(...history);
  expect(await trades()).toMatchObject(saved);
  await asOldImport();
  if (migrate) {
    await relabel();
    expect(await trades()).toMatchObject(saved);
  }
  await upload(...history);
  expect(await trades()).toHaveLength(3);
  // The same fills on their own, so no stored order tells them apart.
  await upload(...history.slice(0, 2));
  expect(await trades()).toHaveLength(3);
});

test.each([['relabelled', true], ['still stored as a stock', false]])('a later file closes an open CFD that is %s', async (_, migrate) => {
  await upload(history[0]);
  await asOldImport();
  if (migrate) await relabel();
  // Only the closing fill: the opening one has to come from the stored trade.
  await upload(history[1]);
  expect(await trades()).toMatchObject([{ symbol: 'TVC:GOLD', qty: 2, exit: 110, pnl: 20 }]);
  await upload(history[0], history[1]);
  expect(await trades()).toHaveLength(1);
});

const euroRate = () => db.query(`INSERT INTO fx_daily_rates (base_code, rate_date, source_date, rates, source)
  VALUES ('EUR', '2026-09-01', '2026-09-01', '{"USD": 1.25}', 'frankfurter')
  ON CONFLICT (base_code, rate_date) DO UPDATE SET rates = EXCLUDED.rates`);
// As an older import stored it: euros counted as dollars.
const asEuroDollars = fields => {
  const names = Object.keys(fields);
  return db.query(`UPDATE trades SET instrument_type = 'stock', original_currency = 'USD', exchange_rate = 1, original_entry_price_currency = NULL,
    original_exit_price_currency = NULL, original_pnl_currency = NULL, ${names.map((name, i) => `${name} = $${i + 2}`).join(', ')} WHERE user_id = $1`,
  [user.id, ...Object.values(fields)]);
};
const rawFills = JSON.stringify([
  { action: 'buy', quantity: 1, price: 20000, datetime: '2026-09-01T09:00:00Z', orderId: '11' },
  { action: 'sell', quantity: 1, price: 20100, datetime: '2026-09-01T10:00:00Z', orderId: '12' }]);

test('an index priced in euros is converted once, and a repeated upload adds nothing', async () => {
  await euroRate();
  const ger = [order('FX:GER30', 'Buy', 1, 20000, '09:00', 11), order('FX:GER30', 'Sell', 1, 20100, '10:00', 12)];
  await upload(...ger);
  expect(await trades()).toMatchObject([{ symbol: 'FX:GER30', type: 'cfd', currency: 'EUR', exit: 25125, pnl: 125 }]);
  await upload(...ger);
  expect(await trades()).toHaveLength(1);
  await asEuroDollars({ entry_price: 20000, exit_price: 20100, pnl: 100, executions: rawFills });
  await relabel();
  await upload(...ger);
  expect(await trades()).toMatchObject([{ type: 'cfd', currency: 'EUR', pnl: 100 }]);
});

test.each([['relabelled', true], ['still stored as a stock', false]])('a paper file priced in euros is converted with its commission, and matches a trade that is %s', async (_, migrate) => {
  await euroRate();
  const file = [
    'symbol,,qty,buyPrice,sellPrice,boughtTimestamp,soldTimestamp,Margin,Commission,leverage,status',
    'FX:GER30,,1,20000,20100,1788253200000,1788256800000,,4,,Filled'
  ];
  await uploadFile(file);
  expect(await trades()).toMatchObject([{ symbol: 'GER30', type: 'cfd', currency: 'EUR', pnl: 120 }]);
  await uploadFile(file);
  expect(await trades()).toHaveLength(1);
  await asEuroDollars({ entry_price: 20000, exit_price: 20100, pnl: 96, commission: 4, fees: 0 });
  if (migrate) await relabel();
  await uploadFile(file);
  expect(await trades()).toHaveLength(1);
});

const GENERIC = 'Symbol,Side,Quantity,Price,Date,Time';
const generic = (...rows) => uploadFile([GENERIC, ...rows], 'generic');
test.each([['relabelled', true], ['still stored as stocks', false]])('another source keeps matching trades that are %s', async (_, migrate) => {
  const closed = ['OANDA:XAUUSD,Buy,2,4000,2026-09-01,09:00:00', 'OANDA:XAUUSD,Sell,2,4010,2026-09-01,10:00:00'];
  const opening = 'BINANCE:BTCUSDT,Buy,1,80000,2026-09-01,09:00:00';
  await generic(...closed, opening);
  expect(await trades()).toMatchObject([{ symbol: 'BINANCE:BTCUSDT', type: 'crypto', exit: null }, { symbol: 'OANDA:XAUUSD', type: 'forex', pnl: 20 }]);
  await asOldImport();
  if (migrate) await relabel();
  await generic(...closed);
  await generic(opening, 'BINANCE:BTCUSDT,Sell,1,80100,2026-09-01,11:00:00');
  expect(await trades()).toMatchObject([{ symbol: 'BINANCE:BTCUSDT', qty: 1, exit: 80100, pnl: 100 }, { symbol: 'OANDA:XAUUSD', pnl: 20 }]);
});

test('a contract named without its exchange is stored at its full value', async () => {
  await upload(order('MGCZ6', 'Buy', 1, 4000, '09:00', 21), order('MGCZ6', 'Sell', 1, 4001, '10:00', 22),
    order('COMEX:MCLZ6', 'Buy', 1, 60, '09:00', 23), order('COMEX:MCLZ6', 'Sell', 1, 61, '10:00', 24));
  expect(await trades()).toMatchObject([{ symbol: 'MCLZ6', type: 'future', pnl: 100 }, { symbol: 'MGCZ6', type: 'future', pnl: 10 }]);
});

test.each(['forex', 'crypto', null])('webhook alerts for an index CFD add to and close a trade stored as %s', async old => {
  await euroRate();
  const { normalizeDelivery } = require('../../src/services/tradeIntake/payload');
  const { processDelivery } = require('../../src/services/tradeIntake/processor');
  const alert = async (action, price, time) => {
    const items = normalizeDelivery({ symbol: 'FX:GER30', action, quantity: 1, price, time: `2026-09-01T${time}:00Z` });
    return (await processDelivery(user.id, items)).results.map(result => result.status);
  };
  expect(await alert('buy', 20000, '09:00')).toEqual(['created']);
  if (old) await db.query('UPDATE trades SET instrument_type = $2 WHERE user_id = $1', [user.id, old]);
  expect(await alert('buy', 20100, '09:30')).toEqual(['updated']);
  const close = normalizeDelivery({ symbol: 'FX:GER30', action: 'sell', quantity: 2, price: 20150, time: '2026-09-01T10:00:00Z' });
  expect((await processDelivery(user.id, close)).results).toMatchObject([{ status: expect.stringMatching(/closed|updated/) }]);
  expect(await trades()).toMatchObject([{ qty: 2, currency: 'EUR', exit: 20150, pnl: 200 }]);
});

test('a repeated paper-trading file adds nothing to trades stored as stocks', async () => {
  const file = [
    'symbol,,qty,buyPrice,sellPrice,boughtTimestamp,soldTimestamp,Margin,Commission,leverage,status',
    'TVC:GOLD,,2,100,110,1788253200000,1788256800000,,0,,Filled'
  ];
  await uploadFile(file);
  expect(await trades()).toMatchObject([{ symbol: 'GOLD', type: 'cfd', pnl: 20 }]);
  await asOldImport();
  await uploadFile(file);
  expect(await trades()).toHaveLength(1);
});

test('a file with an empty stop column saves no stop', async () => {
  await uploadFile(['Symbol,Side,Quantity,Entry Price,Exit Price,Entry Date,Exit Date,Stop Loss,Take Profit',
    'AAPL,long,1,100,110,2026-09-01 09:30:00,2026-09-01 10:30:00,,',
    'MSFT,long,1,100,110,2026-09-01 09:30:00,2026-09-01 10:30:00,95,120'], 'generic');
  const { rows } = await db.query('SELECT symbol, stop_loss::float AS stop, take_profit::float AS target, r_value::float AS r FROM trades WHERE user_id = $1 ORDER BY symbol', [user.id]);
  expect(rows).toEqual([{ symbol: 'AAPL', stop: null, target: null, r: null }, { symbol: 'MSFT', stop: 95, target: 120, r: 2 }]);
});
