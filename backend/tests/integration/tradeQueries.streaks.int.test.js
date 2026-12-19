// Real-Postgres check of the canonical win/loss streak query: tick-based
// breakeven tolerance is applied in SQL, evening exits land on the user's
// local day, filters narrow the population, and getAnalytics().streaks matches
// TradeQueries.getStreaks().
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');
const settingsCache = require('../../src/services/settingsCache');
const { invalidateUserTimezoneCache } = require('../../src/utils/timezone');

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const result = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role, timezone)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user', 'America/New_York')
     RETURNING *`,
    [`int-streaks-${suffix}@example.com`, `int_streaks_${suffix}`]
  );
  const user = result.rows[0];
  await db.query(
    `INSERT INTO user_settings (user_id, breakeven_tolerance_ticks)
     VALUES ($1, 2)
     ON CONFLICT (user_id) DO UPDATE SET breakeven_tolerance_ticks = 2`,
    [user.id]
  );
  return user;
}

// ES future: tick 0.25 x $50 = $12.50 per tick, so a 2-tick tolerance on one
// contract is $25 of gross P&L.
async function insertTrade(userId, { exitTime, pnl, commission = 0, account = 'ACC1' }) {
  await db.query(
    `INSERT INTO trades (
       user_id, symbol, instrument_type, underlying_asset, contract_month, contract_year,
       tick_size, point_value, side, quantity, entry_price, exit_price, entry_time, exit_time, trade_date,
       pnl, commission, fees, account_identifier
     ) VALUES ($1, 'ESH6', 'future', 'ES', 'MAR', 2026, 0.25, 50, 'long', 1, 5000, 5001,
       ($2::timestamptz - INTERVAL '10 minutes'), $2::timestamptz,
       (($2::timestamptz - INTERVAL '10 minutes') AT TIME ZONE 'America/New_York')::date,
       $3, $4, 0, $5)`,
    [userId, exitTime, pnl, commission, account]
  );
}

describe('TradeQueries.getStreaks (real database)', () => {
  let user;

  beforeAll(async () => {
    user = await createTestUser();
    settingsCache.invalidate(user.id);
    invalidateUserTimezoneCache(user.id);

    // Mar 9 (New York): a $100 win in the morning, then a -$150 loss exited at
    // 9:30 PM local (01:30 UTC on Mar 10) -> Mar 9 is a losing day.
    await insertTrade(user.id, { exitTime: '2026-03-09T14:00:00Z', pnl: 100 });
    await insertTrade(user.id, { exitTime: '2026-03-10T01:30:00Z', pnl: -150 });
    // Mar 10: a scratch (gross +$12.50 = 1 tick, net -$2.50 after commission)
    // is breakeven under the 2-tick tolerance, then a -$60 loss.
    await insertTrade(user.id, { exitTime: '2026-03-10T15:00:00Z', pnl: -2.5, commission: 15 });
    await insertTrade(user.id, { exitTime: '2026-03-10T16:00:00Z', pnl: -60 });
    // Mar 11: a scratch only -> a breakeven day, skipped.
    await insertTrade(user.id, { exitTime: '2026-03-11T15:00:00Z', pnl: -4, commission: 16.5 });
    // Another account, excluded by the account filter below.
    await insertTrade(user.id, { exitTime: '2026-03-12T15:00:00Z', pnl: 500, account: 'ACC2' });
  });

  afterAll(async () => {
    if (user) {
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
    await db.pool.end();
  });

  test('skips breakeven trades/days and buckets evening exits on the local day', async () => {
    const streaks = await TradeQueries.getStreaks(user.id, { accounts: ['ACC1'] });

    expect(streaks.byTrade.recent.map(t => t.outcome)).toEqual(['win', 'loss', 'breakeven', 'loss', 'breakeven']);
    expect(streaks.byTrade.current).toMatchObject({ type: 'loss', length: 2, pnl: -210 });
    expect(streaks.byTrade.longestWin.length).toBe(1);

    expect(streaks.byDay.recent).toEqual([
      { date: '2026-03-09', pnl: -50, trades: 2, outcome: 'loss' },
      { date: '2026-03-10', pnl: -62.5, trades: 2, outcome: 'loss' },
      { date: '2026-03-11', pnl: -4, trades: 1, outcome: 'breakeven' }
    ]);
    expect(streaks.byDay.current).toMatchObject({ type: 'loss', length: 2, startDate: '2026-03-09', endDate: '2026-03-10' });
  });

  test('respects filters, including close-day date bounds', async () => {
    const all = await TradeQueries.getStreaks(user.id, {});
    expect(all.byTrade.current).toMatchObject({ type: 'win', length: 1, pnl: 500 });

    const fromMar10 = await TradeQueries.getStreaks(user.id, { accounts: ['ACC1'], startDate: '2026-03-10' });
    expect(fromMar10.byDay.recent.map(d => d.date)).toEqual(['2026-03-10', '2026-03-11']);
    expect(fromMar10.byTrade.current).toMatchObject({ type: 'loss', length: 1 });
  });

  test('getAnalytics exposes the same streaks', async () => {
    const filters = { accounts: ['ACC1'] };
    const analytics = await TradeQueries.getAnalytics(user.id, filters);
    const streaks = await TradeQueries.getStreaks(user.id, filters);

    expect(analytics.streaks).toEqual(streaks);
    expect(analytics.recentTradePnls.map(t => t.outcome)).toEqual(['win', 'loss', 'breakeven', 'loss', 'breakeven']);
  });
});
