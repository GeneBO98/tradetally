jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));
jest.mock('../../src/services/whatIfSimulatorService', () => ({
  fetchRealClosedTrades: jest.fn()
}));

const db = require('../../src/config/database');
const WhatIfSimulatorService = require('../../src/services/whatIfSimulatorService');
const MonteCarloService = require('../../src/services/monteCarloService');

function trades(pnls, date = '2026-01-02') {
  return pnls.map((pnl, i) => ({ id: `t${i}`, trade_date: date, pnl: String(pnl) }));
}

describe('MonteCarloService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('groups trades into chronological daily P&L', () => {
    const rows = MonteCarloService.groupDailyPnl([
      { trade_date: '2026-01-05', pnl: '100' },
      { trade_date: '2026-01-02', pnl: '-40' },
      { trade_date: '2026-01-05', pnl: '25.5' },
      { trade_date: new Date('2026-01-03T00:00:00Z'), pnl: 10 },
      { trade_date: '2026-01-06', pnl: null }
    ]);
    expect(rows).toEqual([
      { trade_date: '2026-01-02', daily_pnl: -40 },
      { trade_date: '2026-01-03', daily_pnl: 10 },
      { trade_date: '2026-01-05', daily_pnl: 125.5 }
    ]);
  });

  it('returns no result below the minimum trade count', async () => {
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(trades([10, -5, 20]));
    db.query.mockResolvedValue({ rows: [{ total: '0' }] });
    const response = await MonteCarloService.simulateEquity('user-1', {}, {});
    expect(response.sample_quality).toBe('insufficient');
    expect(response.result).toBeNull();
    expect(response.default_starting_balance_source).toBe('fallback');
  });

  it('defaults the starting balance to the filtered accounts initial balances', async () => {
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(trades(Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? -50 : 80))));
    db.query.mockResolvedValue({ rows: [{ total: '30000.00' }] });
    const response = await MonteCarloService.simulateEquity('user-1', { accounts: ['ACC1'] }, { horizon: 20, simulations: 200 });
    expect(db.query.mock.calls[0][1]).toEqual(['user-1', 'ACC1']);
    expect(db.query.mock.calls[0][0]).toContain('include_in_reports = true');
    expect(db.query.mock.calls[0][0]).toContain('account_identifier IN ($2)');
    expect(response.sample_quality).toBe('ok');
    expect(response.default_starting_balance).toBe(30000);
    expect(response.result.inputs.starting_balance).toBe(30000);
  });

  it('includes excluded accounts in the default balance only when includeArchived is true', async () => {
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(trades(Array.from({ length: 20 }, () => 10)));
    db.query.mockResolvedValue({ rows: [{ total: '45000.00' }] });
    await MonteCarloService.simulateEquity('user-1', { includeArchived: true }, { simulations: 100 });
    expect(db.query.mock.calls[0][0]).not.toContain('include_in_reports = true');
  });

  it('uses a requested starting balance over the default', async () => {
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(trades(Array.from({ length: 20 }, () => 10)));
    db.query.mockResolvedValue({ rows: [{ total: '30000.00' }] });
    const response = await MonteCarloService.simulateEquity('user-1', {}, { startingBalance: '5000', simulations: 100 });
    expect(response.sample_quality).toBe('limited');
    expect(response.result.inputs.starting_balance).toBe(5000);
  });

  it('simulates a prop challenge from daily P&L', async () => {
    const rows = [];
    for (let day = 1; day <= 25; day++) {
      rows.push({ trade_date: `2026-01-${String(day).padStart(2, '0')}`, pnl: day % 4 === 0 ? -300 : 400 });
    }
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(rows);
    const response = await MonteCarloService.simulatePropChallenge('user-1', {}, {
      rules: { account_size: 50000, profit_target: 3000, max_daily_loss: 1000, max_drawdown: 2000 },
      simulations: 200
    });
    expect(response.trading_days).toBe(25);
    expect(response.first_date).toBe('2026-01-01');
    expect(response.last_date).toBe('2026-01-25');
    expect(response.sample_quality).toBe('ok');
    expect(response.result.monte_carlo.pass_probability).toBe(1);
  });

  it('skips the prop simulation below the minimum day count', async () => {
    WhatIfSimulatorService.fetchRealClosedTrades.mockResolvedValue(trades([100, 200]));
    const response = await MonteCarloService.simulatePropChallenge('user-1', {}, {
      rules: { account_size: 50000, profit_target: 3000, max_drawdown: 2000 }
    });
    expect(response.sample_quality).toBe('insufficient');
    expect(response.result).toBeNull();
  });
});
