// Real-Postgres integration test for the CSV import pipeline (issue #340
// broke at exactly this layer: HTTP upload → parse → dedupe → insert →
// status). Runs the real Express app, real auth middleware, real SQL.
const request = require('supertest');
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
// Observe the controller's context while running the real parser.
// Expiration prices come from market data; TEST closes at 95 and ITM at 120.
const mockExpiryCandles = jest.fn(async symbol => {
  if (symbol === 'NOPRICE') throw new Error('No data');
  return [{ time: Date.parse('2025-01-17T14:30:00Z') / 1000, open: 95, close: symbol === 'ITM' ? 120 : 95 }];
});
jest.mock('../../src/utils/yahooFinance', () => {
  const actual = jest.requireActual('../../src/utils/yahooFinance');
  actual.getCandlesInWindow = (...args) => mockExpiryCandles(...args);
  return actual;
});
const parseCSV = jest.spyOn(require('../../src/utils/csvParser'), 'parseCSV');
const { app } = require('../../src/server');
const { generateToken } = require('../../src/middleware/auth');

const TRADESTATION_CSV = [
  'Account,T/D,S/D,Currency,Type,Side,Symbol,Qty,Price,Exec Time,Comm,SEC,TAF,NSCC,Nasdaq,ECN Remove,ECN Add,Gross Proceeds,Net Proceeds,Clr Broker,Liq,Note',
  '12345,4/30/26,5/1/26,USD,2,B,HCAI,100,11.02,7:35:46,0.99,0,0,0.03,0.01,0,0,-1102.00,-1103.03,VIRTU,1,',
  '12345,4/30/26,5/1/26,USD,2,S,HCAI,100,11.61,7:51:52,0.99,0.01,0.01,0.03,0.01,0,0,1161.00,1158.95,VIRTU,1,'
].join('\n');

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const result = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user')
     RETURNING *`,
    [`int-import-${suffix}@example.com`, `int_import_${suffix}`]
  );
  const user = result.rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  return user;
}

async function waitForImport(token, importId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastLog = null;

  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/trades/import/status/${importId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    lastLog = res.body.importLog;

    if (lastLog.status === 'completed' || lastLog.status === 'failed') {
      return lastLog;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }

  throw new Error(`Import ${importId} did not finish in ${timeoutMs}ms (last status: ${lastLog?.status})`);
}

describe('Sample trades (real database)', () => {
  let user;
  let auth;

  beforeEach(async () => {
    user = await createTestUser();
    auth = { Authorization: `Bearer ${generateToken(user)}` };
  });

  afterEach(async () => {
    await db.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  async function explore() {
    await request(app).post('/api/trades/sample-data').set(auth).expect(201);
  }

  test('refreshes a previously empty dashboard immediately', async () => {
    const analytics = async () => (await request(app).get('/api/trades/analytics').set(auth).expect(200)).body.summary.totalTrades;
    expect(await analytics()).toBe(0);
    await explore();
    expect(await analytics()).toBe(12);
    const practice = require('../../src/services/practice');
    expect(await practice.sessions(user.id)).toEqual([]);
    const real = await request(app).get('/api/trades/analytics?excludeSample=true').set(auth).expect(200);
    expect(real.body.summary.totalTrades).toBe(0);
    await request(app).delete('/api/trades/sample-data').set(auth).expect(200);
    expect(await analytics()).toBe(0);
  });

  test('counts a real trade tagged sample for onboarding and analytics', async () => {
    await explore();
    const status = async () => (await request(app).get('/api/users/onboarding-status').set(auth).expect(200)).body;
    expect(await status()).toMatchObject({ has_imported: false });
    await db.query(`UPDATE trades SET broker = 'IBKR' WHERE id IN
      (SELECT id FROM trades WHERE user_id = $1 AND exit_time IS NOT NULL LIMIT 1)`, [user.id]);
    expect(await status()).toMatchObject({ has_imported: true });
    const real = await request(app).get('/api/trades/analytics?excludeSample=true').set(auth).expect(200);
    expect(real.body.summary.totalTrades).toBe(1);
  });

  test('never reuses a sample as an intake position or REST duplicate', async () => {
    const { findOpenIntakeTrade } = require('../../src/services/tradeIntake/processor');
    const { insertRestTrade } = require('../../src/services/restTradeCreation');
    await explore();
    const { rows: [sample] } = await db.query(
      'SELECT * FROM trades WHERE user_id = $1 AND exit_time IS NULL', [user.id]);
    await db.query('INSERT INTO trade_intake_receipts(user_id,key_hash,trade_id) VALUES ($1,$2,$3)',
      [user.id, 'a'.repeat(64), sample.id]);
    const item = { symbol: sample.symbol, instrumentType: 'stock', account: sample.account_identifier };
    expect(await findOpenIntakeTrade(user.id, item)).toBeNull();
    const insert = () => insertRestTrade('SELECT 1 AS inserted', [], sample);
    expect((await insert()).duplicate).toBe(false);
    await db.query("UPDATE trades SET tags = '{}' WHERE id = $1", [sample.id]);
    expect((await findOpenIntakeTrade(user.id, item)).id).toBe(sample.id);
    expect((await insert()).duplicate).toBe(true);
  });

  test.each(['api', 'scheduler', 'broker'])('%s expires only remaining contracts, net of costs', async source => {
    const { expired_options } = require('../../../tests/fixtures/trading-calculation-contracts.json');
    await db.query('UPDATE user_settings SET auto_close_expired_options = true WHERE user_id = $1', [user.id]);
    for (const trade of expired_options) {
      await db.query(`INSERT INTO trades (user_id, symbol, instrument_type, trade_date, entry_time,
        expiration_date, strike_price, option_type, underlying_symbol, side, quantity, entry_price, contract_size, commission, fees, executions)
        VALUES ($1, 'TEST', 'option', '2025-01-02', '2025-01-02T15:00:00Z', '2025-01-17', 100, 'call', 'TEST',
          $2, $3, $4, $5, $6, $7, $8)`,
      [user.id, trade.side, trade.quantity, trade.entry_price, trade.contract_size,
        trade.commission, trade.fees, JSON.stringify(trade.executions)]);
    }
    if (source === 'scheduler') await require('../../src/services/optionsScheduler').closeExpiredOptions();
    if (source === 'broker') expect(await require('../../src/services/brokerSync').closeExpiredOptions(user.id)).toBe(2);
    if (source === 'api') {
      const close = dryRun => request(app).post('/api/trades/expired-options/auto-close').set(auth).send({ dryRun }).expect(200);
      expect((await close(true)).body.options).toHaveLength(2);
      expect((await close(false)).body.closedCount).toBe(2);
      expect((await close(false)).body.closedCount).toBe(0);
    }
    const { rows } = await db.query('SELECT * FROM trades WHERE user_id = $1', [user.id]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const expected = expired_options.find(trade => trade.side === row.side);
      expect(Number(row.pnl)).toBeCloseTo(expected.pnl);
      expect(Number(row.pnl_percent)).toBeCloseTo(expected.pnl_percent);
      expect(Number(row.exit_price)).toBeCloseTo(expected.exit_price);
      expect(row.exit_time.toISOString()).toBe('2025-01-17T21:00:00.000Z');
      expect(row.executions.at(-1)).toMatchObject({ quantity: 1, exit_date: '2025-01-17' });
      expect(row.executions.reduce((sum, fill) => sum + fill.realized_pnl, 0)).toBeCloseTo(expected.pnl);
    }
  });

  test.each(['api', 'scheduler', 'broker'])('%s leaves in-the-money and unpriced options open', async source => {
    await db.query('UPDATE user_settings SET auto_close_expired_options = true WHERE user_id = $1', [user.id]);
    for (const symbol of ['TEST', 'ITM', 'NOPRICE']) {
      await db.query(`INSERT INTO trades (user_id, symbol, instrument_type, trade_date, entry_time,
        expiration_date, strike_price, option_type, underlying_symbol, side, quantity, entry_price, contract_size)
        VALUES ($1, $2, 'option', '2025-01-02', '2025-01-02T15:00:00Z', '2025-01-17', 100, 'call', $2, 'long', 1, 2, 100)`,
      [user.id, symbol]);
    }
    if (source === 'scheduler') await require('../../src/services/optionsScheduler').closeExpiredOptions();
    if (source === 'broker') expect(await require('../../src/services/brokerSync').closeExpiredOptions(user.id)).toBe(1);
    if (source === 'api') {
      const { body } = await request(app).post('/api/trades/expired-options/auto-close').set(auth).send({}).expect(200);
      expect(body.closedCount).toBe(1);
      expect(body.needs_review.map(t => [t.symbol, t.reason]).sort()).toEqual([['ITM', 'in_the_money'], ['NOPRICE', 'unknown']]);
    }
    const { rows } = await db.query('SELECT symbol, pnl, exit_time FROM trades WHERE user_id = $1 ORDER BY symbol', [user.id]);
    expect(rows.map(r => [r.symbol, r.exit_time !== null])).toEqual([['ITM', false], ['NOPRICE', false], ['TEST', true]]);
    expect(Number(rows[2].pnl)).toBe(-200);
  });

  test('broker sync honours a user who turned auto-close off', async () => {
    await db.query('UPDATE user_settings SET auto_close_expired_options = false WHERE user_id = $1', [user.id]);
    await db.query(`INSERT INTO trades (user_id, symbol, instrument_type, trade_date, entry_time,
      expiration_date, strike_price, option_type, underlying_symbol, side, quantity, entry_price, contract_size)
      VALUES ($1, 'TEST', 'option', '2025-01-02', '2025-01-02T15:00:00Z', '2025-01-17', 100, 'call', 'TEST', 'long', 1, 2, 100)`, [user.id]);
    expect(await require('../../src/services/brokerSync').closeExpiredOptions(user.id)).toBe(0);
  });

  test('option expiry and execution repair leave samples untouched', async () => {
    await explore();
    await db.query(`INSERT INTO user_settings(user_id, auto_close_expired_options) VALUES ($1, true)
      ON CONFLICT (user_id) DO UPDATE SET auto_close_expired_options = true`, [user.id]);
    await db.query(`UPDATE trades SET instrument_type = 'option', strike_price = 100,
      underlying_symbol = symbol, option_type = 'call', expiration_date = CURRENT_DATE - 1
      WHERE user_id = $1 AND exit_time IS NULL`, [user.id]);
    await db.query(`UPDATE trades SET executions = '[{"action":"buy","quantity":1}]'
      WHERE user_id = $1 AND exit_time IS NOT NULL`, [user.id]);
    const repair = await request(app).post('/api/trades/repair-inconsistent').set(auth).send({}).expect(200);
    expect(repair.body.inconsistentCount).toBe(0);
    const expired = await request(app).get('/api/trades/expired-options').set(auth).expect(200);
    expect(expired.body.count).toBe(0);
    await require('../../src/services/optionsScheduler').closeExpiredOptions();
    expect(await require('../../src/services/brokerSync').closeExpiredOptions(user.id)).toBe(0);
    await request(app).post('/api/trades/expired-options/auto-close').set(auth).send({}).expect(200);
    expect((await db.query('SELECT id FROM trades WHERE user_id = $1 AND exit_time IS NULL', [user.id])).rowCount).toBe(1);
  });

  test('creating samples awards no achievements or XP', async () => {
    await explore();
    const AchievementService = require('../../src/services/achievementService');
    const stats = await AchievementService.getUserStats(user.id);
    expect(stats.experience_points).toBe(0);
    expect(stats.achievement_count).toBe(0);
    expect((await AchievementService.getUserAchievementStats(user.id)).trades).toHaveLength(0);
  });

  test('later reward checks see no sample activity', async () => {
    const achievements = require('../../src/services/achievementService');
    const practice = require('../../src/services/practiceRewards');
    const challenges = require('../../src/services/challengeService');
    // A fresh account also qualifies for registration and page-visit rewards.
    await achievements.checkAndAwardAchievements(user.id);
    const before = await achievements.getUserStats(user.id);
    await explore();
    await achievements.checkAndAwardAchievements(user.id);
    await achievements.updateTradingStreak(user.id);
    expect(await achievements.getUserStats(user.id)).toMatchObject({
      experience_points: before.experience_points,
      achievement_count: before.achievement_count,
      longest_streak_days: 0
    });
    expect(await practice.readActivity(user.id)).toMatchObject({ diary: [], tradeDays: [] });
    expect(await challenges.calculateChallengeProgress(user.id, {
      criteria: { type: 'trading_days' }, start_date: '2000-01-01', end_date: '2100-01-01'
    })).toBe(0);
  });

  test('broker sync sees only real positions even when the user tags one sample', async () => {
    const ibkr = require('../../src/services/brokerSync/ibkrService');
    await explore();
    expect((await ibkr.getExistingContext(user.id)).existingOpenPositions).toEqual([]);
    const { rows: [real] } = await db.query(
      `UPDATE trades SET broker = 'IBKR' WHERE user_id = $1 AND exit_time IS NULL RETURNING id, trade_date`,
      [user.id]
    );
    const context = await ibkr.getExistingContext(user.id);
    expect(context.existingOpenPositions.map(t => t.id)).toEqual([real.id]);
    const duplicates = await ibkr.getExistingTradesForDuplicateCheck(user.id, [{ tradeDate: real.trade_date }]);
    expect(duplicates.map(t => t.id)).toEqual([real.id]);
    const res = await request(app).post('/api/trades/import').set(auth)
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv').field('broker', 'tradestation').expect(202);
    const log = await waitForImport(auth.Authorization.slice(7), res.body.importId);
    expect(log.status).toBe('completed');
    const contextPassed = parseCSV.mock.calls.find(([, , ctx]) => ctx.importId === res.body.importId)[2];
    expect(contextPassed.existingPositions.AAPL).toMatchObject({ id: real.id, account_identifier: 'SAMPLE' });
    expect((await ibkr.getExistingContext(user.id)).existingOpenPositions.map(t => t.id)).toEqual([real.id]);
  });

  test('preserves every AAPL round trip when removing the open sample position', async () => {
    await explore();
    const rows = TRADESTATION_CSV.split('\n').slice(1).join('\n');
    const csv = [TRADESTATION_CSV, ...[8, 9, 10].map(hour =>
      rows.replaceAll('HCAI', 'AAPL').replaceAll(',7:', `,${hour}:`)
    )].join('\n');
    const res = await request(app).post('/api/trades/import').set(auth)
      .attach('file', Buffer.from(csv), 'trades.csv').field('broker', 'tradestation').expect(202);
    const log = await waitForImport(auth.Authorization.slice(7), res.body.importId);
    expect(log.status).toBe('completed');
    expect(log.trades_imported).toBe(4);
    // The import log is marked complete before cleanup and achievement checks.
    const deadline = Date.now() + 5000;
    let earned;
    do {
      earned = await db.query(
        `SELECT 1 FROM user_achievements ua JOIN achievements a ON a.id = ua.achievement_id
         WHERE ua.user_id = $1 AND a.criteria->>'type' = 'first_profitable_trade'`, [user.id]
      );
      if (earned.rowCount) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    expect(earned.rowCount).toBeGreaterThan(0);
    const { rows: trades } = await db.query(
      'SELECT symbol, import_id, exit_time FROM trades WHERE user_id = $1 ORDER BY entry_time', [user.id]
    );
    expect(trades.map(t => t.symbol)).toEqual(['HCAI', 'AAPL', 'AAPL', 'AAPL']);
    expect(trades.every(t => t.import_id === res.body.importId && t.exit_time)).toBe(true);
  });
});

describe('Robinhood option imports', () => {
  const { robinhood_options: fixture } = require('../../../tests/fixtures/trading-calculation-contracts.json');
  let user;
  beforeEach(async () => { user = await createTestUser(); });
  afterEach(async () => { await db.query('DELETE FROM users WHERE id = $1', [user.id]); });

  async function upload(rows) {
    const token = generateToken(user);
    const csv = [fixture.header, ...rows].join('\n');
    const response = await request(app).post('/api/trades/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(csv), 'robinhood.csv').field('broker', 'auto').expect(202);
    const log = await waitForImport(token, response.body.importId);
    expect(log).toMatchObject({ status: 'completed', trades_failed: 0 });
    return (await db.query(
      `SELECT underlying_symbol, side, quantity::float, entry_price::float, exit_price::float,
              exit_time IS NOT NULL AS closed, fees::float, pnl::float
       FROM trades WHERE user_id = $1 ORDER BY underlying_symbol, entry_price`, [user.id]
    )).rows;
  }

  test('matches only available contracts and preserves unmatched exits and net fees on reimport', async () => {
    const trades = await upload(fixture.rows);
    expect(trades).toMatchObject([
      { underlying_symbol: 'AAPL', side: 'short', quantity: 2, fees: fixture.fees, pnl: fixture.net_pnl },
      { underlying_symbol: 'AMD', side: 'long', quantity: 1, exit_price: 0, pnl: -200 },
      { underlying_symbol: 'SPY', side: 'short', closed: true, entry_price: null, exit_price: 1, pnl: null, fees: 0.04 },
      { underlying_symbol: 'TSLA', side: 'long', closed: true, entry_price: null, exit_price: 3, pnl: null, fees: 0.05 }
    ]);
    expect(await upload(fixture.rows)).toEqual(trades);
  });

  test('charges both sides when the opening and closing fills arrive in separate files', async () => {
    const [close, open] = fixture.rows.filter(row => row.includes(',AAPL,'));
    await upload([open]);
    expect(await upload([close])).toMatchObject([
      { side: 'short', quantity: 2, fees: fixture.fees, pnl: fixture.net_pnl, closed: true }
    ]);
  });

  test('a same-day reopen keeps its own basis', async () => {
    const trades = await upload(fixture.same_day_rows);
    expect(trades).toMatchObject([
      { entry_price: 2, exit_price: 3, pnl: 100, closed: true },
      { entry_price: 4, exit_price: null, pnl: null, closed: false }
    ]);
    expect(await upload(fixture.same_day_rows)).toEqual(trades);
  });
});

describe('CSV import pipeline (TradeStation, real database)', () => {
  let user;
  let token;

  beforeAll(async () => {
    user = await createTestUser();
    token = generateToken(user);
  });

  afterAll(async () => {
    if (user) {
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
    await db.pool.end();
  });

  test.each([
    ['matching accounts', '12345', '12345'],
    ['blank accounts', '', ''],
    ['blank opening account', '', '12345']
  ])('closes an overnight TradeStation long in place with %s', async (_, dayOne, dayTwo) => {
    const trader = await createTestUser();
    const authToken = generateToken(trader);
    const upload = async (file, row) => {
      const csv = [TRADESTATION_CSV.split('\n')[0], row].join('\n');
      const response = await request(app).post('/api/trades/import')
        .set('Authorization', `Bearer ${authToken}`)
        .attach('file', Buffer.from(csv), file).field('broker', 'tradestation').expect(202);
      const log = await waitForImport(authToken, response.body.importId);
      expect(log).toMatchObject({ status: 'completed', trades_failed: 0, trades_imported: 1 });
    };
    const positions = async () => (await db.query(
      'SELECT id, symbol, side, quantity, exit_price, exit_time, pnl FROM trades WHERE user_id = $1',
      [trader.id]
    )).rows;

    try {
      await upload('day1.csv', `${dayOne},12/14/26,12/15/26,USD,2,B,AAPL,100,230.00,10:00:00,0.99,0,0,0,0,0,0,-23000,-23000.99,VIRTU,1,`);
      const open = await positions();
      expect(open).toMatchObject([{ symbol: 'AAPL', side: 'long', exit_time: null }]);

      await upload('day2.csv', `${dayTwo},12/15/26,12/16/26,USD,2,S,AAPL,100,233.00,11:00:00,0.99,0,0,0,0,0,0,23300,23299.01,VIRTU,1,`);
      const closed = await positions();
      expect(closed).toMatchObject([{ id: open[0].id, symbol: 'AAPL', side: 'long', exit_time: expect.anything() }]);
      expect(Number(closed[0].quantity)).toBe(100);
      expect(Number(closed[0].exit_price)).toBe(233);
      expect(Number(closed[0].pnl)).toBeCloseTo(298.02, 2);
    } finally {
      await db.query('DELETE FROM users WHERE id = $1', [trader.id]);
    }
  });

  test('rejects the import without authentication', async () => {
    const res = await request(app)
      .post('/api/trades/import')
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv')
      .field('broker', 'tradestation');

    expect(res.status).toBe(401);
  });

  test('rejects an override to an account the user does not own', async () => {
    const res = await request(app)
      .post('/api/trades/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv')
      .field('broker', 'tradestation')
      .field('account_mode', 'override')
      .field('accountId', randomUUID());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Selected account was not found');
  });

  test('imports a TradeStation round trip end to end', async () => {
    const res = await request(app)
      .post('/api/trades/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv')
      .field('broker', 'tradestation');

    expect(res.status).toBe(202);
    expect(res.body.importId).toBeDefined();

    const importLog = await waitForImport(token, res.body.importId);
    expect(importLog.status).toBe('completed');

    // The round trip landed in the database with the right economics.
    const trades = await db.query(
      'SELECT * FROM trades WHERE user_id = $1 ORDER BY entry_time',
      [user.id]
    );
    expect(trades.rows).toHaveLength(1);

    const trade = trades.rows[0];
    expect(trade.symbol).toBe('HCAI');
    expect(trade.side).toBe('long');
    expect(parseFloat(trade.quantity)).toBe(100);
    expect(parseFloat(trade.entry_price)).toBeCloseTo(11.02, 4);
    expect(parseFloat(trade.exit_price)).toBeCloseTo(11.61, 4);
    expect(trade.import_id).toBe(res.body.importId);
    // Gross P&L is $59; commissions ($1.98) and exchange fees ($0.10) come out.
    expect(parseFloat(trade.pnl)).toBeCloseTo(56.92, 2);
    expect(parseFloat(trade.commission)).toBeCloseTo(1.98, 2);

    // The trade list API serves it back.
    const listRes = await request(app)
      .get('/api/trades')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    const listTrades = listRes.body.trades || listRes.body;
    expect(listTrades.some(t => t.symbol === 'HCAI')).toBe(true);

    // Analytics agree with the stored trade (cache was invalidated by import).
    const analyticsRes = await request(app)
      .get('/api/trades/analytics')
      .set('Authorization', `Bearer ${token}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.summary.totalTrades).toBe(1);
    expect(analyticsRes.body.summary.winningTrades).toBe(1);
    expect(analyticsRes.body.summary.totalPnL).toBeCloseTo(parseFloat(trade.pnl), 2);
  });

  test('re-importing the same file does not create duplicate trades', async () => {
    const res = await request(app)
      .post('/api/trades/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv')
      .field('broker', 'tradestation');

    expect(res.status).toBe(202);
    const importLog = await waitForImport(token, res.body.importId);
    expect(importLog.status).toBe('completed');

    const trades = await db.query(
      'SELECT id FROM trades WHERE user_id = $1',
      [user.id]
    );
    expect(trades.rows).toHaveLength(1);
  });

  test('None imports an identical trade separately without changing the assigned trade', async () => {
    await db.query(
      `UPDATE trades
       SET account_identifier = 'ACCOUNT-A'
       WHERE user_id = $1`,
      [user.id]
    );

    const res = await request(app)
      .post('/api/trades/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(TRADESTATION_CSV), 'trades.csv')
      .field('broker', 'tradestation')
      .field('account_mode', 'none');

    expect(res.status).toBe(202);
    const importLog = await waitForImport(token, res.body.importId);
    expect(importLog.status).toBe('completed');

    const trades = await db.query(
      'SELECT account_identifier, import_id FROM trades WHERE user_id = $1 ORDER BY created_at',
      [user.id]
    );
    expect(trades.rows).toHaveLength(2);
    expect(trades.rows.filter(trade => trade.account_identifier === 'ACCOUNT-A')).toHaveLength(1);
    expect(trades.rows.filter(trade => trade.account_identifier === null)).toHaveLength(1);
    expect(trades.rows.find(trade => trade.account_identifier === null).import_id).toBe(res.body.importId);
  });
});
