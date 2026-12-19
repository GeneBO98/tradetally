jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/positionGrouping', () => {
  const actual = jest.requireActual('../../src/utils/positionGrouping');
  return {
    ...actual,
    isPositionGroupingEnabled: jest.fn()
  };
});
jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn().mockResolvedValue({
    breakeven_tolerance_mode: 'ticks',
    breakeven_tolerance_ticks: 0,
    breakeven_tolerance_ticks_by_underlying: {}
  })
}));

const db = require('../../src/config/database');
const positionGrouping = require('../../src/utils/positionGrouping');
const User = require('../../src/models/User');
const analyticsController = require('../../src/controllers/analytics.controller');

describe('analyticsController.getStrategyStats', () => {
  beforeEach(() => {
    db.query.mockReset();
    positionGrouping.isPositionGroupingEnabled.mockReset();
    User.getSettings.mockReset();
    User.getSettings.mockResolvedValue({
      breakeven_tolerance_mode: 'ticks',
      breakeven_tolerance_ticks: 0,
      breakeven_tolerance_ticks_by_underlying: {}
    });
  });

  test('uses detected position-group strategy when grouped analytics are enabled', async () => {
    positionGrouping.isPositionGroupingEnabled.mockResolvedValue(true);
    const rows = [
      {
        strategy: 'bull_put_spread',
        total_trades: '1',
        winning_trades: '1',
        losing_trades: '0',
        breakeven_trades: '0',
        total_pnl: '125.00'
      }
    ];
    db.query.mockResolvedValue({ rows });

    const req = { user: { id: 'user-1' }, query: {} };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await analyticsController.getStrategyStats(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ strategies: rows, display_currency: 'USD' });
    expect(db.query).toHaveBeenCalledTimes(1);

    const [query, params] = db.query.mock.calls[0];
    expect(params).toEqual(['user-1']);
    expect(query).toContain('LEFT JOIN trade_position_groups tpg ON tpg.id = grouped_legs.position_group_id');
    expect(query).toContain('COALESCE(tpg.detected_strategy, grouped_legs.leg_strategy) as strategy');
    expect(query).toContain('GROUP BY position_group_id');
  });

  test('uses combined gross P&L for grouped dollar tolerance', async () => {
    positionGrouping.isPositionGroupingEnabled.mockResolvedValue(true);
    User.getSettings.mockResolvedValue({
      breakeven_tolerance_mode: 'dollars',
      breakeven_tolerance_dollars: 10
    });
    db.query.mockResolvedValue({ rows: [] });

    const req = { user: { id: 'user-1' }, query: {} };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await analyticsController.getStrategyStats(req, res, next);

    expect(next).not.toHaveBeenCalled();
    const [query] = db.query.mock.calls[0];
    expect(query).toContain('SUM(trade_amount_usd(t.pnl, t.original_currency, t.exchange_rate, t.original_entry_price_currency) + COALESCE(trade_amount_usd(t.commission, t.original_currency, t.exchange_rate, t.original_entry_price_currency), 0) + COALESCE(trade_amount_usd(t.fees, t.original_currency, t.exchange_rate, t.original_entry_price_currency), 0)) as gross_pnl');
    expect(query).toContain('ABS(gross_pnl) <= (10)');
  });
});

describe('analyticsController.getPerformance', () => {
  const TradeQueries = require('../../src/services/tradeQueries');
  const { weekStartOf, monthStartOf } = require('../../src/utils/tradeDay');
  let series;

  beforeEach(() => {
    db.query.mockReset();
    positionGrouping.isPositionGroupingEnabled.mockReset();
    series = jest.spyOn(TradeQueries, 'getRealizedPnlSeries').mockResolvedValue([
      {
        trade_date: '2026-03-02', daily_pnl: -200, cumulative_pnl: -200,
        r_value: -1, cumulative_r_value: -1, trade_count: 2, r_trade_count: 1
      }
    ]);
  });

  afterEach(() => series.mockRestore());

  test('rolls the Dashboard realized series up by calendar month', async () => {
    positionGrouping.isPositionGroupingEnabled.mockResolvedValue(false);

    const req = { user: { id: 'user-perf-month' }, query: { period: 'monthly', startDate: '2026-03-01' } };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await analyticsController.getPerformance(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(series).toHaveBeenCalledWith('user-perf-month', expect.objectContaining({ startDate: '2026-03-01' }), { bucket: monthStartOf });
    expect(res.json.mock.calls[0][0].performance).toEqual([{
      period: '2026-03-02',
      trades: 2,
      pnl: -200,
      cumulative_pnl: -200,
      r_value: -1,
      cumulative_r_value: -1,
      trades_with_r: 1
    }]);
  });

  test('uses Monday weeks for the weekly view and days by default', async () => {
    positionGrouping.isPositionGroupingEnabled.mockResolvedValue(true);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await analyticsController.getPerformance({ user: { id: 'user-perf-week' }, query: { period: 'weekly' } }, res, next);
    await analyticsController.getPerformance({ user: { id: 'user-perf-day' }, query: { period: 'bogus' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(series.mock.calls[0][2]).toEqual({ bucket: weekStartOf });
    expect(series.mock.calls[1][2]).toEqual({ bucket: null });
  });
});

describe('analyticsController.getDrawdownAnalysis', () => {
  const TradeQueries = require('../../src/services/tradeQueries');

  test('starts the peak at zero so a losing first day is a drawdown, like the Dashboard tile', async () => {
    positionGrouping.isPositionGroupingEnabled.mockResolvedValue(false);
    const series = jest.spyOn(TradeQueries, 'getRealizedPnlSeries').mockResolvedValue([
      { trade_date: '2026-03-02', daily_pnl: -200, cumulative_pnl: -200, cumulative_r_value: -1, r_trade_count: 1 },
      { trade_date: '2026-03-03', daily_pnl: 500, cumulative_pnl: 300, cumulative_r_value: 1.5, r_trade_count: 1 },
      { trade_date: '2026-03-04', daily_pnl: -100, cumulative_pnl: 200, cumulative_r_value: 1, r_trade_count: 0 }
    ]);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await analyticsController.getDrawdownAnalysis({ user: { id: 'user-dd' }, query: {} }, res, next);

    expect(next).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload.drawdown.map(d => d.drawdown)).toEqual([-200, 0, -100]);
    expect(payload.drawdown.map(d => d.running_max_pnl)).toEqual([0, 300, 300]);
    expect(payload.drawdown.map(d => d.r_value_drawdown)).toEqual([-1, 0, -0.5]);
    expect(payload.max_drawdown).toBe(-200);
    series.mockRestore();
  });
});
