const controller = require('../../src/controllers/analytics.controller');
const MonteCarloService = require('../../src/services/monteCarloService');

test('Monte Carlo forwards trade filters and card settings to the equity simulation', async () => {
  const simulation = { trade_count: 42, result: { inputs: { horizon: 100 } } };
  const simulate = jest.spyOn(MonteCarloService, 'simulateEquity').mockResolvedValue(simulation);
  const json = jest.fn();
  const next = jest.fn();
  await controller.getMonteCarlo({
    user: { id: 'u' },
    query: { accounts: 'A,B', horizon: '100', ruin_pct: '0.5', size_multiplier: '1', starting_balance: '5000' }
  }, { json }, next);
  expect(next).not.toHaveBeenCalled();
  expect(simulate).toHaveBeenCalledWith('u', expect.objectContaining({ accounts: ['A', 'B'] }),
    { horizon: '100', ruinPct: '0.5', sizeMultiplier: '1', startingBalance: '5000' });
  expect(json).toHaveBeenCalledWith(simulation);
});
