// Real-Postgres integration test for TradeQueries.getAnalytics. The unit
// suite asserts SQL strings; this suite executes the real SQL, including the
// whole-trade position grouping mode from issue #339 (the SNOW bull put
// example: two legs, +684.37 and -477.62, must count as ONE winning trade
// when grouping is on and two trades / 50% win rate when off).
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');
// User.getSettings is memoized (services/settingsCache); these tests toggle
// analytics_position_grouping with raw SQL, so drop the memo after each write.
const settingsCache = require('../../src/services/settingsCache');

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const result = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user')
     RETURNING *`,
    [`int-analytics-${suffix}@example.com`, `int_analytics_${suffix}`]
  );
  const user = result.rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  return user;
}

async function insertOptionLeg(userId, overrides = {}) {
  const leg = {
    symbol: 'SNOW260116P00400000',
    underlying_symbol: 'SNOW',
    instrument_type: 'option',
    option_type: 'put',
    strike_price: 400,
    expiration_date: '2026-01-16',
    side: 'long',
    quantity: 1,
    entry_price: 5,
    exit_price: 6,
    entry_time: '2026-01-02T15:00:00Z',
    exit_time: '2026-01-05T15:00:00Z',
    trade_date: '2026-01-02',
    pnl: 100,
    commission: 0,
    fees: 0,
    account_identifier: 'ACC1',
    position_group_id: null,
    ...overrides
  };

  await db.query(
    `INSERT INTO trades (
       user_id, symbol, underlying_symbol, instrument_type, option_type,
       strike_price, expiration_date, side, quantity, entry_price, exit_price,
       entry_time, exit_time, trade_date, pnl, commission, fees, account_identifier,
       position_group_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      userId, leg.symbol, leg.underlying_symbol, leg.instrument_type, leg.option_type,
      leg.strike_price, leg.expiration_date, leg.side, leg.quantity, leg.entry_price,
      leg.exit_price, leg.entry_time, leg.exit_time, leg.trade_date, leg.pnl,
      leg.commission, leg.fees, leg.account_identifier, leg.position_group_id
    ]
  );
}

describe('TradeQueries.getAnalytics (real database)', () => {
  let user;

  beforeAll(async () => {
    user = await createTestUser();

    // The SNOW bull put spread from issue #339: one winning short leg, one
    // losing long leg, opened at the same time in the same account.
    await insertOptionLeg(user.id, {
      symbol: 'SNOW260116P00400000',
      side: 'short',
      strike_price: 400,
      pnl: 684.37
    });
    await insertOptionLeg(user.id, {
      symbol: 'SNOW260116P00395000',
      side: 'long',
      strike_price: 395,
      pnl: -477.62
    });
  });

  afterAll(async () => {
    if (user) {
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
    await db.pool.end();
  });

  test('loss-aversion batches refresh stored P&L and winner status after an edit', async () => {
    const service = require('../../src/services/lossAversionAnalyticsService');
    const { rows } = await db.query('SELECT id, symbol, pnl FROM trades WHERE user_id = $1', [user.id]);
    const store = async trades => {
      const { patterns } = await service.analyzeTradePatterns(
        trades.map(t => ({ ...t, hold_time_minutes: 12 })), 12, 12);
      await service.storeTradePatterns(user.id, patterns);
    };
    await store(rows);
    await store(rows.map(t => ({ ...t, pnl: -5 })));
    const saved = await db.query('SELECT is_winner, pnl FROM trade_hold_patterns WHERE user_id = $1', [user.id]);
    expect(saved.rows).toHaveLength(2);
    expect(saved.rows.every(t => !t.is_winner && Number(t.pnl) === -5)).toBe(true);
  });

  test('per-leg mode counts each leg as a trade', async () => {
    const analytics = await TradeQueries.getAnalytics(user.id, {});

    expect(analytics.summary.totalTrades).toBe(2);
    expect(analytics.summary.winningTrades).toBe(1);
    expect(analytics.summary.losingTrades).toBe(1);
    expect(analytics.summary.winRate).toBeCloseTo(50, 1);
    expect(analytics.summary.totalPnL).toBeCloseTo(206.75, 2);

    // Daily Win Rate & P/R widget data follows per-leg counting.
    expect(analytics.dailyWinRate).toHaveLength(1);
    expect(parseInt(analytics.dailyWinRate[0].total_trades)).toBe(2);
    expect(parseInt(analytics.dailyWinRate[0].wins)).toBe(1);

    // Top Trades ranks legs individually: the spread's winning leg is a best
    // trade while its hedge leg shows up as a worst trade.
    expect(analytics.topTrades.best).toHaveLength(1);
    expect(parseFloat(analytics.topTrades.best[0].pnl)).toBeCloseTo(684.37, 2);
    expect(analytics.topTrades.worst).toHaveLength(1);
    expect(parseFloat(analytics.topTrades.worst[0].pnl)).toBeCloseTo(-477.62, 2);
    expect(parseFloat(analytics.bestTradeDetails.pnl)).toBeCloseTo(684.37, 2);
    expect(parseFloat(analytics.worstTradeDetails.pnl)).toBeCloseTo(-477.62, 2);
  });

  test('whole-trade mode collapses the spread into one winning position', async () => {
    await db.query(
      'UPDATE user_settings SET analytics_position_grouping = true WHERE user_id = $1',
      [user.id]
    );
    settingsCache.invalidate(user.id);

    const analytics = await TradeQueries.getAnalytics(user.id, {});

    expect(analytics.summary.totalTrades).toBe(1);
    expect(analytics.summary.winningTrades).toBe(1);
    expect(analytics.summary.losingTrades).toBe(0);
    expect(analytics.summary.winRate).toBeCloseTo(100, 1);
    // Total P&L is identical in both modes.
    expect(analytics.summary.totalPnL).toBeCloseTo(206.75, 2);

    // The grouped daily win rate (issue #339 follow-up) counts one position.
    expect(analytics.dailyWinRate).toHaveLength(1);
    expect(parseInt(analytics.dailyWinRate[0].total_trades)).toBe(1);
    expect(parseInt(analytics.dailyWinRate[0].wins)).toBe(1);

    // Symbol breakdown rolls both legs up under the underlying.
    const snowRow = analytics.performanceBySymbol.find(row => row.symbol === 'SNOW');
    expect(snowRow).toBeDefined();
    expect(parseInt(snowRow.trades)).toBe(1);
    expect(parseInt(snowRow.wins)).toBe(1);

    // Top Trades collapses the spread into one net-winning position keyed by
    // the underlying. No persisted group exists (fallback key), so leg_count
    // falls back to the actual leg count and no strategy label is attached.
    expect(analytics.topTrades.best).toHaveLength(1);
    expect(analytics.topTrades.best[0].symbol).toBe('SNOW');
    expect(parseFloat(analytics.topTrades.best[0].pnl)).toBeCloseTo(206.75, 2);
    expect(analytics.topTrades.best[0].group_detected_strategy).toBeNull();
    expect(parseInt(analytics.topTrades.best[0].group_leg_count)).toBe(2);
    expect(analytics.topTrades.worst).toHaveLength(0);
    expect(parseFloat(analytics.bestTradeDetails.pnl)).toBeCloseTo(206.75, 2);
    expect(analytics.worstTradeDetails).toBeNull();

    await db.query(
      'UPDATE user_settings SET analytics_position_grouping = false WHERE user_id = $1',
      [user.id]
    );
    settingsCache.invalidate(user.id);
  });

  test('whole-trade mode labels positions from their persisted strategy group', async () => {
    await db.query(
      'UPDATE user_settings SET analytics_position_grouping = true WHERE user_id = $1',
      [user.id]
    );
    settingsCache.invalidate(user.id);

    // A persisted bull put spread on a different underlying, as the option
    // strategy grouping service would store it after detection.
    const groupResult = await db.query(
      `INSERT INTO trade_position_groups (
         user_id, account_identifier, underlying_symbol, expiration_date,
         trade_date, detected_strategy, leg_count, is_completed
       ) VALUES ($1, 'ACC1', 'MRVL', '2026-02-20', '2026-01-08', 'bull_put_spread', 2, true)
       RETURNING id`,
      [user.id]
    );
    const groupId = groupResult.rows[0].id;

    await insertOptionLeg(user.id, {
      symbol: 'MRVL260220P00070000',
      underlying_symbol: 'MRVL',
      side: 'short',
      strike_price: 70,
      expiration_date: '2026-02-20',
      entry_time: '2026-01-08T15:00:00Z',
      exit_time: '2026-01-12T15:00:00Z',
      trade_date: '2026-01-08',
      pnl: 250,
      position_group_id: groupId
    });
    await insertOptionLeg(user.id, {
      symbol: 'MRVL260220P00065000',
      underlying_symbol: 'MRVL',
      side: 'long',
      strike_price: 65,
      expiration_date: '2026-02-20',
      entry_time: '2026-01-08T15:00:00Z',
      exit_time: '2026-01-12T15:00:00Z',
      trade_date: '2026-01-08',
      pnl: -100,
      position_group_id: groupId
    });

    const analytics = await TradeQueries.getAnalytics(user.id, {});

    const mrvlRow = analytics.topTrades.best.find(row => row.symbol === 'MRVL');
    expect(mrvlRow).toBeDefined();
    expect(parseFloat(mrvlRow.pnl)).toBeCloseTo(150, 2);
    expect(mrvlRow.group_detected_strategy).toBe('bull_put_spread');
    expect(parseInt(mrvlRow.group_leg_count)).toBe(2);
    // The MRVL hedge leg must not surface as a worst trade on its own.
    expect(analytics.topTrades.worst).toHaveLength(0);

    await db.query(
      'UPDATE user_settings SET analytics_position_grouping = false WHERE user_id = $1',
      [user.id]
    );
    settingsCache.invalidate(user.id);
  });

  test('overnight profit belongs to the exit month and open trades do not dilute daily win rate', async () => {
    const account_identifier = 'OVERNIGHT';
    await insertOptionLeg(user.id, {
      account_identifier, entry_time: '2026-01-31T14:00:00Z', trade_date: '2026-01-31',
      exit_time: '2026-02-02T15:00:00Z', expiration_date: '2026-02-20'
    });
    await insertOptionLeg(user.id, {
      account_identifier, entry_time: '2026-02-02T14:00:00Z', trade_date: '2026-02-02',
      exit_time: null, exit_price: null, pnl: null, expiration_date: '2026-02-20'
    });
    const accounts = [account_identifier];
    const jan = await TradeQueries.getAnalytics(user.id, { accounts, endDate: '2026-01-31' });
    const feb = await TradeQueries.getAnalytics(user.id, { accounts, startDate: '2026-02-01' });
    expect(jan.summary.totalPnL).toBe(0);
    expect(feb.summary.totalPnL).toBe(100);
    expect(feb.dailyWinRate).toHaveLength(1);
    expect(Number(feb.dailyWinRate[0].win_rate)).toBe(100);
    const report = await require('../../src/models/Trade').getMonthlyPerformance(user.id, 2026, accounts);
    expect(report.monthly[0].pnl.total).toBe(0);
    expect(report.monthly[1].pnl.total).toBe(100);
  });

  test('migration 939 repairs only reconciled stamped fills and queues recalculation', async () => {
    const sql = require('fs').readFileSync(require.resolve('../../migrations/939_reconcile_stamped_trade_exits.sql'), 'utf8');
    const fixture = require('../../../tests/fixtures/trading-calculation-contracts.json').pnl_engine_cases
      .find(item => item.id === 'fractional_fifo_flat');
    const { annotatedExecutions } = require('../../src/services/pnlEngine').computeTradePnl(fixture.input);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      for (const [symbol, pnl, qty, price] of [['FLAT', 4, 0.3, null], ['UNKNOWN', 42, 0.3, null], ['PARTIAL', 2, 0.1, 120]]) {
        const fills = annotatedExecutions.map(fill => fill.action === 'buy' ? fill :
          { ...fill, quantity: qty, realized_pnl: qty === 0.3 ? fill.realized_pnl : 2 });
        await client.query(`INSERT INTO trades
          (user_id, symbol, trade_date, entry_time, entry_price, exit_price, quantity, side, pnl, executions)
          VALUES ($1, $2, '2026-01-01', '2026-01-01T10:00:00Z', 106.666667, $3, 0.3, 'long', $4, $5)`,
          [user.id, symbol, price, pnl, JSON.stringify(fills)]);
      }
      await client.query(sql);
      const result = await client.query("SELECT symbol, exit_price FROM trades WHERE user_id=$1 AND symbol IN ('FLAT','UNKNOWN','PARTIAL')", [user.id]);
      const prices = Object.fromEntries(result.rows.map(row => [row.symbol, row.exit_price]));
      expect(Number(prices.FLAT)).toBeCloseTo(120);
      expect(prices.UNKNOWN).toBeNull();
      expect(prices.PARTIAL).toBeNull();
      const jobs = await client.query("SELECT type FROM job_queue WHERE user_id=$1 AND status='pending'", [user.id]);
      expect(jobs.rows.map(job => job.type)).toEqual(expect.arrayContaining(['mae_recalc', 'quality_backfill']));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
