// Prices are stored by ticker, and an option row carries its underlying's
// ticker. None of the open-position views may use one for the other.
const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const Portfolio = require('../../src/services/portfolioService');
const Holdings = require('../../src/services/holdingsService');
const TradeQueries = require('../../src/services/tradeQueries');
const { hasOwnQuote, hasOwnQuoteSql } = require('../../src/utils/ownQuote');

let user;
beforeAll(async () => {
  const id = randomUUID().slice(0, 8);
  ({ rows: [user] } = await db.query(`INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
    VALUES ($1, $2, 'x', true, true, true, 'user') RETURNING *`, [`quote-${id}@example.com`, `quote_${id}`]));
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  await db.query(`INSERT INTO price_monitoring (symbol, current_price, data_source, last_updated)
    VALUES ('QTA', 150, 'test', now()), ('ES', 68, 'test', now())
    ON CONFLICT (symbol) DO UPDATE SET current_price = excluded.current_price, last_updated = now()`);
  await db.query(`INSERT INTO trades (user_id, symbol, underlying_symbol, side, trade_date, entry_time, quantity, entry_price,
      instrument_type, strike_price, option_type, expiration_date, contract_size, underlying_asset, contract_month, contract_year, point_value)
    VALUES ($1,'QTA',NULL,'long',current_date,now()-interval '1 hour',10,100,'stock',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
      ($1,'QTA','QTA','long',current_date,now()-interval '1 hour',2,3,'option',140,'call',current_date+30,100,NULL,NULL,NULL,NULL),
      ($1,'ES',NULL,'long',current_date,now()-interval '1 hour',1,5000,'future',NULL,NULL,NULL,NULL,'ES','Z',2026,50)`, [user.id]);
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
  await db.query("DELETE FROM price_monitoring WHERE symbol = 'QTA' OR (symbol = 'ES' AND data_source = 'test')");
  await db.pool.end();
});

test('the trade list prices only the shares', async () => {
  const result = await TradeQueries.findByUser(user.id, {}, { limit: 10 });
  const trades = Array.isArray(result) ? result : result.trades;
  expect(Object.fromEntries(trades.map(t => [t.instrument_type, t.current_price === null ? null : Number(t.current_price)])))
    .toEqual({ stock: 150, option: null, future: null });
});

test('the portfolio keeps contracts apart from shares and unpriced', async () => {
  const positions = await Portfolio.getPositions(user.id);
  const shares = positions.find(p => p.symbol === 'QTA' && p.hasOwnQuote !== false);
  const contracts = positions.find(p => p.symbol === 'QTA' && p.hasOwnQuote === false);
  expect(shares).toMatchObject({ totalShares: 10, currentPrice: 150, currentValue: 1500 });
  expect(contracts.totalShares).toBe(2);
  expect(contracts.currentPrice).toBeNull();
});

test('holdings keep contracts apart from shares and unpriced', async () => {
  const holdings = await Holdings.refreshPrices(user.id);
  const mine = holdings.filter(h => h.symbol === 'QTA');
  expect(mine).toHaveLength(2);
  expect(mine.find(h => h.hasOwnQuote === false).currentPrice ?? null).toBeNull();
  expect(Number(mine.find(h => h.hasOwnQuote !== false).currentPrice)).toBe(150);
});

test('the SQL and JavaScript rules agree', async () => {
  const cases = [['stock', 'ES'], [null, 'ES'], ['crypto', 'BTC'], ['option', 'QTA'], ['Option', 'QTA'],
    ['future', 'ES'], ['futures', 'CL'], ['future', 'ESZ26'], ['future', 'ES=F'], ['future', '6E']];
  for (const [instrument_type, symbol] of cases) {
    const { rows } = await db.query(`SELECT ${hasOwnQuoteSql('t')} AS own FROM (SELECT $1::text AS instrument_type, $2::text AS symbol) t`, [instrument_type, symbol]);
    expect([instrument_type, symbol, rows[0].own]).toEqual([instrument_type, symbol, hasOwnQuote({ instrument_type, symbol })]);
  }
});
