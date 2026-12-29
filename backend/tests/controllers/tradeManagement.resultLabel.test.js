jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tradeQueries', () => ({ _buildWhereClause: jest.fn() }));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const controller = require('../../src/controllers/tradeManagement.controller');

// Long 100 shares from 100 with a stop at 90, so 1R is $1,000.
async function scoreFor(pnl, exit_price, take_profit = null) {
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [{
    id: 'trade-1', user_id: 'user-1', symbol: 'TEST', trade_date: '2026-01-05',
    entry_time: '2026-01-05T14:30:00Z', exit_time: '2026-01-05T15:00:00Z',
    entry_price: 100, exit_price, stop_loss: 90, take_profit, take_profit_targets: null,
    quantity: 100, side: 'long', pnl, commission: 0, fees: 0, instrument_type: 'stock',
    executions: null, risk_level_history: null, manual_target_hit_first: null, target_hit_analysis: null
  }] });
  User.getSettings.mockResolvedValue({ analytics_position_grouping: false });
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  await controller.getRMultipleAnalysis({ user: { id: 'user-1' }, params: { tradeId: 'trade-1' } }, res);
  return res.json.mock.calls[0][0].analysis.management_score;
}

describe('result labels on trades without a target', () => {
  test.each([
    [-4, 99.96, 'reduced_loss', 'Loss Under 1R'],
    [-500, 95, 'reduced_loss', 'Loss Under 1R'],
    [-980, 90.2, 'reduced_loss', 'Loss Under 1R'],
    [-1000, 90, 'stopped_out', 'Stopped Out'],
    [-1001, 89.99, 'stopped_out', 'Stopped Out'],
    [-1500, 85, 'loss', 'Loss Beyond Stop']
  ])('P&L of %d is labelled correctly', async (pnl, exit, score, label) => {
    expect(await scoreFor(pnl, exit)).toMatchObject({ score, label });
  });

  test.each([
    [0, 100, 'breakeven', 'Breakeven'],
    [4, 100.04, 'small_profit', 'Profit Under 1R'],
    [900, 109, 'small_profit', 'Profit Under 1R'],
    [1000, 110, 'good', 'Good Exit'],
    [2000, 120, 'excellent', 'Excellent Exit']
  ])('P&L of %d is labelled correctly', async (pnl, exit, score, label) => {
    expect(await scoreFor(pnl, exit)).toMatchObject({ score, label });
  });

  test('trades with a target keep their own labels', async () => {
    expect((await scoreFor(200, 102, 120)).score).toBe('early_exit');
    expect((await scoreFor(-4, 99.96, 120)).score).toBe('loss');
  });
});
