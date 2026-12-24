const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');

const migration = name => fs.readFileSync(path.join(__dirname, '../../migrations', name), 'utf8');
let user;

beforeEach(async () => {
  const id = randomUUID().slice(0, 8);
  user = (await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'x', true, true, true, 'user') RETURNING *`, [`list-${id}@example.com`, `list_${id}`])).rows[0];
});
afterEach(async () => {
  await db.query('DELETE FROM job_queue WHERE user_id = $1', [user.id]);
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
});
afterAll(() => db.pool.end());

const addTrade = (symbol, fields = {}) => {
  const trade = {
    user_id: user.id, symbol, side: 'long', trade_date: '2026-06-01', entry_time: '2026-06-01T14:00:00Z',
    exit_time: '2026-06-01T15:00:00Z', entry_price: 10, exit_price: 11, quantity: 1, pnl: 1, instrument_type: 'stock', ...fields
  };
  const names = Object.keys(trade);
  return db.query(`INSERT INTO trades (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(trade))
    .then(result => result.rows[0].id);
};
const jobs = async type => (await db.query('SELECT data FROM job_queue WHERE user_id = $1 AND type = $2', [user.id, type])).rows.map(row => row.data);

test('966 renames US shares only and queues their missing MAE/MFE', async () => {
  const closed = await addTrade('NASDAQ:AAPL');
  await addTrade('NYSE:BRK.B', { exit_time: null, exit_price: null, pnl: null });
  await addTrade('AMEX:SPY', { mae: 1, mfe: 2 });
  for (const kept of ['TVC:GOLD', 'OANDA:XAUUSD', 'IDX:BBRI', 'NASDAQ:NAS100', 'MSFT']) await addTrade(kept);
  await addTrade('NASDAQ:EUR', { instrument_type: 'forex' });

  await db.query(migration('966_us_listing_symbols.sql'));

  const symbols = (await db.query('SELECT symbol FROM trades WHERE user_id = $1', [user.id])).rows.map(row => row.symbol).sort();
  expect(symbols).toEqual(['AAPL', 'BRK.B', 'IDX:BBRI', 'MSFT', 'NASDAQ:EUR', 'NASDAQ:NAS100', 'OANDA:XAUUSD', 'SPY', 'TVC:GOLD']);
  expect(await jobs('mae_recalc')).toEqual([{ userId: user.id, tradeIds: [closed], includePostExit: true }]);

  await db.query(migration('966_us_listing_symbols.sql'));
  expect(await jobs('mae_recalc')).toHaveLength(1);
});

test('967 queues one regrade for users with older grades', async () => {
  await addTrade('MSFT', { quality_grade: 'B', quality_metrics: { calculationVersion: 3 } });
  await db.query(migration('967_queue_relative_volume_regrades.sql'));
  await db.query(migration('967_queue_relative_volume_regrades.sql'));
  expect(await jobs('quality_backfill_page')).toEqual([{ userId: user.id, regradeOnly: true }]);

  await db.query('DELETE FROM job_queue WHERE user_id = $1', [user.id]);
  await db.query(`UPDATE trades SET quality_metrics = '{"calculationVersion": 4}' WHERE user_id = $1`, [user.id]);
  await db.query(migration('967_queue_relative_volume_regrades.sql'));
  expect(await jobs('quality_backfill_page')).toEqual([]);
});

test('a trade typed in or edited with its listing is saved under the ticker', async () => {
  const trade = await Trade.create(user.id, {
    symbol: 'NASDAQ:AAPL', side: 'long', entryTime: '2026-06-01T14:00:00Z', tradeDate: '2026-06-01', entryPrice: 10, quantity: 1
  }, { skipAchievements: true, skipApiCalls: true });
  expect(trade.symbol).toBe('AAPL');
  const edited = await Trade.update(trade.id, user.id, { symbol: 'NYSE:IBM' }, { skipAchievements: true, skipApiCalls: true });
  expect(edited.symbol).toBe('IBM');
});
