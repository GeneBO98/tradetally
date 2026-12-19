// Dashboard vs Reports > Performance parity (real database).
//
// The Dashboard reads GET /trades/analytics (TradeQueries.getAnalytics); the
// Performance page reads GET /analytics/overview, /analytics/drawdown and
// /analytics/performance. Both must report the same totals, win rate, profit
// factor and max drawdown for the same filter, and both must put a trade on
// its final exit day in the user's timezone.
//
// Fixture (user timezone America/New_York, range 2026-03-02..2026-03-06):
//   T1  -200  closes 03-02 local (losing first day)
//   T2  +500  closes 03-03 local
//   T3  +300  opened 02-27, closes 03-06 22:00 local = 03-07 UTC (in range
//             only by local exit day)
//   T4 +1000  opened 03-06 in range, closes 03-09 (outside range by exit)
//   T5   -50  closes 03-01 22:00 local = 03-02 UTC (outside by local exit)
//   T6  open  partial exit realizing +100 on 03-04; trade pnl still NULL
//   T7   +40  closed, no exit_time recorded, trade_date 03-05
// Expected: total 740 (T1+T2+T3+T7 + partial 100), 4 closed trades, 3 wins,
// profit factor 840/200 = 4.2, max drawdown -200 (peak starts at 0).
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');
const analyticsController = require('../../src/controllers/analytics.controller');
const { parseTradeFilters, tradeFilterProfiles } = require('../../src/utils/tradeFilters');
const cache = require('../../src/utils/cache');

const TZ = 'America/New_York';

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const result = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role, timezone)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user', $3)
     RETURNING *`,
    [`int-parity-${suffix}@example.com`, `int_parity_${suffix}`, TZ]
  );
  const user = result.rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  return user;
}

async function insertTrade(userId, trade) {
  const row = {
    side: 'long',
    quantity: 100,
    entry_price: 10,
    exit_price: 11,
    commission: 0,
    fees: 0,
    executions: null,
    exit_time: null,
    account_identifier: null,
    ...trade
  };
  await db.query(
    `INSERT INTO trades (
       user_id, symbol, side, quantity, entry_price, exit_price, entry_time,
       exit_time, trade_date, pnl, commission, fees, executions, account_identifier
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      userId, row.symbol, row.side, row.quantity, row.entry_price, row.exit_price,
      row.entry_time, row.exit_time, row.trade_date, row.pnl, row.commission,
      row.fees, row.executions ? JSON.stringify(row.executions) : null,
      row.account_identifier
    ]
  );
}

// Calls an Express handler and resolves with the JSON body it sends.
function callHandler(handler, user, query) {
  return new Promise((resolve, reject) => {
    const req = { user: { id: user.id }, query, headers: {} };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) {
        if (this.statusCode >= 400) reject(new Error(`HTTP ${this.statusCode}: ${JSON.stringify(body)}`));
        else resolve(body);
        return this;
      }
    };
    Promise.resolve(handler.call(analyticsController, req, res, reject)).catch(reject);
  });
}

async function dashboard(user, query) {
  const filters = parseTradeFilters(query, tradeFilterProfiles.analytics);
  return TradeQueries.getAnalytics(user.id, filters);
}

function performanceMaxDrawdown(rows) {
  return rows.reduce((min, row) => Math.min(min, Number(row.drawdown) || 0), 0);
}

describe('Dashboard and Performance parity (real database)', () => {
  let user;
  const range = { startDate: '2026-03-02', endDate: '2026-03-06' };

  beforeAll(async () => {
    user = await createTestUser();

    await insertTrade(user.id, {
      symbol: 'AAA', pnl: -200, exit_price: 8,
      entry_time: '2026-03-02T14:35:00Z', exit_time: '2026-03-02T15:00:00Z', trade_date: '2026-03-02'
    });
    await insertTrade(user.id, {
      symbol: 'BBB', pnl: 500, exit_price: 15,
      entry_time: '2026-03-03T14:35:00Z', exit_time: '2026-03-03T16:00:00Z', trade_date: '2026-03-03'
    });
    await insertTrade(user.id, {
      symbol: 'CCC', pnl: 300, exit_price: 13,
      entry_time: '2026-02-27T15:00:00Z', exit_time: '2026-03-07T03:00:00Z', trade_date: '2026-02-27'
    });
    await insertTrade(user.id, {
      symbol: 'DDD', pnl: 1000, exit_price: 20,
      entry_time: '2026-03-06T14:00:00Z', exit_time: '2026-03-09T15:00:00Z', trade_date: '2026-03-06'
    });
    await insertTrade(user.id, {
      symbol: 'EEE', pnl: -50, exit_price: 9.5,
      entry_time: '2026-02-27T15:00:00Z', exit_time: '2026-03-02T03:00:00Z', trade_date: '2026-02-27'
    });
    await insertTrade(user.id, {
      symbol: 'FFF', pnl: null, exit_price: null,
      entry_time: '2026-03-04T14:30:00Z', trade_date: '2026-03-04',
      executions: [
        { action: 'buy', quantity: 100, price: 10, datetime: '2026-03-04T14:30:00Z' },
        { action: 'sell', quantity: 50, price: 12, datetime: '2026-03-04T19:00:00Z', realized_pnl: 100, exit_date: '2026-03-04' }
      ]
    });
    await insertTrade(user.id, {
      symbol: 'GGG', pnl: 40, exit_price: 10.4,
      entry_time: null, exit_time: null, trade_date: '2026-03-05'
    });

    // No-loss week for the profit factor check.
    await insertTrade(user.id, {
      symbol: 'HHH', pnl: 120, exit_price: 11.2,
      entry_time: '2026-04-01T14:00:00Z', exit_time: '2026-04-01T15:00:00Z', trade_date: '2026-04-01'
    });
    await insertTrade(user.id, {
      symbol: 'III', pnl: 80, exit_price: 10.8,
      entry_time: '2026-04-02T14:00:00Z', exit_time: '2026-04-02T15:00:00Z', trade_date: '2026-04-02'
    });

    // An account the user left out of reports: never counted anywhere below.
    await db.query(
      `INSERT INTO user_accounts (user_id, account_name, account_identifier, initial_balance_date, include_in_reports)
       VALUES ($1, 'Hidden', 'HIDDEN-1', '2026-01-01', false)`,
      [user.id]
    );
    await insertTrade(user.id, {
      symbol: 'JJJ', pnl: 999, exit_price: 20, account_identifier: 'HIDDEN-1',
      entry_time: '2026-03-03T14:00:00Z', exit_time: '2026-03-03T15:00:00Z', trade_date: '2026-03-03'
    });
  });

  beforeEach(() => {
    cache.flush();
  });

  afterAll(async () => {
    if (user) {
      await db.query('DELETE FROM trades WHERE user_id = $1', [user.id]);
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
    await db.pool.end();
  });

  test('the Dashboard counts by local exit day and includes the partial exit', async () => {
    const analytics = await dashboard(user, range);
    const { summary } = analytics;

    expect(summary.totalPnL).toBeCloseTo(740, 2);
    expect(summary.totalTrades).toBe(4);
    expect(summary.winningTrades).toBe(3);
    expect(summary.losingTrades).toBe(1);
    expect(summary.profitFactor).toBeCloseTo(4.2, 2);
    expect(summary.maxDrawdown).toBeCloseTo(-200, 2);
    expect(analytics.dailyPnL.map(d => d.trade_date)).toEqual([
      '2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'
    ]);
  });

  test('Performance headline numbers match the Dashboard', async () => {
    const analytics = await dashboard(user, range);
    const { overview } = await callHandler(analyticsController.getOverview, user, range);

    expect(Number(overview.total_pnl)).toBeCloseTo(analytics.summary.totalPnL, 2);
    expect(overview.total_trades).toBe(analytics.summary.totalTrades);
    expect(overview.winning_trades).toBe(analytics.summary.winningTrades);
    expect(overview.losing_trades).toBe(analytics.summary.losingTrades);
    expect(overview.breakeven_trades).toBe(analytics.summary.breakevenTrades);
    expect(Number(overview.win_rate)).toBeCloseTo(analytics.summary.winRate, 2);
    expect(Number(overview.profit_factor)).toBeCloseTo(analytics.summary.profitFactor, 2);
    expect(Number(overview.avg_win)).toBeCloseTo(analytics.summary.avgWin, 2);
    expect(Number(overview.avg_loss)).toBeCloseTo(analytics.summary.avgLoss, 2);
    expect(Number(overview.best_trade)).toBeCloseTo(analytics.summary.bestTrade, 2);
    expect(Number(overview.worst_trade)).toBeCloseTo(analytics.summary.worstTrade, 2);
  });

  test('the drawdown chart produces the Dashboard tile and uses the same days', async () => {
    const analytics = await dashboard(user, range);
    const { drawdown } = await callHandler(analyticsController.getDrawdownAnalysis, user, range);

    expect(performanceMaxDrawdown(drawdown)).toBeCloseTo(analytics.summary.maxDrawdown, 2);
    expect(drawdown.map(d => d.trade_date)).toEqual(analytics.dailyPnL.map(d => d.trade_date));
    expect(Number(drawdown.at(-1).cumulative_pnl)).toBeCloseTo(analytics.summary.totalPnL, 2);
  });

  test('Performance Over Time sums to the Dashboard total for every period', async () => {
    const analytics = await dashboard(user, range);
    for (const period of ['daily', 'weekly', 'monthly']) {
      const { performance } = await callHandler(analyticsController.getPerformance, user, { ...range, period });
      const total = performance.reduce((sum, row) => sum + Number(row.pnl), 0);
      expect(total).toBeCloseTo(analytics.summary.totalPnL, 2);
      expect(Number(performance.at(-1).cumulative_pnl)).toBeCloseTo(analytics.summary.totalPnL, 2);
    }
    const { performance: daily } = await callHandler(analyticsController.getPerformance, user, { ...range, period: 'daily' });
    expect(daily.map(d => String(d.period).slice(0, 10))).toEqual(analytics.dailyPnL.map(d => d.trade_date));
    const { performance: weekly } = await callHandler(analyticsController.getPerformance, user, { ...range, period: 'weekly' });
    expect(weekly.map(d => String(d.period).slice(0, 10))).toEqual(['2026-03-02']);
  });

  test('the Calendar puts the same P&L on the same days', async () => {
    const analytics = await dashboard(user, range);
    const { calendar } = await callHandler(analyticsController.getCalendarData, user, { year: '2026' });
    const inRange = calendar
      .filter(d => d.trade_date >= range.startDate && d.trade_date <= range.endDate)
      .map(d => [d.trade_date, Math.round(Number(d.daily_pnl) * 100) / 100]);
    const dashboardDays = analytics.dailyPnL
      .map(d => [d.trade_date, Math.round(Number(d.daily_pnl) * 100) / 100]);
    expect(inRange).toEqual(dashboardDays);
  });

  test('a no-loss range reports the same profit factor on both pages', async () => {
    const noLoss = { startDate: '2026-04-01', endDate: '2026-04-03' };
    const analytics = await dashboard(user, noLoss);
    const { overview } = await callHandler(analyticsController.getOverview, user, noLoss);
    const { drawdown } = await callHandler(analyticsController.getDrawdownAnalysis, user, noLoss);

    expect(analytics.summary.profitFactor).toBeCloseTo(999.99, 2);
    expect(Number(overview.profit_factor)).toBeCloseTo(999.99, 2);
    expect(Number(overview.total_pnl)).toBeCloseTo(200, 2);
    expect(Number(overview.win_rate)).toBeCloseTo(100, 2);
    expect(performanceMaxDrawdown(drawdown)).toBeCloseTo(analytics.summary.maxDrawdown, 2);
    expect(analytics.summary.maxDrawdown).toBe(0);
  });

  describe('reports group by the same local exit day', () => {
    test('weekly digest: local exit week, hidden accounts excluded', async () => {
      const insights = require('../../src/services/weeklyDigest/insights');
      const rows = await insights.fetchWeeklyAggregates('2026-03-02', '2026-03-08', { bypassMarketingConsent: true });
      const row = rows.find(r => String(r.userId) === String(user.id));
      // T1, T2, T3 (local 03-06), T7; not T4 (exits 03-09), T5 (local 03-01) or JJJ.
      expect(row.tradeCount).toBe(4);
      expect(row.totalPnL).toBeCloseTo(640, 2);
    });

    test('Edge Report dimensions match the week summary population', async () => {
      const EdgeReportService = require('../../src/services/edgeReportService');
      const dims = await EdgeReportService.getDimensionStats(user.id, '2026-03-02', '2026-03-08');
      const symbols = dims.symbols.map(d => d.name).sort();
      expect(symbols).toEqual(['AAA', 'BBB', 'CCC', 'GGG']);
      const active = await EdgeReportService.findMostRecentActiveWeek(user.id);
      expect(active).toEqual({ periodStart: '2026-03-30', periodEnd: '2026-04-05' });
    });

    test('session wrap-up lists trades that closed that local day', async () => {
      const diary = require('../../src/controllers/diary.controller');
      const body = await new Promise((resolve, reject) => {
        const res = {
          status() { return this; },
          json(payload) { resolve(payload); return this; }
        };
        diary.getSessionSummary({ user: { id: user.id }, query: { date: '2026-03-06' } }, res).catch(reject);
      });
      expect(body.tradeCount).toBe(1);
      expect(body.netPnl ?? body.totalPnl ?? body.net_pnl).toBeCloseTo(300, 2);
    });

    test('Monte Carlo days come from the local exit day', async () => {
      const WhatIfSimulatorService = require('../../src/services/whatIfSimulatorService');
      const MonteCarloService = require('../../src/services/monteCarloService');
      const trades = await WhatIfSimulatorService.fetchRealClosedTrades(user.id, range);
      const days = MonteCarloService.groupDailyPnl(trades);
      expect(days.map(d => d.trade_date)).toEqual(['2026-03-02', '2026-03-03', '2026-03-05', '2026-03-06']);
      expect(days.reduce((sum, d) => sum + d.daily_pnl, 0)).toBeCloseTo(640, 2);
    });

    test('prop firm status uses the realized local-day series', async () => {
      const PropFirmService = require('../../src/services/propFirmService');
      const status = await PropFirmService.getStatusForProfile(user.id, {
        account_identifier: 'HIDDEN-1',
        account_size: 50000,
        start_date: '2026-03-01',
        max_daily_loss: null,
        max_drawdown: null,
        profit_target: null,
        min_trading_days: null,
        drawdown_mode: 'static'
      });
      expect(status.total_pnl).toBeCloseTo(999, 2);
      expect(status.trading_days).toBe(1);
    });

    test('Year Wrapped runs on local exit days', async () => {
      const YearWrappedService = require('../../src/services/yearWrappedService');
      const wrapped = await YearWrappedService.generateYearWrapped(user.id, 2026);
      // Every closed trade exits in 2026; Year Wrapped has no report exclusion.
      expect(wrapped.totalTrades).toBe(9);
      expect(wrapped.availableYears).toEqual([2026]);
      const march = wrapped.monthlyBreakdown.find(m => m.month === 3);
      expect(march.trades).toBe(7);
    });
  });
});
