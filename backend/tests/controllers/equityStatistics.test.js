jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const db = require('../../src/config/database');
const controller = require('../../src/controllers/equity.controller');
const statistics = require('../../src/utils/equityStatistics');
const { equity_curve: { snapshots, k_ratio } } = require('../../../tests/fixtures/trading-calculation-contracts.json');

test('equity endpoint uses the fitted slope and returns separate arithmetic statistics', async () => {
  db.query.mockResolvedValueOnce({ rows: snapshots });
  const res = { json: jest.fn() };
  await controller.calculateKRatio({ user: { id: 'u' }, query: {} }, res);
  const data = res.json.mock.calls[0][0].data;
  // slope 2.5, residuals -2.5, 5, -2.5, denominator sqrt(37.5 / 2 * 3)
  expect(data.kRatio).toBeCloseTo(k_ratio, 10);
  expect(data.averageReturn).toBeCloseTo((0.1 - 5 / 110) / 2);
  expect(data.standardDeviation).toBeCloseTo((0.1 + 5 / 110) / 2);
});

test('irregular dates change the fitted slope and declining equity has a negative score', () => {
  const spaced = snapshots.map(s => ({ ...s }));
  spaced[2].snapshot_date = '2026-01-08';
  expect(statistics(spaced).k_ratio).toBeCloseTo(0.2, 10);
  expect(statistics(snapshots.map(s => ({ ...s, equity_amount: 200 - s.equity_amount }))).k_ratio).toBeCloseTo(-k_ratio, 10);
});

test('insufficient data and zero residual variance have no ratio', async () => {
  const res = { json: jest.fn() };
  db.query.mockResolvedValueOnce({ rows: snapshots.slice(1) });
  await controller.calculateKRatio({ user: { id: 'u' }, query: {} }, res);
  expect(res.json.mock.calls[0][0].data.kRatio).toBeNull();
  for (const amounts of [[0, 0, 0], [100, 110, 120], [0.1, 0.2, 0.3]]) {
    expect(statistics(snapshots.map((s, i) => ({ ...s, equity_amount: amounts[i] }))).k_ratio).toBeNull();
  }
  expect(statistics(snapshots.map((s, i) => ({ ...s, equity_amount: [0, 10, 15][i] }))).average_return).toBe(0.5);
});
