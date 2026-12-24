const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const analytics = require('../../src/controllers/analytics.controller');

const SYMBOL = 'TCND';
let user;

beforeEach(async () => {
  const id = randomUUID().slice(0, 8);
  user = (await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'x', true, true, true, 'user') RETURNING *`, [`cond-${id}@example.com`, `cond_${id}`])).rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
});
afterEach(async () => {
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
});
afterAll(() => db.pool.end());

function addTrade(fields) {
  const trade = {
    user_id: user.id, symbol: SYMBOL, side: 'long', trade_date: '2026-06-01', entry_time: '2026-06-01T14:00:00Z',
    exit_time: '2026-06-01T15:00:00Z', entry_price: 10, exit_price: 11, quantity: 1, pnl: 1, instrument_type: 'stock', ...fields
  };
  const names = Object.keys(trade);
  return db.query(`INSERT INTO trades (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(trade));
}

async function report() {
  const res = { json: jest.fn() };
  await analytics.getTradeConditions({ user, query: {} }, res, error => { throw error; });
  return Object.fromEntries(res.json.mock.calls[0][0].conditions.map(condition => [condition.key, condition]));
}
const counts = condition => Object.fromEntries(condition.buckets.map(bucket => [bucket.label, bucket.total_trades]));

test('places trades by the facts of their own day', async () => {
  await addTrade({ quality_metrics: { calculationVersion: 4, gap: 6, relativeVolume: 4 } });
  // Older versions measured volume (before 4) and the gap (before 3) wrongly.
  await addTrade({ pnl: -1, exit_price: 9, quality_metrics: { calculationVersion: 3, gap: 6, relativeVolume: 0.1 } });
  await addTrade({ quality_metrics: { calculationVersion: 2, gap: 6, relativeVolume: 0.1 } });
  await addTrade({}); // never graded
  await addTrade({ symbol: 'MESM6', instrument_type: 'future', point_value: 5, underlying_asset: 'MES', contract_month: '06', contract_year: 2026 });

  const { price_move, relative_volume, days_to_expiration } = await report();
  expect(counts(price_move)).toEqual({ 'Up 5% or more': 2 });
  expect(price_move.buckets[0]).toMatchObject({ winning_trades: 1, losing_trades: 1, total_pnl: 0 });
  expect(price_move.trades_without_data).toBe(2);
  expect(counts(relative_volume)).toEqual({ 'Very busy, 3x or more': 1 });
  expect(relative_volume.trades_without_data).toBe(3);
  expect(days_to_expiration).toBeUndefined();
});

test('groups options by expiry and strike', async () => {
  const option = { instrument_type: 'option', underlying_symbol: SYMBOL, contract_size: 100, option_type: 'call' };
  await addTrade({ ...option, strike_price: 10, expiration_date: '2026-06-01', quality_metrics: { calculationVersion: 3, moneyness: 0.5, spotSource: 'historical' } });
  await addTrade({ ...option, strike_price: 12, expiration_date: '2026-06-20', entry_time: '2026-06-01T16:00:00Z', quality_metrics: { calculationVersion: 3, moneyness: -20, spotSource: 'live' } });
  const conditions = await report();
  expect(counts(conditions.days_to_expiration)).toEqual({ 'Same day': 1, '8 to 30 days': 1 });
  expect(counts(conditions.strike_distance)).toEqual({ 'Near the money, within 2%': 1 });
  expect(conditions.strike_distance.trades_without_data).toBe(1);
});

test('counts a spread once when the trader groups legs into positions', async () => {
  const leg = { instrument_type: 'option', underlying_symbol: SYMBOL, contract_size: 100, option_type: 'call', expiration_date: '2026-06-20' };
  const metrics = { calculationVersion: 3, moneyness: 0.5, spotSource: 'historical' };
  await addTrade({ ...leg, strike_price: 10, pnl: 3, quality_metrics: metrics });
  await addTrade({ ...leg, strike_price: 12, pnl: -1, quality_metrics: metrics });
  await db.query('UPDATE user_settings SET analytics_position_grouping = true WHERE user_id = $1', [user.id]);

  const { days_to_expiration, strike_distance } = await report();
  expect(days_to_expiration.buckets).toHaveLength(1);
  expect(days_to_expiration.buckets[0]).toMatchObject({ total_trades: 1, winning_trades: 1, total_pnl: 2 });
  expect(strike_distance).toBeUndefined();
});

test.each([[1, 'none'], [40, 'strong']])('trades spread over %i day(s) per condition: %s evidence', async (days, strength) => {
  for (let i = 0; i < 80; i++) {
    const up = i % 2 === 0, day = new Date(Date.UTC(2026, 0, 1 + (Math.floor(i / 2) % days) * 2 + (up ? 0 : 1))).toISOString().slice(0, 10);
    await addTrade({
      trade_date: day, entry_time: `${day}T14:${String(i % 60).padStart(2, '0')}:00Z`, exit_time: `${day}T16:00:00Z`,
      pnl: up ? 1 : -1, exit_price: up ? 11 : 9, quality_metrics: { calculationVersion: 3, gap: up ? 6 : 0 }
    });
  }
  const { price_move } = await report();
  expect(counts(price_move)).toEqual({ 'Within 1%': 40, 'Up 5% or more': 40 });
  expect(price_move.finding?.strength || 'none').toBe(strength);
});
