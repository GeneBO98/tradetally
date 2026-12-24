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

const relabel = () => db.query(fs.readFileSync(path.join(__dirname, '../../migrations/968_tradingview_instrument_types.sql'), 'utf8'));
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
async function uploadFile(lines) {
  const res = await request(app).post('/api/trades/import')
    .set('Authorization', `Bearer ${generateToken(user)}`)
    .field('broker', 'tradingview')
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

test('968 gives stored trades the type the parser gives new ones', async () => {
  const expected = Object.entries(cases.types).flatMap(([type, symbols]) => symbols.map(symbol => [symbol, type]));
  for (const [symbol] of expected) await addTrade(symbol);
  await relabel();
  const stored = await trades();
  expect(Object.fromEntries(stored.map(trade => [trade.symbol, trade.type]))).toEqual(Object.fromEntries(expected));
  expect(stored.every(trade => trade.pnl === 2 && trade.currency === 'USD')).toBe(true);
});

test('968 leaves other brokers, set types and unexplained results alone', async () => {
  const other = user;
  user = await newUser();
  await addTrade('OANDA:XAUUSD', { broker: 'generic' });
  await addTrade('TVC:SILVER', { instrument_type: 'crypto' });
  await addTrade('TVC:GOLD', { pnl: 200 });
  for (const pair of cases.otherQuotePairs) await addTrade(pair, { user_id: other.id });
  await addTrade('TVC:DJI', { exit_time: null, exit_price: null, pnl: null });
  await relabel();
  expect((await trades()).map(trade => [trade.symbol, trade.type])).toEqual([
    ['OANDA:XAUUSD', 'stock'], ['TVC:DJI', 'cfd'], ['TVC:GOLD', 'stock'], ['TVC:SILVER', 'crypto']]);
  const pairs = await db.query('SELECT DISTINCT instrument_type AS type FROM trades WHERE user_id = $1', [other.id]);
  expect(pairs.rows).toEqual([{ type: 'stock' }]);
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
