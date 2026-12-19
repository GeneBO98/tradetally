// Characterization tests for TradeQueries.getAnalytics
//
// These tests pin the WHERE-clause + parameter-array behavior of the unified
// trade-query module. They began as characterization tests of Trade.getAnalytics
// before the Phase-B extraction.
//
// getAnalytics fans out into 7 parallel db.query calls via Promise.all, all
// sharing the same `values` array. We assert on the first call's params (the
// executionCountQuery) since they are identical across the fan-out.
//
// Post-Phase-B (TradeQueries extraction): drift between getTrades and
// getAnalytics has been deliberately resolved. Tests below were updated to
// reflect the unified behavior:
//   - broker filter applies ONCE (was twice in old getAnalytics)
//   - symbol prefix includes CUSIP fallback (was missing)
//   - sector filter uses EXISTS subquery (unified across both callers)
//   - single-value `strategy` uses time-range mapping via Trade.getStrategyFilter
//   - filter param order follows the unified builder, which matches the old
//     findByUser ordering (symbol → dates → importId → ...)
// Sample-data exclusion remains intentionally off for analytics.

jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));
jest.mock('../../src/services/manualFxService', () => ({ getRateMap: jest.fn().mockResolvedValue({}) }));

jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn().mockResolvedValue('America/New_York'),
  getUserLocalDate: jest.fn()
}));

jest.mock('../../src/services/achievementService', () => ({}));

// Advanced filters are Pro-only (TradeQueries._buildWhereClause drops them for
// free users). These tests pin SQL for the full filter set, so run as Pro.
jest.mock('../../src/services/tierService', () => ({
  isProUser: jest.fn().mockResolvedValue(true)
}));

jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn().mockResolvedValue({ statistics_calculation: 'average' })
}));

const db = require('../../src/config/database');
const TradeQueries = require('../../src/services/tradeQueries');

// Default mock for all 8 fan-out queries: minimal shapes that satisfy
// downstream processing without affecting WHERE-clause assertions.
function defaultDbResponse() {
  return {
    rowCount: 0,
    rows: [
      {
        execution_count: 0,
        total_trades: 0,
        winning_trades: 0,
        losing_trades: 0,
        breakeven_trades: 0,
        total_pnl: 0,
        total_costs: 0,
        avg_pnl: 0,
        avg_win: 0,
        avg_loss: 0,
        best_trade: 0,
        worst_trade: 0,
        win_rate: 0,
        profit_factor: 0,
        sharpe_ratio: 0,
        max_drawdown: 0,
        max_daily_gain: 0,
        max_daily_loss: 0,
        symbols_traded: 0,
        trading_days: 0,
        avg_return_pct: 0,
        avg_r_value: 0,
        total_r_value: 0
      }
    ]
  };
}

function captureValues() {
  expect(db.query).toHaveBeenCalled();
  // All 8 fan-out queries share the same values array. Use the first call.
  return db.query.mock.calls[0][1];
}

function captureSql() {
  // Use the executionCountQuery (first call) — it's the simplest and contains
  // the WHERE clause only. Other queries embed the same WHERE clause.
  return db.query.mock.calls[0][0];
}

describe('TradeQueries.getAnalytics characterization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue(defaultDbResponse());
  });

  test('materializes per-trade currency conversions once before aggregating summary metrics', async () => {
    await TradeQueries.getAnalytics('user-1', {});
    expect(db.query.mock.calls[1][0]).toContain('completed_trades AS MATERIALIZED (');
  });

  test('summary costs include both commission and fees with null-safe arithmetic', async () => {
    await TradeQueries.getAnalytics('user-1', {});

    const analyticsSql = db.query.mock.calls[1][0];
    const cost = column =>
      `COALESCE(CASE WHEN t.original_currency = 'USD' THEN t.${column} ELSE trade_amount_usd(t.${column}, t.original_currency, t.exchange_rate, t.original_entry_price_currency) END, 0)`;
    expect(analyticsSql).toContain(`(${cost('commission')} + ${cost('fees')}) as trade_costs`);
  });

  test('summary sums realized R independently of completed trades', async () => {
    db.query.mockResolvedValue(defaultDbResponse());
    db.query.mockResolvedValueOnce({ rows: [{ execution_count: 0 }] });
    db.query.mockResolvedValueOnce({
      rows: [{
        ...defaultDbResponse().rows[0],
        total_r_value: 0
      }]
    });

    db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [{ exit_time: '2026-02-01T15:00:00Z', pnl: 342, risk_amount: 100 }]
    });
    const analytics = await TradeQueries.getAnalytics('user-1', {});
    expect(analytics.summary.totalRValue).toBe(3.42);
  });

  test('returns dashboard daily metrics from realized exit dates', async () => {
    db.query.mockResolvedValue(defaultDbResponse());
    db.query.mockResolvedValueOnce({ rows: [{ execution_count: 4 }] });
    db.query.mockResolvedValueOnce(defaultDbResponse());
    db.query.mockResolvedValueOnce({ rows: [] });
    db.query.mockResolvedValueOnce({
      rows: [
        {
          trade_id: 'multi-day-position',
          position_key: 'account|AAPL|position',
          side: 'long',
          pnl: 500,
          derived_r_value: 2,
          instrument_type: 'stock',
          executions: [
            {
              action: 'buy',
              quantity: 100,
              price: 100,
              datetime: '2026-07-16T14:30:00Z',
              realized_pnl: null
            },
            {
              action: 'sell',
              quantity: 40,
              price: 105,
              datetime: '2026-07-20T15:00:00Z',
              exit_date: '2026-07-20',
              realized_pnl: 200
            },
            {
              action: 'sell',
              quantity: 60,
              price: 105,
              datetime: '2026-07-23T15:00:00Z',
              exit_date: '2026-07-23',
              realized_pnl: 300
            }
          ]
        },
        {
          trade_id: 'losing-position',
          position_key: 'account|MSFT|position',
          side: 'long',
          pnl: -100,
          derived_r_value: -0.5,
          instrument_type: 'stock',
          exit_time: '2026-07-23T18:00:00Z',
          executions: []
        }
      ]
    });

    const analytics = await TradeQueries.getAnalytics('user-1', {
      startDate: '2026-07-20',
      endDate: '2026-07-23'
    });

    expect(analytics.dailyPnL).toEqual([
      expect.objectContaining({
        trade_date: '2026-07-20',
        daily_pnl: 200,
        trade_count: 1
      }),
      expect.objectContaining({
        trade_date: '2026-07-23',
        daily_pnl: 200,
        trade_count: 2
      })
    ]);
    expect(analytics.summary).toEqual(expect.objectContaining({
      totalExecutions: 4,
      maxDailyGain: 200,
      maxDailyLoss: 200,
      tradingDays: 2
    }));
  });

  test('summary and daily R derive from net P&L over risk instead of stored r_value', async () => {
    await TradeQueries.getAnalytics('user-1', {});

    const analyticsSql = db.query.mock.calls[1][0];
    const dailySql = db.query.mock.calls[3][0];
    expect(analyticsSql).toContain('THEN t.pnl /');
    expect(analyticsSql).toContain("LOWER(COALESCE(t.instrument_type, 'stock')) = 'option'");
    expect(analyticsSql).toContain("WHEN 'MNQ' THEN 2");
    expect(analyticsSql).not.toContain('t.r_value as r_value');
    expect(dailySql).toContain('THEN t.pnl /');
    expect(dailySql).not.toContain('SUM(r_value)');
  });

  test('dollar defaults fall back only when the stored stop cannot define risk', async () => {
    const User = require('../../src/models/User');
    User.getSettings.mockResolvedValueOnce({
      statistics_calculation: 'average',
      default_stop_loss_type: 'dollar',
      default_stop_loss_dollars: 500
    });

    await TradeQueries.getAnalytics('user-1', {});

    const analyticsSql = db.query.mock.calls[1][0];
    const dailySql = db.query.mock.calls[3][0];
    // A valid stop uses the normal instrument-aware risk calculation; the
    // configured dollar amount remains in the SQL as the fallback branch.
    expect(analyticsSql).toContain('COALESCE(');
    expect(analyticsSql).toContain("WHEN 'MNQ' THEN 2");
    expect(analyticsSql).toContain('THEN t.pnl / 500');
    expect(dailySql).toContain('COALESCE(');
    expect(dailySql).toContain("WHEN 'MNQ' THEN 2");
    expect(dailySql).toContain('THEN t.pnl / 500');
  });

  test('realized totals include partial exits and drawdown starts at zero', async () => {
    db.query.mockResolvedValueOnce(defaultDbResponse()).mockResolvedValueOnce(defaultDbResponse())
      .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{
        side: 'long', risk_amount: 200, executions: [
          { entry_price: 100, exit_price: 50, quantity: 10, exit_time: '2026-01-02T17:00:00Z' },
          { entry_price: 100, exit_price: 70, quantity: 10, exit_time: '2026-01-03T17:00:00Z' },
          { entry_price: 100, exit_price: 120, quantity: 10, exit_time: '2026-01-04T17:00:00Z' },
          { entry_price: 100, exit_price: 160, quantity: 10, exit_time: '2026-02-05T17:00:00Z' }
        ]
      }] });
    const { summary } = await TradeQueries.getAnalytics('user-1', { endDate: '2026-01-31' });
    expect(summary).toMatchObject({ totalPnL: -600, maxDrawdown: -800, totalRValue: -3 });
  });

  describe('baseline', () => {
    test('no filters: only user_id binding', async () => {
      await TradeQueries.getAnalytics('user-1', {});
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1']);
      expect(sql).toContain('WHERE t.user_id = $1');
      // getAnalytics intentionally does NOT exclude sample data
      expect(sql).not.toContain("NOT COALESCE('sample' = ANY(t.tags), false)");
    });

    test('daily execution query removes only the top-level date bindings', async () => {
      await TradeQueries.getAnalytics('user-1', { startDate: '2026-01-01', endDate: '2026-01-31' });
      expect(db.query).toHaveBeenCalledTimes(8);
      const allValues = db.query.mock.calls.map(c => c[1]);
      for (const [index, values] of allValues.entries()) {
        if (index === 3) {
          expect(values).toEqual([
            'user-1',
            '2026-01-01',
            '2026-01-31',
            'America/New_York'
          ]);
        } else if (index === 4) {
          expect(values).toEqual(['user-1', 'America/New_York', '2026-01-01', '2026-01-31', 'America/New_York']);
        } else {
          expect(values).toEqual(['user-1', 'America/New_York', '2026-01-01', '2026-01-31']);
        }
      }

      const dailySql = db.query.mock.calls[3][0];
      expect(dailySql).toContain("jsonb_array_elements(CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END)");
      expect(dailySql).toContain("event_date >= TO_CHAR($2::date - 1, 'YYYY-MM-DD')");
      expect(dailySql).toContain("event_date <= TO_CHAR($3::date + 1, 'YYYY-MM-DD')");
    });
  });

  test('market_sessions uses the shared New York market-hours filter', async () => {
    await TradeQueries.getAnalytics('user-1', { market_sessions: ['regular'] });

    const values = captureValues();
    const sql = captureSql();
    expect(values).toEqual(['user-1', ['regular']]);
    expect(sql).toContain("t.entry_time AT TIME ZONE 'America/New_York'");
    expect(sql).toContain('BETWEEN 1 AND 5');
    expect(sql).toContain('END = ANY($2::text[])');
  });

  describe('symbol filtering', () => {
    test('prefix mode: ILIKE plus CUSIP fallback (unified with findByUser)', async () => {
      await TradeQueries.getAnalytics('user-1', { symbol: 'aapl' });
      const sql = captureSql();
      const values = captureValues();
      expect(values).toEqual(['user-1', 'AAPL']);
      expect(sql).toContain("t.symbol ILIKE $2 || '%'");
      // Post-unification: analytics now resolves CUSIP-symbol trades via the
      // same fallback as findByUser. Behavior change vs. pre-Phase-B.
      expect(sql).toContain('cusip_mappings');
    });

    test('exact mode: UPPER equality', async () => {
      await TradeQueries.getAnalytics('user-1', { symbol: 'aapl', symbolExact: true });
      const sql = captureSql();
      expect(sql).toContain('UPPER(t.symbol) = $2');
    });
  });

  describe('date filtering', () => {
    test('completed positions use local close dates only', async () => {
      await TradeQueries.getAnalytics('user-1', {
        startDate: '2026-01-01',
        endDate: '2026-01-31'
      });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'America/New_York', '2026-01-01', '2026-01-31']);
      expect(sql).toContain('COALESCE((t.exit_time AT TIME ZONE $2)::date, t.trade_date) >= $3::date');
      expect(sql).toContain('COALESCE((t.exit_time AT TIME ZONE $2)::date, t.trade_date) <= $4::date');
    });

    test('start only', async () => {
      await TradeQueries.getAnalytics('user-1', { startDate: '2026-01-01' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'America/New_York', '2026-01-01']);
      expect(sql).toContain('COALESCE((t.exit_time AT TIME ZONE $2)::date, t.trade_date) >= $3::date');
    });
  });

  describe('broker filtering — applies once (post-unification)', () => {
    test('broker (single): equality, applied once', async () => {
      await TradeQueries.getAnalytics('user-1', { broker: 'schwab' });
      const sql = captureSql();
      const values = captureValues();
      expect(values).toEqual(['user-1', 'schwab']);
      const equalityMatches = sql.match(/t\.broker = \$\d+/g) || [];
      expect(equalityMatches.length).toBe(1);
    });

    test('brokers (multi): ANY clause emitted once', async () => {
      await TradeQueries.getAnalytics('user-1', { brokers: 'schwab,ibkr' });
      const sql = captureSql();
      const values = captureValues();
      expect(values).toEqual(['user-1', ['schwab', 'ibkr']]);
      expect(sql).toContain('t.broker = ANY($2::text[])');
      // Old getAnalytics also emitted a duplicate `t.broker IN (...)` block;
      // unified builder no longer does.
      expect(sql).not.toContain('t.broker IN (');
    });
  });

  describe('multi-select filters', () => {
    test('strategies: IN with placeholders', async () => {
      await TradeQueries.getAnalytics('user-1', { strategies: ['breakout', 'pullback'] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'breakout', 'pullback']);
      expect(sql).toContain('t.strategy IN ($2,$3)');
    });

    test('strategy (single, when strategies not set): time-range mapping', async () => {
      // Post-unification: single `strategy` value maps to a hold-time range
      // via Trade.getStrategyFilter (e.g., 'breakout' → 15min-8hr profitable).
      // For tag-based equality, callers should pass `strategies: [name]`.
      await TradeQueries.getAnalytics('user-1', { strategy: 'breakout' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1']);
      expect(sql).toContain('EXTRACT(EPOCH FROM');
      expect(sql).not.toContain('t.strategy = $');
    });

    test('strategies takes precedence over strategy', async () => {
      await TradeQueries.getAnalytics('user-1', { strategies: ['breakout'], strategy: 'pullback' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'breakout']);
      expect(sql).toContain('t.strategy IN ($2)');
      // No equality block, no time-range block (strategy single is suppressed
      // when strategies multi-select is present)
      expect(sql).not.toContain('t.strategy = $');
      expect(sql).not.toContain('EXTRACT(EPOCH FROM');
    });

    test('sectors (multi): EXISTS subquery (unified with findByUser)', async () => {
      await TradeQueries.getAnalytics('user-1', { sectors: ['Technology', 'Healthcare'] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'Technology', 'Healthcare']);
      // Unified shape: EXISTS subquery on symbol_categories
      expect(sql).toContain('EXISTS (SELECT 1 FROM symbol_categories sc WHERE sc.symbol = t.symbol AND sc.finnhub_industry IN ($2,$3))');
    });

    test('sector (single): EXISTS subquery shape', async () => {
      await TradeQueries.getAnalytics('user-1', { sector: 'Technology' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'Technology']);
      expect(sql).toContain('EXISTS (SELECT 1 FROM symbol_categories sc WHERE sc.symbol = t.symbol AND sc.finnhub_industry = $2)');
    });

    test('instrumentTypes: IN with placeholders', async () => {
      await TradeQueries.getAnalytics('user-1', { instrumentTypes: ['stock', 'option'] });
      const sql = captureSql();
      expect(sql).toContain('t.instrument_type IN ($2,$3)');
    });

    test('qualityGrades: IN with placeholders', async () => {
      await TradeQueries.getAnalytics('user-1', { qualityGrades: ['A', 'B'] });
      const sql = captureSql();
      expect(sql).toContain('t.quality_grade IN ($2,$3)');
    });

    test('tags: array overlap', async () => {
      await TradeQueries.getAnalytics('user-1', { tags: ['breakout'] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', ['breakout']]);
      expect(sql).toContain('t.tags && $2');
    });
  });

  describe('account filtering', () => {
    test('regular accounts: IN with placeholders', async () => {
      await TradeQueries.getAnalytics('user-1', { accounts: ['ACCT-1', 'ACCT-2'] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'ACCT-1', 'ACCT-2']);
      expect(sql).toContain('t.account_identifier IN ($2,$3)');
    });

    test('__unsorted__ sentinel: IS NULL or empty, no params', async () => {
      await TradeQueries.getAnalytics('user-1', { accounts: ['__unsorted__'] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1']);
      expect(sql).toContain("t.account_identifier IS NULL OR t.account_identifier = ''");
    });
  });

  describe('range filters', () => {
    test('price range: ignores empty string', async () => {
      await TradeQueries.getAnalytics('user-1', { minPrice: 10, maxPrice: '' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 10]);
      expect(sql).toContain('t.entry_price >= $2');
      expect(sql).not.toContain('t.entry_price <= $3');
    });

    test('quantity range: both bounds set', async () => {
      await TradeQueries.getAnalytics('user-1', { minQuantity: 100, maxQuantity: 10000 });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 100, 10000]);
      expect(sql).toContain('t.quantity >= $2');
      expect(sql).toContain('t.quantity <= $3');
    });

    test('pnl range: ignores null', async () => {
      await TradeQueries.getAnalytics('user-1', { minPnl: null, maxPnl: 1000 });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 1000]);
      expect(sql).not.toContain('t.pnl >= ');
      expect(sql).toContain('t.pnl <= $2');
    });
  });

  describe('status / pnlType / boolean filters', () => {
    test('status closed', async () => {
      await TradeQueries.getAnalytics('user-1', { status: 'closed' });
      const sql = captureSql();
      expect(sql).toContain('t.exit_price IS NOT NULL');
    });

    // Breakeven is judged on GROSS P&L (net + commission + fees). Wins/losses
    // exclude gross-breakeven trades and then split on net P&L.
    const GROSS = '(t.pnl + COALESCE(t.commission, 0) + COALESCE(t.fees, 0))';

    test('pnlType profit: also accepts "positive"', async () => {
      await TradeQueries.getAnalytics('user-1', { pnlType: 'positive' });
      const sql = captureSql();
      expect(sql).toContain(`${GROSS} <> 0 AND t.pnl > 0`);
    });

    test('pnlType loss: also accepts "negative"', async () => {
      await TradeQueries.getAnalytics('user-1', { pnlType: 'negative' });
      const sql = captureSql();
      expect(sql).toContain(`${GROSS} <> 0 AND t.pnl < 0`);
    });

    test('pnlType breakeven: getAnalytics-only filter (not in findByUser)', async () => {
      await TradeQueries.getAnalytics('user-1', { pnlType: 'breakeven' });
      const sql = captureSql();
      expect(sql).toContain(`${GROSS} = 0`);
    });

    test('hasNews=true', async () => {
      await TradeQueries.getAnalytics('user-1', { hasNews: 'true' });
      const sql = captureSql();
      expect(sql).toContain('t.has_news = true');
    });

    test('hasNews=false: false OR NULL', async () => {
      await TradeQueries.getAnalytics('user-1', { hasNews: 'false' });
      const sql = captureSql();
      expect(sql).toContain('t.has_news = false OR t.has_news IS NULL');
    });

    test('hasRValue=true', async () => {
      await TradeQueries.getAnalytics('user-1', { hasRValue: 'true' });
      const sql = captureSql();
      expect(sql).toContain('t.stop_loss IS NOT NULL');
    });

    test('side', async () => {
      await TradeQueries.getAnalytics('user-1', { side: 'long' });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 'long']);
      expect(sql).toContain('t.side = $2');
    });
  });

  describe('timezone-aware days of week', () => {
    test('daysOfWeek: extract dow with timezone', async () => {
      await TradeQueries.getAnalytics('user-1', { daysOfWeek: [1, 2] });
      const values = captureValues();
      const sql = captureSql();
      expect(values).toEqual(['user-1', 1, 2, 'America/New_York']);
      expect(sql).toContain('extract(dow from (t.entry_time AT TIME ZONE $4)) IN ($2,$3)');
    });
  });

  describe('importId', () => {
    test('importId: equality (positioned after symbol post-unification)', async () => {
      await TradeQueries.getAnalytics('user-1', { importId: 'import-123', symbol: 'aapl' });
      const values = captureValues();
      const sql = captureSql();
      // Unified builder follows findByUser order: symbol → dates → importId
      expect(values).toEqual(['user-1', 'AAPL', 'import-123']);
      expect(sql).toContain('t.import_id = $3');
      expect(sql).toContain("t.symbol ILIKE $2 || '%'");
    });
  });

  describe('position grouping (whole-trade win rate, issue #339)', () => {
    const User = require('../../src/models/User');
    // Fan-out order: 0 executionCount, 1 analytics, 2 symbolBreakdown,
    // 3 dailyPnL, 4 dailyWinRate, 5 topTrades, 6 bestWorst, 7 recentTradePnls.
    const GROUP_KEY_PREFIX = 'COALESCE(position_group_id::text';

    function sqlAt(index) {
      return db.query.mock.calls[index][0];
    }

    test('grouping off: per-leg daily win rate and execution rows are selected', async () => {
      await TradeQueries.getAnalytics('user-1', {});
      expect(sqlAt(2)).not.toContain(GROUP_KEY_PREFIX);
      expect(sqlAt(3)).toContain('t.id AS trade_id');
      expect(sqlAt(3)).not.toContain(GROUP_KEY_PREFIX);
      expect(sqlAt(3)).toContain('t.executions');
      expect(sqlAt(4)).not.toContain(GROUP_KEY_PREFIX);
      expect(sqlAt(4)).toContain('FROM trades t');
      expect(sqlAt(4)).toContain('t.exit_price IS NOT NULL AND t.pnl IS NOT NULL');
    });

    test('grouping on: daily win rate counts positions, not legs', async () => {
      User.getSettings.mockResolvedValueOnce({
        statistics_calculation: 'average',
        analytics_position_grouping: true
      });
      await TradeQueries.getAnalytics('user-1', {});

      const dailyWinRateSql = sqlAt(4);
      expect(dailyWinRateSql).toContain(`GROUP BY ${GROUP_KEY_PREFIX}`);
      expect(dailyWinRateSql).toContain('FROM positions');
      expect(dailyWinRateSql).toContain('t.exit_price IS NOT NULL AND t.pnl IS NOT NULL');
      // Grouped positions use the net-P&L breakeven, not the per-leg tick tolerance.
      expect(dailyWinRateSql).toContain('ROUND(pnl::numeric, 2)');
    });

    test('grouping on: dollar tolerance uses combined gross P&L', async () => {
      User.getSettings.mockResolvedValueOnce({
        statistics_calculation: 'average',
        analytics_position_grouping: true,
        breakeven_tolerance_mode: 'dollars',
        breakeven_tolerance_dollars: 10
      });
      await TradeQueries.getAnalytics('user-1', {});

      const analyticsSql = sqlAt(1);
      const dailyWinRateSql = sqlAt(4);
      expect(analyticsSql).toContain('ABS((trade_pnl + trade_costs)) <= (10)');
      expect(dailyWinRateSql).toContain('as gross_pnl');
      expect(dailyWinRateSql).toContain('ABS(gross_pnl) <= (10)');
    });

    test('grouping on: symbol breakdown rolls legs up under the underlying', async () => {
      User.getSettings.mockResolvedValueOnce({
        statistics_calculation: 'average',
        analytics_position_grouping: true
      });
      await TradeQueries.getAnalytics('user-1', {});

      const symbolSql = sqlAt(2);
      expect(symbolSql).toContain(GROUP_KEY_PREFIX);
      expect(symbolSql).toContain("COALESCE(NULLIF(underlying_symbol, ''), symbol)");
      expect(symbolSql).toContain('FROM positions');
    });

    test('grouping on: daily P&L selects a stable position key for execution aggregation', async () => {
      User.getSettings.mockResolvedValueOnce({
        statistics_calculation: 'average',
        analytics_position_grouping: true
      });
      await TradeQueries.getAnalytics('user-1', {});

      const dailyPnLSql = sqlAt(3);
      expect(dailyPnLSql).toContain(`(${GROUP_KEY_PREFIX}`);
      expect(dailyPnLSql).toContain('AS position_key');
      expect(dailyPnLSql).toContain('t.executions');
      expect(dailyPnLSql).not.toContain('GROUP BY trade_date');
    });
  });

  describe('combinations', () => {
    test('symbol + dates + tags + qualityGrades: param order pinned', async () => {
      await TradeQueries.getAnalytics('user-1', {
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        symbol: 'aapl',
        tags: ['breakout'],
        qualityGrades: ['A']
      });
      const values = captureValues();
      // Unified builder order: symbol → dates → tags → qualityGrades
      expect(values).toEqual([
        'user-1',
        'AAPL',
        'America/New_York',
        '2026-01-01',
        '2026-01-31',
        ['breakout'],
        'A'
      ]);
    });

    test('all 7 queries called with full filter combo', async () => {
      await TradeQueries.getAnalytics('user-1', {
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        accounts: ['ACCT-1']
      });
      expect(db.query).toHaveBeenCalledTimes(8);
    });
  });
});
