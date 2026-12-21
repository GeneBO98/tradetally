// Statistics that must describe finished trades only, and R values that must
// agree with the dollars they are derived from (real database).
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
const cache = require('../../src/utils/cache');
const contracts = require('../../../tests/fixtures/trading-calculation-contracts.json');
const TradeQueries = require('../../src/services/tradeQueries');
const Trade = require('../../src/models/Trade');
const settingsCache = require('../../src/services/settingsCache');
const healthController = require('../../src/controllers/health.controller');
const AITraderContext = require('../../src/services/aiTraderContext');
const BehavioralAnalyticsService = require('../../src/services/behavioralAnalyticsService');
const tradeManagementController = require('../../src/controllers/tradeManagement.controller');
const AchievementService = require('../../src/services/achievementService');
const YearWrappedService = require('../../src/services/yearWrappedService');
const tradeV1Controller = require('../../src/controllers/v1/trade.controller');
const mcpTools = require('../../src/services/mcp/mcpTools');
const { getSessionSummary } = require('../../src/controllers/diary.controller');
const { fetchWeeklyAggregates } = require('../../src/services/weeklyDigest/insights');
const Playbook = require('../../src/models/Playbook');
const TierService = require('../../src/services/tierService');
const analyticsController = require('../../src/controllers/analytics.controller');

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const { rows: [user] } = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user') RETURNING *`,
    [`int-stats-${suffix}@example.com`, `int_stats_${suffix}`]
  );
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  return user;
}

async function insertTrade(user_id, trade) {
  const row = {
    id: randomUUID(), user_id, symbol: 'AAA', side: 'long', quantity: 10, entry_price: 100, exit_price: 110,
    entry_time: '2026-03-02T15:00:00Z', exit_time: '2026-03-02T16:00:00Z', trade_date: '2026-03-02',
    pnl: 100, commission: 0, fees: 0, ...trade
  };
  if (row.executions) row.executions = JSON.stringify(row.executions);
  const columns = Object.keys(row);
  await db.query(
    `INSERT INTO trades (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row)
  );
  return row.id;
}

async function setSettings(user, settings) {
  for (const [key, value] of Object.entries(settings)) {
    await db.query(`UPDATE user_settings SET ${key} = $2 WHERE user_id = $1`, [user.id, value]);
  }
  settingsCache.invalidate(user.id);
  cache.flush();
}

function call(handler, user, query = {}) {
  return new Promise((resolve, reject) => {
    const req = { user: { id: user.id }, query, headers: {} };
    const res = { status() { return this; }, json: resolve };
    Promise.resolve(handler.call(analyticsController, req, res, reject)).catch(reject);
  });
}

const users = [];
async function newUser() {
  const user = await createTestUser();
  users.push(user);
  return user;
}

beforeEach(() => cache.flush());

afterAll(async () => {
  for (const user of users) {
    await db.query('DELETE FROM trades WHERE user_id = $1', [user.id]);
    await db.query('DELETE FROM users WHERE id = $1', [user.id]);
  }
  await db.pool.end();
});

describe('open trades stay out of win rates and averages', () => {
  let user;

  beforeAll(async () => {
    user = await newUser();
    const shared = { tags: ['breakout'], strategy: 'momentum', stop_loss: 95 };
    await insertTrade(user.id, { ...shared, r_value: 2 });
    await insertTrade(user.id, {
      ...shared, exit_price: null, exit_time: null, pnl: null, entry_time: '2026-03-02T15:30:00Z'
    });
  });

  for (const grouped of [false, true]) {
    test(`symbol, tag, strategy, hour and sector tables (${grouped ? 'positions' : 'legs'})`, async () => {
      await setSettings(user, { analytics_position_grouping: grouped });
      const { symbols } = await call(analyticsController.getSymbolStats, user);
      const { tags } = await call(analyticsController.getTagStats, user);
      const { strategies } = await call(analyticsController.getStrategyStats, user);
      const { hours } = await call(analyticsController.getHourOfDayStats, user);
      for (const rows of [symbols, tags, strategies, hours]) {
        expect(rows).toHaveLength(1);
        expect(Number(rows[0].total_trades)).toBe(1);
        expect(Number(rows[0].winning_trades)).toBe(1);
        expect(Number(rows[0].total_pnl)).toBe(100);
      }
      for (const rows of [tags, strategies, hours]) expect(Number(rows[0].trades_with_r)).toBe(1);

      const { sectors } = await call(analyticsController.getSectorPerformance, user);
      for (const sector of sectors) expect(Number(sector.win_rate)).toBe(100);
    });
  }
});

describe('Kelly and random-chance statistics', () => {
  const overview = async user => (await call(analyticsController.getOverview, user)).overview;

  test('no winning trades gives a zero Kelly, not -Infinity', async () => {
    const user = await newUser();
    await insertTrade(user.id, { pnl: -100, exit_price: 90 });
    await insertTrade(user.id, { pnl: -50, exit_price: 95 });
    expect((await overview(user)).kelly_percentage).toBe('0.00');
  });

  test('breakeven trades change neither the Kelly size nor the coin-flip test', async () => {
    const user = await newUser();
    for (let i = 0; i < 2; i++) await insertTrade(user.id, { pnl: 100 });
    await insertTrade(user.id, { pnl: -100, exit_price: 90 });
    const before = await overview(user);
    expect(before.kelly_percentage).toBe('33.33');
    expect(before.probability_random).toBe('> 20%');

    for (let i = 0; i < 20; i++) await insertTrade(user.id, { pnl: 0, exit_price: 100 });
    cache.flush();
    const after = await overview(user);
    expect(after.breakeven_trades).toBe(20);
    expect(after.kelly_percentage).toBe('33.33');
    expect(after.probability_random).toBe('> 20%');
  });
});

test('median display does not leak into expectancy, payoff or Kelly', async () => {
  const user = await newUser();
  const contract = contracts.mean_expectancy;
  for (const pnl of contract.pnl) await insertTrade(user.id, { pnl, exit_price: pnl > 0 ? 110 : 95 });
  const mean = await TradeQueries.getAnalytics(user.id, {});
  const meanOverview = (await call(analyticsController.getOverview, user)).overview;
  await setSettings(user, { statistics_calculation: 'median' });
  const median = await TradeQueries.getAnalytics(user.id, {});
  const medianOverview = (await call(analyticsController.getOverview, user)).overview;

  expect(Number(median.summary.avgPnL)).toBe(contract.median_avg_pnl);
  expect(Number(median.summary.expectancy)).toBe(contract.expectancy);
  expect(Number(median.summary.payoff_ratio)).toBeCloseTo(contract.payoff_ratio, 4);
  expect(mean.summary.expectancy).toEqual(median.summary.expectancy);
  for (const key of ['kelly_percentage', 'sqn']) {
    expect(medianOverview[key]).toBe(meanOverview[key]);
  }
});

test('Calendar R follows each exit, like the P&L and the Dashboard', async () => {
  const user = await newUser();
  await insertTrade(user.id, {
    stop_loss: 90, pnl: 0, r_value: 0, quantity: 20, exit_time: '2026-03-03T16:00:00Z', exit_price: 100,
    executions: [
      { action: 'buy', quantity: 20, price: 100, datetime: '2026-03-02T15:00:00Z' },
      { action: 'sell', quantity: 10, price: 110, datetime: '2026-03-02T16:00:00Z', realized_pnl: 100, gross_realized_pnl: 100, exit_date: '2026-03-02' },
      { action: 'sell', quantity: 10, price: 90, datetime: '2026-03-03T16:00:00Z', realized_pnl: -100, gross_realized_pnl: -100, exit_date: '2026-03-03' }
    ]
  });
  const { calendar } = await call(analyticsController.getCalendarData, user, { year: '2026' });
  const { dailyPnL } = await TradeQueries.getAnalytics(user.id, {});
  const r = calendar.map(d => [d.trade_date, Number(d.daily_r_value)]);
  expect(r).toEqual([['2026-03-02', 0.5], ['2026-03-03', -0.5]]);
  expect(r).toEqual(dailyPnL.map(d => [d.trade_date, d.r_value]));
  // The planned risk of a trade is still counted once.
  expect(calendar.reduce((sum, d) => sum + Number(d.risk_trade_count), 0)).toBe(1);
  expect(calendar.reduce((sum, d) => sum + Number(d.daily_risk_amount), 0)).toBe(200);
});

test('Calendar R matches the Dashboard when the stored R is stale', async () => {
  const user = await newUser();
  // $100 at risk, +$98 after $2 of costs.
  await insertTrade(user.id, { stop_loss: 90, pnl: 98, commission: 2, r_value: 1.5 });
  const { calendar } = await call(analyticsController.getCalendarData, user, { year: '2026' });
  const { dailyPnL, summary } = await TradeQueries.getAnalytics(user.id, {});
  expect(Number(calendar[0].daily_r_value)).toBeCloseTo(0.98, 4);
  expect(dailyPnL[0].r_value).toBeCloseTo(0.98, 4);
  expect(summary.totalRValue).toBeCloseTo(0.98, 4);
});

describe('position R carries the sign of the position P&L', () => {
  // Short leg risks $1,000 and loses $300 (-0.3R). The hedge risks $20 and
  // makes $40 (+2R). Together: -$260 on $1,020 of risk.
  const { legs, net_pnl, risk_amount } = contracts.position_risk_r;
  const expected = net_pnl / risk_amount;
  let user;

  beforeAll(async () => {
    user = await newUser();
    const leg = {
      instrument_type: 'option', underlying_symbol: 'SPREAD', contract_size: 100, quantity: 1,
      option_type: 'put', strike_price: 50, expiration_date: '2026-04-17',
      tags: ['spread'], strategy: 'credit'
    };
    for (const trade of legs) await insertTrade(user.id, { ...leg, ...trade });
    await setSettings(user, { analytics_position_grouping: true });
  });

  test('Dashboard total and daily series', async () => {
    const { summary, dailyPnL } = await TradeQueries.getAnalytics(user.id, {});
    expect(summary.totalTrades).toBe(1);
    expect(summary.totalRValue).toBeCloseTo(expected, 4);
    expect(summary.avgRValue).toBeCloseTo(expected, 4);
    expect(dailyPnL[0].r_value).toBeCloseTo(expected, 4);
    expect(dailyPnL[0].r_trade_count).toBe(1);
  });

  test('tag, strategy and hour tables, and monthly performance', async () => {
    const { tags } = await call(analyticsController.getTagStats, user);
    const { strategies } = await call(analyticsController.getStrategyStats, user);
    const { hours } = await call(analyticsController.getHourOfDayStats, user);
    for (const rows of [tags, strategies, hours]) {
      expect(Number(rows[0].total_r_value)).toBeCloseTo(expected, 4);
    }
    const monthly = await Trade.getMonthlyPerformance(user.id, 2026);
    const march = (monthly.monthly || monthly).find(m => Number(m.month) === 3);
    expect(Number(march.metrics.totalRValue)).toBeCloseTo(expected, 2);
    expect(Number(march.metrics.avgRValue)).toBeCloseTo(expected, 2);
  });

  test('a dollar default is one risk unit when no leg has a usable stop', async () => {
    const dollar = await newUser();
    const leg = { instrument_type: 'option', underlying_symbol: 'SPREAD', contract_size: 100, quantity: 1,
      option_type: 'put', strike_price: 50, expiration_date: '2026-04-17' };
    await insertTrade(dollar.id, { ...leg, symbol: 'SPREADP1', side: 'short', entry_price: 10, exit_price: 13, pnl: -300 });
    await insertTrade(dollar.id, { ...leg, symbol: 'SPREADP2', entry_price: 1, exit_price: 1.4, pnl: 40 });
    await setSettings(dollar, {
      analytics_position_grouping: true, default_stop_loss_type: 'dollar', default_stop_loss_dollars: 200
    });
    const { summary, dailyPnL } = await TradeQueries.getAnalytics(dollar.id, {});
    expect(summary.totalRValue).toBeCloseTo(-1.3, 4);
    expect(summary.avgRValue).toBeCloseTo(-1.3, 4);
    expect(dailyPnL[0].r_value).toBeCloseTo(-1.3, 4);
  });
});

test('a revenge trade that follows two losses is counted once in the total', async () => {
  const user = await newUser();
  const entry_time = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const first = await insertTrade(user.id, { pnl: -600, entry_time });
  const second = await insertTrade(user.id, { pnl: -700, entry_time });
  const revenge = await insertTrade(user.id, { pnl: -100, entry_time });
  for (const [trigger, ids, loss] of [[first, [second, revenge], 800], [second, [revenge], 100]]) {
    await db.query(
      `INSERT INTO revenge_trading_events (user_id, trigger_trade_id, trigger_loss_amount, trigger_timestamp,
         revenge_trades, total_revenge_trades, time_window_minutes, total_additional_loss)
       VALUES ($1, $2, 600, $3, $4, $5, 30, $6)`,
      [user.id, trigger, entry_time, ids, ids.length, loss]
    );
  }
  const access = jest.spyOn(TierService, 'hasFeatureAccess').mockResolvedValue(true);
  const { statistics } = await BehavioralAnalyticsService.getRevengeTradeAnalysis(user.id, {});
  access.mockRestore();
  expect(Number(statistics.total_additional_loss)).toBe(800);

  // The trader context reports the same trades as net P&L, negative for a loss.
  const behavior = await AITraderContext.loadBehavior(user.id);
  expect(behavior.revenge.total_additional_loss_usd).toBe(-800);
});

test('health correlations rate finished trades only', async () => {
  const user = await newUser();
  const today = new Date().toISOString().slice(0, 10);
  const day = { trade_date: today, entry_time: `${today}T00:00:01Z` };
  await insertTrade(user.id, { ...day, exit_time: `${today}T00:00:02Z` });
  await insertTrade(user.id, { ...day, exit_time: null, exit_price: null, pnl: null });
  await db.query(`INSERT INTO health_data (user_id, date, data_type, value) VALUES ($1, $2, 'sleep', 8)`, [user.id, today]);
  const body = await new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    healthController.analyzeCorrelations({ user: { id: user.id }, body: {}, headers: {}, query: {} }, res).catch(reject);
  });
  expect(body.data.correlations).toHaveLength(1);
  expect(body.data.correlations[0]).toMatchObject({ total_trades: 1, win_rate: 100 });
});

test('choosing the stop as the first target saves Management R net of costs', async () => {
  const user = await newUser();
  // Stopped out exactly at the stop: -1R gross plus 0.2R of costs, as planned.
  const id = await insertTrade(user.id, {
    stop_loss: 90, take_profit: 120, exit_price: 90, pnl: -120, commission: 15, fees: 5
  });
  const body = await new Promise((resolve, reject) => {
    const req = { user: { id: user.id }, params: { tradeId: id }, body: { manual_target_hit_first: 'stop_loss' }, headers: {}, query: {} };
    const res = { status: () => res, json: resolve };
    tradeManagementController.setManualTargetHitFirst(req, res).catch(reject);
  });
  expect(body.error).toBeUndefined();
  const { rows: [saved] } = await db.query('SELECT management_r FROM trades WHERE id = $1', [id]);
  expect(Number(saved.management_r)).toBe(0);
});

test('the stored trading streak runs over weekends', async () => {
  const user = await newUser();
  // Every weekday of the two weeks before today, plus today when it is one.
  let expected = 0;
  for (let back = 0; back < 14; back++) {
    const day = new Date(Date.now() - back * 24 * 60 * 60 * 1000);
    if ([0, 6].includes(day.getUTCDay())) continue;
    const date = day.toISOString().slice(0, 10);
    await insertTrade(user.id, { trade_date: date, entry_time: `${date}T00:00:01Z`, exit_time: `${date}T00:00:02Z` });
    expected++;
  }
  expect(await AchievementService.updateTradingStreak(user.id)).toEqual({
    current_streak_days: expected, longest_streak_days: expected
  });
});

test('Year Wrapped streaks use the same year as its totals', async () => {
  const user = await newUser();
  // Opened in 2025 and closed in 2026: a 2026 trade everywhere else in the recap.
  await insertTrade(user.id, {
    trade_date: '2025-12-30', entry_time: '2025-12-30T15:00:00Z', exit_time: '2026-01-05T15:00:00Z'
  });
  const wrapped = await YearWrappedService.getStreaks(user.id, 2026, null, 'UTC');
  expect(wrapped).toMatchObject({ tradingDaysTotal: 1, longestTradingStreak: 1, longestWinStreak: 1 });
  expect((await YearWrappedService.getStreaks(user.id, 2025, null, 'UTC')).tradingDaysTotal).toBe(0);
});

test('the v1 quick summary puts P&L on the exit day, partial exits included', async () => {
  const user = await newUser();
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const opened = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
  // Opened 40 days ago and closed today.
  await insertTrade(user.id, { entry_time: opened, trade_date: opened.slice(0, 10), exit_time: `${today}T00:00:01Z`, pnl: 100 });
  // Still open, half sold today.
  await insertTrade(user.id, {
    entry_time: opened, trade_date: opened.slice(0, 10), exit_time: null, exit_price: null, quantity: 20, pnl: 50,
    executions: [
      { action: 'buy', quantity: 20, price: 100, datetime: opened },
      { action: 'sell', quantity: 10, price: 105, datetime: `${today}T00:00:01Z`, realized_pnl: 50, gross_realized_pnl: 50, exit_date: today }
    ]
  });
  const dashboard = await TradeQueries.getAnalytics(user.id, { startDate: today, endDate: today });
  const body = await new Promise((resolve, reject) => {
    const req = { user: { id: user.id, timezone: 'UTC' }, query: {}, headers: {} };
    const res = { status: () => res, json: resolve };
    tradeV1Controller.getQuickSummary(req, res, reject).catch(reject);
  });
  expect(dashboard.dailyPnL.map(d => d.daily_pnl)).toEqual([150]);
  expect(body.summary).toMatchObject({ todayPnL: 150, weekPnL: 150, monthPnL: 150, totalTrades: 2, openTrades: 1 });
});

test('MCP bottom symbols come from the same trades as the headline', async () => {
  const user = await newUser();
  await db.query("UPDATE users SET timezone = 'America/New_York' WHERE id = $1", [user.id]);
  // Entered in March and closed in April: an April trade in the totals.
  await insertTrade(user.id, {
    symbol: 'LATE', trade_date: '2026-03-31', entry_time: '2026-03-31T15:00:00Z', exit_time: '2026-04-01T15:00:00Z', pnl: -70, exit_price: 93
  });
  const ctx = await mcpTools.buildToolContext({ ...user, timezone: 'America/New_York' });
  const summary = async args => (await mcpTools.getTool('get_performance_summary').handler(args, ctx)).structured;
  const march = await summary({ start_date: '2026-03-01', end_date: '2026-03-31' });
  expect(march.closed_trades).toBe(0);
  expect(march.bottom_symbols).toEqual([]);
  const april = await summary({ start_date: '2026-04-01', end_date: '2026-04-30' });
  expect(april.closed_trades).toBe(1);
  expect(april.bottom_symbols).toMatchObject([{ symbol: 'LATE', pnl: -70 }]);
});

describe('the breakeven setting applies to the wrap-up and the weekly digest', () => {
  const day = '2026-03-04';
  const future = { instrument_type: 'future', underlying_asset: 'ES', tick_size: 0.25, point_value: 50, quantity: 1, contract_month: 'MAR', contract_year: 2026 };

  test.each([
    ['no tolerance', {}, { wins: 2, losses: 2, breakeven: 0 }],
    ['dollars', { breakeven_tolerance_mode: 'dollars', breakeven_tolerance_dollars: 30 }, { wins: 1, losses: 1, breakeven: 2 }],
    ['ticks per underlying', { breakeven_tolerance_ticks_by_underlying: JSON.stringify({ ES: 2 }) }, { wins: 1, losses: 1, breakeven: 2 }]
  ])('%s', async (_, settings, expected) => {
    const user = await newUser();
    await setSettings(user, settings);
    // One tick is $12.50. Costs of $5 put the +$25 gross trade at +$20 net.
    for (const [pnl, commission] of [[500, 0], [20, 5], [-25, 5], [-400, 0]]) {
      await insertTrade(user.id, {
        ...future, symbol: 'ESH6', pnl, commission, trade_date: day, entry_time: `${day}T15:00:00Z`, exit_time: `${day}T16:00:00Z`
      });
    }
    const summary = await new Promise((resolve, reject) => {
      const res = { status: () => res, json: resolve };
      getSessionSummary({ user: { id: user.id }, query: { date: day }, headers: {} }, res).catch(reject);
    });
    expect(summary).toMatchObject({ tradeCount: 4, ...expected });

    const rows = await fetchWeeklyAggregates('2026-03-02', '2026-03-08', { bypassMarketingConsent: true });
    const digest = rows.find(row => row.userId === user.id);
    expect(digest).toMatchObject({ tradeCount: 4, winCount: expected.wins, lossCount: expected.losses });
    const dashboard = (await TradeQueries.getAnalytics(user.id, {})).summary;
    expect(dashboard).toMatchObject({ winningTrades: expected.wins, losingTrades: expected.losses, breakevenTrades: expected.breakeven });
  });
});

test('a playbook with only winners has no finite profit factor', async () => {
  const user = await newUser();
  const results = { winners: [50, 20], mixed: [50, -25], losers: [-25], empty: [] };
  for (const [name, pnls] of Object.entries(results)) {
    const { rows: [playbook] } = await db.query('INSERT INTO playbooks (user_id, name) VALUES ($1, $2) RETURNING id', [user.id, name]);
    for (const pnl of pnls) {
      const tradeId = await insertTrade(user.id, { pnl });
      await db.query(
        `INSERT INTO trade_playbook_reviews (user_id, trade_id, playbook_id, adherence_score, checklist_score, review_type, followed_plan)
         VALUES ($1, $2, $3, 100, 100, 'adherence', true)`,
        [user.id, tradeId, playbook.id]
      );
    }
  }
  const { playbooks } = await Playbook.getAnalytics(user.id);
  expect(Object.fromEntries(playbooks.map(row => [row.name, Number(row.profit_factor)])))
    .toEqual({ winners: 999.99, mixed: 2, losers: 0, empty: 0 });
});
