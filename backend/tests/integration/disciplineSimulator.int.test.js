const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const Simulator = require('../../src/services/disciplineSimulatorService');
const { parseTradeFilters, tradeFilterProfiles } = require('../../src/utils/tradeFilters');
const { filtered_replay: fixture } = require('../../../tests/fixtures/trading-calculation-contracts.json');

const id = randomUUID();

beforeAll(async () => {
  const name = 'sim_' + id.slice(0, 8);
  await db.query(
    "INSERT INTO users (id, email, username, password_hash, role) VALUES ($1, $2, $3, 'test', 'admin')",
    [id, name + '@example.com', name]
  );
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
});

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = $1', [id]);
  await db.pool.end();
});

test('the filtered closed trades drive both curves, rule comparisons and pattern statistics', async () => {
  // Each extra trade misses a single criterion. A prefix match would include SPYG.
  const trades = [
    ...fixture.pnl.map(pnl => ({ pnl })),
    { symbol: 'SPYG' }, { side: 'short' }, { tag: 'other' }, { account: 'other' },
    { setup: 'Fade' }, { pnl: -20 }, { hour: 12 }, { open: true }
  ];
  for (const [i, trade] of trades.entries()) {
    const { symbol = 'SPY', side = 'long', tag = 'gap', account = 'A', setup = 'Breakout', pnl = 500, hour = 15, open } = trade;
    const entry = Date.UTC(2026, 0, 5, hour, i * 2);
    await db.query(
      `INSERT INTO trades (user_id, trade_date, symbol, side, tags, account_identifier, setup, strategy,
         instrument_type, broker, entry_time, exit_time, quantity, entry_price, exit_price, pnl)
       VALUES ($1, '2026-01-05', $2, $3, $4, $5, $6, 'Momentum', 'stock', 'IBKR', $7, $8, 10, 100, $9, $10)`,
      [id, symbol, side, [tag], account, setup, new Date(entry), open ? null : new Date(entry + 60000),
        open ? null : 100 + pnl / 10, open ? null : pnl]
    );
  }
  const filters = parseTradeFilters({
    startDate: '2026-01-01', endDate: '2026-01-31', accounts: 'A,B', symbol: 'SPY', symbolExact: 'true',
    side: 'long', tags: 'trend,gap', setups: 'Breakout', strategies: 'Momentum', instrumentTypes: 'stock',
    brokers: 'IBKR', daysOfWeek: '1,3', market_sessions: 'regular', minPnl: '0', playbook_review: 'unreviewed'
  }, tradeFilterProfiles.analytics);
  const result = await Simulator.getDisciplineSimulator(id, filters, { maxTradesPerDay: fixture.max_trades_per_day });
  expect(result.trade_count).toBe(fixture.pnl.length);
  expect(result.actual_equity_curve.at(-1).cumulative_pnl).toBe(fixture.actual_pnl);
  expect(result.simulated_equity_curve.at(-1).cumulative_pnl).toBe(fixture.simulated_pnl);
  expect(result.individual_rules.daily_trade_cap).toMatchObject({
    trades_removed: fixture.trades_removed, delta_pnl: fixture.simulated_pnl - fixture.actual_pnl
  });
  expect(result.diagnostics.journaling_balance.winning_trades).toBe(fixture.pnl.length);
  const empty = await Simulator.getDisciplineSimulator(id, { ...filters, tags: ['other'] });
  expect(empty).toMatchObject({ ready: false, trade_count: 1 });
});
