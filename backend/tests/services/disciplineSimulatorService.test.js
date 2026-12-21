jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const db = require('../../src/config/database');
const Simulator = require('../../src/services/disciplineSimulatorService');
const contracts = require('../../../tests/fixtures/trading-calculation-contracts.json');
const { simulateTrades, computeDiagnostics } = Simulator;

const rows = (pnls, day = '2026-04-01', symbol = 'A') => pnls.map((pnl, i) => ({
  id: i, trade_date: day, symbol, pnl: String(pnl),
  entry_time: `${day}T10:${String(i).padStart(2, '0')}:00Z`,
  exit_time: `${day}T10:${String(i).padStart(2, '0')}:30Z`
}));
const off = { lockoutLosses: 0, stopCapMultiplier: 0 };
// One session per entry of `days`; each session's P&Ls are entered a minute apart.
const sessions = days => days.flatMap((pnls, d) =>
  rows(pnls, new Date(Date.UTC(2026, 0, 5 + d)).toISOString().slice(0, 10)).map((row, i) => ({ ...row, id: `${d}-${i}` })));

describe('best discipline plan', () => {
  test('combines complementary rules, breaks ties toward fewer rules and reproduces the recommendation', () => {
    const trades = [
      ...rows([10, 10, 10, -80]), ...rows([10, 10, 10, -80], '2026-04-02'),
      ...rows([-60], '2026-04-03', 'B')
    ];
    const { best_plan: plan } = simulateTrades(trades);
    expect(plan).toMatchObject({
      available: true, stop_excluded_for_low_mae: true, mae_verified: false, simulated_pnl: 60,
      delta_pnl: 220, flipped_profitable: true, trades_kept: 6, trades_removed: 3,
      rules: { exclude_one_off_tickers: true, max_trades_per_day: 3, lockout_losses: 0, stop_cap_multiplier: 0 }
    });
    // The UI names how many combinations the plan was picked from.
    expect(Number.isInteger(plan.plans_tested)).toBe(true);
    expect(plan.plans_tested).toBeGreaterThan(10);
    const options = Object.fromEntries(Object.entries(plan.rules).map(([k, v]) => [k.replace(/_(.)/g, (_, c) => c.toUpperCase()), v]));
    const replayed = simulateTrades(trades.reverse(), options);
    expect(replayed.best_plan).toEqual(plan);
    expect(replayed.summary.simulated_pnl).toBe(plan.simulated_pnl);
  });

  test('retains at least five and at least a quarter, even when skipping more would help', () => {
    const trades = rows(Array(24).fill(-10));
    expect(simulateTrades(trades).best_plan).toMatchObject({ available: true, trades_kept: 8, trades_removed: 16 });
    expect(simulateTrades(trades.slice(0, 5)).best_plan).toMatchObject({ available: false, trades_kept: 5, delta_pnl: 0 });
    expect(simulateTrades(rows([5, 5, 5, 5, 5, 5])).best_plan.available).toBe(false);
  });

  test('retains more trades when two daily caps tie on profit and rule count', () => {
    const { best_plan: plan } = simulateTrades(rows([5, 5, 5, 5, 5, 0, 0, 0, -10]));
    expect(plan).toMatchObject({ delta_pnl: 10, trades_kept: 8, rules: { max_trades_per_day: 8 } });
  });

  test('can switch from fixed to a percentage cap using each trade’s position size', () => {
    const trades = [-100, -100, -200, 200, 50].map((pnl, i) => ({
      trade_date: '2026-04-0' + (i + 1), symbol: 'A', entry_price: 100, quantity: i === 2 ? 20 : 10,
      pnl, mae: i === 3 ? 24 : 5
    }));
    expect(simulateTrades(trades).best_plan).toMatchObject({
      delta_pnl: 280, trades_kept: 5, losses_capped: 3, winners_stopped_out: 0,
      rules: { stop_cap_mode: 'percent', stop_cap_percent: 3, stop_cap_multiplier: 0 }
    });
  });

  test('allows stops without any winners and tests the tightest percentage cap', () => {
    const trades = rows([-10, -10, -10, -200, -300]).map(t => ({ ...t, entry_price: 100, quantity: 10 }));
    const result = simulateTrades(trades, { stopCapMode: 'percent' });
    expect(result.summary.total_winners).toBe(0);
    expect(result.best_plan).toMatchObject({
      available: true, stop_excluded_for_low_mae: false, simulated_pnl: -50,
      rules: { stop_cap_percent: 1, include_mae_stopouts: true }
    });
  });

  test.each([
    ['fixed', 10, 100, 25, { stop_cap_multiplier: 2.5 }],
    ['percent', 100, 10, 35, { stop_cap_percent: 4 }]
  ])('matches or beats every eligible %s Sweet Spot point', (mode, loss, quantity, mae, settings) => {
    const trades = rows([-loss, -loss, -300, 500, 500]).map(t => ({ ...t, entry_price: 100, quantity, mae }));
    const { best_plan, stop_sweep } = simulateTrades(trades, { stopCapMode: mode });
    expect(best_plan).toMatchObject({ mae_verified: true, rules: settings });
    expect(best_plan.simulated_pnl).toBeGreaterThanOrEqual(Math.max(...stop_sweep.points.map(p => p.simulated_pnl)));
  });

  test('gates caps below 20% and charges recovering winners at the boundary even with hindsight selected', () => {
    const trades = [-10, -10, -200, 80, 10, 10, 10, 10, 10].map((pnl, i) => ({
      trade_date: '2026-04-0' + (i + 1), symbol: 'A', entry_price: 100, quantity: 10, pnl, mae: i === 3 ? 50 : null
    }));
    const opts = { ...off, includeMaeStopouts: false };
    expect(simulateTrades(trades, opts).best_plan).toMatchObject({
      available: false, stop_excluded_for_low_mae: true, rules: { stop_cap_multiplier: 0, stop_cap_percent: 0 }
    });
    expect(simulateTrades(trades.slice(0, 8), opts).best_plan).toMatchObject({
      available: true, stop_excluded_for_low_mae: false, delta_pnl: 150, mae_verified: false,
      rules: { include_mae_stopouts: true, stop_cap_multiplier: 5 }, winners_stopped_out: 0
    });
    trades[3].mae = 101;
    expect(simulateTrades(trades.slice(0, 8), opts).best_plan).toMatchObject({
      delta_pnl: 100, winners_stopped_out: 1, rules: { stop_cap_percent: 1 }
    });
  });
});

describe('profit-taking exits', () => {
  const trades = rows([-10, 50, -10, 10, -10]).map((row, i) => ({
    ...row, entry_price: 100, quantity: 10, mfe: [30, 60, 5, 10, 5][i]
  }));
  test.each([
    ['fixed_target', 2, 30, 30, 2, 30],
    ['breakeven_stop', 1, 10, 0, 1, 40],
    ['partial_scale', 1.5, 12.5, 17.5, 2, 25],
    ['trailing_stop', 35, 29.5, 0, 1, 59.5]
  ])('%s uses its default, accounts for both sides and updates the curve', (exitStrategy, param, gains, capped, count, net) => {
    const result = simulateTrades(trades, { ...off, exitStrategy });
    expect(result.rules.exit_param).toBe(param);
    expect(result.summary).toMatchObject({
      simulated_pnl: net, trades_affected: count, exit_trades_modified: count, exit_gains_added: gains, exit_upside_capped: capped
    });
    expect(result.simulated_equity_curve[0].daily_pnl).toBe(net);
  });
  test.each([
    ['fixed_target', 320], ['partial_scale', 160]
  ])('%s caps stock and futures runners even with missing or understated MFE', (exitStrategy, cost) => {
    const runners = rows([100, 100, 100, 100, 100, -10]).map((row, i) => ({
      ...row, entry_price: 100, quantity: 10, point_value: 5,
      instrument_type: ['stock', 'stock', 'future', 'future', 'option', 'stock'][i],
      mfe: [null, 15, null, 15, 120, null][i]
    }));
    const result = simulateTrades(runners, { ...off, exitStrategy, exitParam: 2 });
    expect(result.summary).toMatchObject({
      simulated_pnl: 490 - cost, exit_trades_modified: 4, exit_upside_capped: cost, exit_gains_added: 0
    });
    expect(result.exit_comparison.mfe_covered_trades).toBe(2);
  });

  test.each(['fixed_target', 'trailing_stop', 'partial_scale', 'breakeven_stop'])('%s respects MAE breaches on inside-cap losers and futures winners', exitStrategy => {
    const breached = rows([-5, -5, 50, -10, -10, -10, 50]).map((row, i) => ({
      ...row, entry_price: 100, quantity: 10, point_value: 5, mae: 50, mfe: 100,
      instrument_type: ['stock', 'future', 'future', 'stock', 'stock', 'stock', 'option'][i]
    }));
    const options = { ...off, stopCapMultiplier: 2, exitStrategy };
    const result = simulateTrades(breached, options);
    expect(result.summary).toMatchObject({
      simulated_pnl: -70, mae_covered_winners: 1, total_winners: 2, winners_stopped_out: 1,
      losers_stopped_out: 5, loser_stopout_cost: 60, losses_capped: 0, exit_trades_modified: 0, trades_affected: 6
    });
    expect(result.exit_comparison.models.every(m => m.exit_delta_pnl === 0)).toBe(true);
    expect(simulateTrades(breached, { ...options, includeMaeStopouts: false }).summary.exit_gains_added).toBeGreaterThan(0);
  });

  test.each(['fixed_target', 'trailing_stop', 'partial_scale', 'breakeven_stop'])('%s cannot rescue either kind of stop', exitStrategy => {
    const stopped = trades.map((t, i) => i === 0 ? { ...t, pnl: -100, mfe: 200 } : { ...t, mae: i === 1 ? 21 : 0 });
    const options = { ...off, exitStrategy, stopCapMultiplier: 2 };
    const result = simulateTrades(stopped, options);
    expect(result.summary).toMatchObject({
      simulated_pnl: -50, losses_capped: 1, winners_stopped_out: 1, exit_trades_modified: 0, trades_affected: 2
    });
    expect(result.exit_comparison.models.every(m => m.trades_modified === 0)).toBe(true);
    const hindsight = simulateTrades(stopped, { ...options, includeMaeStopouts: false });
    expect(hindsight.exit_comparison.models.find(m => m.strategy === 'fixed_target' && m.param === 2))
      .toMatchObject({ trades_modified: 1, upside_capped: 10 });
  });
  test('only validated positive stock and futures MFE counts toward comparison coverage', () => {
    const mixed = [
      { ...trades[0], instrument_type: 'option' }, { ...trades[1], mfe: 3100 }, { ...trades[2], mfe: null },
      { ...trades[3], mfe: 0 }, { ...trades[0], instrument_type: 'future', point_value: 5 }
    ];
    const result = simulateTrades(mixed, { ...off, exitStrategy: 'fixed_target' });
    expect(result.exit_comparison).toMatchObject({ available: false, mfe_covered_trades: 1, total_trades: 5 });
    expect(result.exit_comparison.models).toHaveLength(17);
    expect(result.summary).toMatchObject({ exit_gains_added: 30, exit_trades_modified: 2, exit_upside_capped: 30 });
    expect(result.diagnostics.green_to_red.losing_trades_analyzed).toBe(0);
  });
  test('compares every offered threshold against actual using the same active rules as an applied model', () => {
    const options = { lockoutLosses: 1, stopCapMultiplier: 1.5 };
    const guardrailsNet = simulateTrades(trades, options).summary.simulated_pnl;
    const { exit_comparison: comparison } = simulateTrades(trades, { ...options, exitStrategy: 'fixed_target' });
    expect(comparison).toMatchObject({ available: true, mfe_covered_trades: 5, total_trades: 5, unit_r_amount: 15 });
    expect(comparison.models.map(m => [m.strategy, m.param])).toEqual([
      ...[1, 1.5, 2, 2.5, 3, 4].map(n => ['fixed_target', n]), ...[0.5, 1, 1.5, 2].map(n => ['breakeven_stop', n]),
      ...[1, 1.5, 2, 3].map(n => ['partial_scale', n]), ...[25, 35, 50].map(n => ['trailing_stop', n])
    ]);
    expect(comparison.models.filter(m => m.default).map(m => [m.strategy, m.param, m.label, m.path_caveat])).toEqual([
      ['fixed_target', 2, 'Fixed Target (2R)', false], ['breakeven_stop', 1, 'Breakeven Stop (+1R → breakeven)', true],
      ['partial_scale', 1.5, 'Partial Scale-Out (50% at 1.5R)', false], ['trailing_stop', 35, 'Trailing Floor (35% max giveback)', true]
    ]);
    for (const m of comparison.models) {
      const { summary } = simulateTrades(trades, { ...options, exitStrategy: m.strategy, exitParam: m.param });
      expect(m).toMatchObject({
        exit_delta_pnl: summary.simulated_pnl - guardrailsNet,
        delta_pnl: summary.delta_pnl, simulated_pnl: summary.simulated_pnl, trades_modified: summary.exit_trades_modified,
        gains_added: summary.exit_gains_added, upside_capped: summary.exit_upside_capped
      });
    }
  });
  test('uses per-position R without a median and skips missing risk units', () => {
    const wins = trades.map((t, i) => ({ ...t, pnl: 5, mfe: 50, quantity: i + 1 }));
    const options = { ...off, exitStrategy: 'fixed_target' };
    const fixed = simulateTrades(wins, options);
    expect(fixed.exit_comparison.available).toBe(false);
    expect(fixed.summary.exit_trades_modified).toBe(0);
    const pct = simulateTrades(wins, { ...options, stopCapMode: 'percent', stopCapPercent: 5 });
    expect(pct.exit_comparison).toMatchObject({ available: true, unit_r_amount: null });
    expect(pct.summary.simulated_pnl).toBe(150);
  });
  test.each([
    ['fixed_target', '12', 10], ['partial_scale', '-1', 0.5], ['breakeven_stop', 6, 5],
    ['trailing_stop', '0', 10], ['trailing_stop', 98, 75], ['fixed_target', ['7'], 2]
  ])('clamps %s parameter %s', (exitStrategy, exitParam, value) => {
    expect(simulateTrades(trades, { ...off, exitStrategy, exitParam }).rules.exit_param).toBe(value);
  });
  test('unknown or omitted strategies leave results unchanged', () => {
    expect(simulateTrades(trades, { ...off, exitStrategy: 'constructor', exitParam: 3 })).toEqual(simulateTrades(trades, off));
  });
});

describe('discipline replay', () => {
  test.each([[1, 1, -10], [2, 3, -25], [3, 4, -55]])('locks after %i realized losses per session', (limit, count, net) => {
    const trades = [...rows([-10, 5, -20, -30, 90]), ...rows([-10, 5, -20, -30, 90], '2026-04-02')];
    const result = simulateTrades(trades.reverse(), { ...off, lockoutLosses: limit });
    expect(result.trading_days).toBe(2);
    expect(result.simulated_equity_curve).toEqual([
      { date: '2026-04-01', trades: count, daily_pnl: net, cumulative_pnl: net },
      { date: '2026-04-02', trades: count, daily_pnl: net, cumulative_pnl: net * 2 }
    ]);
    expect(result.summary.trades_removed).toBe(10 - 2 * count);
  });

  test('uses local midnight only when trade_date is absent', () => {
    const trades = [-10, -10, 15, 15, 15].map((pnl, i) => ({
      entry_time: new Date(Date.UTC(2026, 2, 7, 22 + i)), pnl, symbol: 'A'
    }));
    expect(simulateTrades(trades, { timezone: 'UTC' }).summary.simulated_pnl).toBe(25);
    expect(simulateTrades(trades, { timezone: 'America/New_York' }).summary.simulated_pnl).toBe(-20);
  });

  test('a position still open at entry cannot trigger a lockout or a tilt streak', () => {
    const trades = rows([-10, 5, -10, 8, 10]);
    trades[0].exit_time = '2026-04-01T10:03:15Z';
    trades[2].symbol = 'B';
    trades[3].exit_time = '2026-04-01T10:04:30Z';
    const result = simulateTrades(trades);
    expect(result.summary.trades_removed).toBe(1);
    expect(result.diagnostics.tilt_spiral.fresh_day.trades).toBe(2);
    expect(result.diagnostics.tilt_spiral.after_two_plus_losses.trades).toBe(1);
    // Only B has closed at a loss by 10:03. A joins the streak before the 10:04 entry.
    expect(result.diagnostics.post_loss_reentry).toEqual({
      same_symbol: { trades: 1, win_rate: 100, avg_pnl: 10, total_pnl: 10 },
      different_symbol: { trades: 1, win_rate: 100, avg_pnl: 8, total_pnl: 8 },
      evidence: 'none'
    });
  });

  test('uses midpoint median, caps strictly above the limit and flips profitable', () => {
    const result = simulateTrades(rows([-5, -10, -20, -200, 100]), { lockoutLosses: 0 });
    expect(result.rules.stop_cap_amount).toBe(45);
    expect(result.summary).toEqual({
      actual_pnl: -135, simulated_pnl: 20, delta_pnl: 155, flipped_profitable: true,
      actual_win_rate: 20, simulated_win_rate: 20, actual_profit_factor: 0.43, simulated_profit_factor: 1.25,
      actual_avg_win: 100, actual_avg_loss: 58.75, median_loss: 15, payoff_ratio: 1.7,
      trades_removed: 0, losses_capped: 1, loss_cap_savings: 155,
      winners_stopped_out: 0, winner_stopout_cost: 0, losers_stopped_out: 0, loser_stopout_cost: 0,
      mae_covered_winners: 0, total_winners: 1,
      exit_trades_modified: 0, exit_gains_added: 0, exit_upside_capped: 0, trades_affected: 1
    });
    expect(simulateTrades(rows([-10, -10, -30, 12, 15]), { lockoutLosses: 0 }).summary.losses_capped).toBe(0);
  });

  test('stops out winning stock trades whose intraday MAE exceeds the cap and finds the sweet-spot stop', () => {
    // 5 losses with median = 10 (-10, -10, -10, -10, -200), cap at 3x = 30.
    // Winner #1 (+80) dipped to MAE=50 (>30, <=60): stopped at 3x (-30 -> costs 110), survives at 6x (60)!
    // Winner #2 (+40) dipped to MAE=15 (<=30): survives everywhere.
    const trades = [
      { id: 1, trade_date: '2026-04-01', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 12, entry_time: '2026-04-01T10:00:00Z', exit_time: '2026-04-01T10:01:00Z' },
      { id: 2, trade_date: '2026-04-01', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-01T10:02:00Z', exit_time: '2026-04-01T10:03:00Z' },
      { id: 3, trade_date: '2026-04-02', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-02T10:00:00Z', exit_time: '2026-04-02T10:01:00Z' },
      { id: 4, trade_date: '2026-04-02', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-02T10:02:00Z', exit_time: '2026-04-02T10:03:00Z' },
      { id: 5, trade_date: '2026-04-03', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -200, mae: 210, entry_time: '2026-04-03T10:00:00Z', exit_time: '2026-04-03T10:01:00Z' },
      { id: 6, trade_date: '2026-04-04', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: 80, mae: 50, entry_time: '2026-04-04T10:00:00Z', exit_time: '2026-04-04T10:01:00Z' },
      { id: 7, trade_date: '2026-04-04', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: 40, mae: 15, entry_time: '2026-04-04T10:02:00Z', exit_time: '2026-04-04T10:03:00Z' }
    ];
    // At 3x (cap=30): saves 170 on -200 loser, loses 80+30=110 on winner #1 -> net delta = +60
    const maeOn = simulateTrades(trades, { lockoutLosses: 0, stopCapMultiplier: 3, includeMaeStopouts: true });
    expect(maeOn.summary).toMatchObject({
      actual_pnl: -120, simulated_pnl: -60, delta_pnl: 60,
      losses_capped: 1, loss_cap_savings: 170,
      winners_stopped_out: 1, winner_stopout_cost: 110,
      mae_covered_winners: 2, total_winners: 2, trades_affected: 2
    });
    // Optimal stop in sweep should be 5x (cap=50): winner #1 has mae=50 (strictly > 50 is false), saves 150 on -200!
    expect(maeOn.stop_sweep.mae_adjusted).toBe(true);
    expect(maeOn.stop_sweep.mae_coverage_pct).toBe(100);
    expect(maeOn.stop_sweep.optimal_stop).toMatchObject({
      multiplier: 5, cap_amount: 50, delta_pnl: 150, losses_capped: 1, winners_stopped_out: 0, flipped_profitable: true
    });

    // When MAE stopouts are turned off, winner #1 is not stopped out at 3x
    const maeOff = simulateTrades(trades, { lockoutLosses: 0, stopCapMultiplier: 3, includeMaeStopouts: false });
    expect(maeOff.summary).toMatchObject({ simulated_pnl: 50, delta_pnl: 170, winners_stopped_out: 0, winner_stopout_cost: 0 });
  });

  test('a loser that breached the stop first takes the full cap, even if it recovered', () => {
    // Cap 20. The -5 trade was down 50 before it recovered to -5.
    const stock = { instrument_type: 'stock', entry_price: 100, quantity: 10 };
    const { pnl, mae, stop_cap_multiplier, ...expected } = contracts.stopped_loser_replay;
    const trades = rows(pnl).map((row, i) => ({ ...row, ...stock, mae: mae[i] }));
    const { summary } = simulateTrades(trades, { ...off, stopCapMultiplier: stop_cap_multiplier });
    expect(summary).toMatchObject({
      ...expected, losses_capped: 0, losers_stopped_out: 1, trades_affected: 1
    });
    expect(simulateTrades(trades, { ...off, stopCapMultiplier: 2, includeMaeStopouts: false }).summary.simulated_pnl).toBe(65);
  });

  test.each([
    // Closed at +24 net (+30 gross) after a gross peak of 80. Median loss 10, costs 6.
    ['fixed_target', 4, 40 - 6], ['partial_scale', 4, 0.5 * (40 - 6) + 0.5 * 24],
    ['trailing_stop', 25, 80 * 0.75 - 6], ['breakeven_stop', 1, 24]
  ])('%s exits pay commission and fees like the trade did', (exitStrategy, exitParam, expected) => {
    const stock = { instrument_type: 'stock', entry_price: 100, quantity: 10, commission: 4, fees: 2 };
    const trades = rows([24, -10, -10, -10, -10]).map((row, i) => ({ ...row, ...stock, mae: 0, mfe: i === 0 ? 80 : 0 }));
    const { summary } = simulateTrades(trades, { ...off, exitStrategy, exitParam });
    expect(summary.simulated_pnl).toBeCloseTo(expected - 40, 2);
  });

  test('a breakeven stop still costs commission and fees', () => {
    const stock = { instrument_type: 'stock', entry_price: 100, quantity: 10, commission: 4, fees: 2 };
    const trades = rows([-30, -10, -10, -10, 50]).map((row, i) => ({ ...row, ...stock, mae: 0, mfe: i === 0 ? 80 : 0 }));
    const { summary } = simulateTrades(trades, { ...off, exitStrategy: 'breakeven_stop', exitParam: 1 });
    expect(summary.simulated_pnl).toBe(-6 - 30 + 50);
  });

  test('percent caps use each entry size, skip missing notional and apply the same MAE rule throughout the sweep', () => {
    const trades = rows([-200, -200, 80, 40, -100]).map((trade, i) => ({
      ...trade, entry_price: 100, quantity: [10, 200, 10, 200, null][i], mae: [200, 200, 50, 50, 100][i]
    }));
    const options = { lockoutLosses: 0, stopCapMode: 'percent', stopCapMultiplier: 10 };
    const result = simulateTrades(trades, options);
    expect(result.rules).toMatchObject({ stop_cap_mode: 'percent', stop_cap_percent: 3, stop_cap_amount: null });
    const impact = {
      simulated_pnl: -320, delta_pnl: 60, losses_capped: 1, loss_cap_savings: 170,
      winners_stopped_out: 1, winner_stopout_cost: 110, losers_stopped_out: 0, loser_stopout_cost: 0, flipped_profitable: false
    };
    expect(result.summary).toMatchObject({ actual_pnl: -380, ...impact });
    expect(result.individual_rules.hard_stop_cap).toEqual({
      mode: 'percent', enabled_value: 3, cap_amount: null, ...impact
    });
    const sweep = result.stop_sweep;
    expect(sweep.mode).toBe('percent');
    expect(sweep.points.map(p => p.percent)).toEqual([1, 2, 3, 4, 5, 6, 8, 10]);
    expect(sweep.points[2]).toEqual({ percent: 3, multiplier: null, cap_amount: null, ...impact });
    expect(sweep.optimal_stop).toEqual(sweep.points[4]);
    expect(sweep.optimal_stop).not.toBe(sweep.points[4]);
    expect(sweep.optimal_stop).toMatchObject({ percent: 5, delta_pnl: 150, winners_stopped_out: 0 });
    const hindsight = simulateTrades(trades, { ...options, includeMaeStopouts: false });
    expect(hindsight.summary).toMatchObject({ simulated_pnl: -210, winners_stopped_out: 0 });
    expect(hindsight.stop_sweep.optimal_stop).toMatchObject({ percent: 1, delta_pnl: 190 });
    const disabled = simulateTrades(trades, { ...options, stopCapPercent: '0' });
    expect(disabled.summary).toMatchObject({ delta_pnl: 0, trades_affected: 0 });
    expect(disabled.individual_rules.hard_stop_cap).toEqual(result.individual_rules.hard_stop_cap);
  });

  test('percent stops still check winners with no median loss and respect instrument multipliers', () => {
    const trades = rows([10, 20, 30, 40, 50]).map(trade => ({ ...trade, entry_price: 10, quantity: 10, mae: 4 }));
    const options = { ...off, stopCapMode: 'percent', stopCapPercent: '2.5' };
    const winners = simulateTrades(trades, options);
    expect(winners.summary).toMatchObject({ median_loss: 0, winners_stopped_out: 5, simulated_pnl: -12.5 });
    expect(winners.stop_sweep.points[3]).toMatchObject({ percent: 4, winners_stopped_out: 0 });
    expect(winners.stop_sweep.optimal_stop).toBeNull();
    Object.assign(trades[0], { instrument_type: 'option', contract_size: 100, pnl: -500 });
    Object.assign(trades[1], { instrument_type: 'future', point_value: 50, pnl: -500 });
    expect(simulateTrades(trades, options).summary).toMatchObject({ losses_capped: 2, loss_cap_savings: 625 });
  });

  test.each([['0.1', 0.5], ['50', 25], ['invalid', 3], ['0', 0]])('normalizes percent setting %s', (input, expected) => {
    expect(simulateTrades([], { stopCapMode: 'percent', stopCapPercent: input }).rules.stop_cap_percent).toBe(expected);
  });

  test('omitted or unknown stop mode keeps the fixed sweep and ignores percentages', () => {
    const trades = rows([-5, -10, -20, -200, 100]);
    const result = simulateTrades(trades, { lockoutLosses: 0 });
    for (const stopCapMode of ['fixed', 'other']) {
      expect(simulateTrades(trades, { lockoutLosses: 0, stopCapMode, stopCapPercent: 12 })).toEqual(result);
    }
    expect(result.stop_sweep.mode).toBe('fixed');
    expect(result.stop_sweep.points.map(p => p.multiplier)).toEqual([1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]);
    expect(result.individual_rules.hard_stop_cap).toMatchObject({ mode: 'fixed', cap_amount: 45 });
  });

  test('a MAE-stopped winner counts as a realized loss toward daily loss lockout', () => {
    // On day 1: trade 1 loses (-10), trade 2 was a +80 winner with MAE=50 (>30 cap -> becomes -30 loss),
    // so trade 3 (+50) on the same day is skipped by a 2-loss daily lockout!
    const trades = [
      { id: 1, trade_date: '2026-04-01', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-01T10:00:00Z', exit_time: '2026-04-01T10:01:00Z' },
      { id: 2, trade_date: '2026-04-01', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: 80, mae: 50, entry_time: '2026-04-01T10:02:00Z', exit_time: '2026-04-01T10:03:00Z' },
      { id: 3, trade_date: '2026-04-01', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: 50, mae: 5, entry_time: '2026-04-01T10:04:00Z', exit_time: '2026-04-01T10:05:00Z' },
      { id: 4, trade_date: '2026-04-02', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-02T10:00:00Z', exit_time: '2026-04-02T10:01:00Z' },
      { id: 5, trade_date: '2026-04-02', symbol: 'A', instrument_type: 'stock', entry_price: 100, quantity: 10, pnl: -10, mae: 10, entry_time: '2026-04-02T10:02:00Z', exit_time: '2026-04-02T10:03:00Z' }
    ];
    const result = simulateTrades(trades, { lockoutLosses: 2, stopCapMultiplier: 3, includeMaeStopouts: true });
    expect(result.summary.winners_stopped_out).toBe(1);
    expect(result.summary.trades_removed).toBe(1);
    expect(result.summary.simulated_pnl).toBe(-60); // -10 -30 (day1) -10 -10 (day2)
  });

  test('removes one-offs first, keeps the original median and retains empty days', () => {
    const trades = rows([-20, -10, -200, 30, 90]);
    trades[0].symbol = 'B';
    trades[1].symbol = 'B';
    trades.push(...rows([-10], '2026-04-02', 'C'));
    const result = simulateTrades(trades, { excludeOneOffTickers: true, maxTradesPerDay: 2 });
    expect(result.summary).toMatchObject({ median_loss: 15, trades_removed: 4, losses_capped: 1, simulated_pnl: -15 });
    expect(result.simulated_equity_curve[1]).toEqual({ date: '2026-04-02', daily_pnl: 0, cumulative_pnl: -15, trades: 0 });
    expect(result.individual_rules.daily_loss_lockout.trades_removed).toBe(3);
    expect(result.individual_rules.daily_trade_cap.trades_removed).toBe(3);
    expect(result.individual_rules.exclude_one_off_tickers).toMatchObject({ trades_removed: 3, unique_one_off_symbols: 2 });
    expect(result.individual_rules.hard_stop_cap.delta_pnl).toBe(155);
  });

  test('returns null ratios for no losses, independent default rules and clamps query inputs', () => {
    const trades = rows([1, 2, 3, 4, 5, 6]);
    const result = simulateTrades(trades, off);
    expect(result.summary.actual_profit_factor).toBeNull();
    expect(result.rules.stop_cap_amount).toBeNull();
    expect(result.individual_rules.daily_trade_cap).toMatchObject({ enabled_value: 5, delta_pnl: -6 });
    expect(result.individual_rules.hard_stop_cap.enabled_value).toBe(3);
    expect(result.individual_rules.daily_loss_lockout.enabled_value).toBe(2);
    expect(simulateTrades(trades, { lockoutLosses: '9', stopCapMultiplier: '1', maxTradesPerDay: '29', excludeOneOffTickers: 'false' }).rules)
      .toMatchObject({ lockout_losses: 5, stop_cap_multiplier: 1.5, max_trades_per_day: 25, exclude_one_off_tickers: false });
    expect(simulateTrades(trades, { stopCapMultiplier: '15', includeMaeStopouts: 'false' }).rules)
      .toMatchObject({ stop_cap_multiplier: 10, include_mae_stopouts: false });
  });

  test('requires five closed trades', () => {
    expect(simulateTrades(rows([1, 2, 3, 4]))).toEqual({
      ready: false, profile: null, trade_count: 4, min_trades_required: 5, rules: expect.any(Object), summary: null,
      best_plan: null, exit_analysis: null, exit_comparison: null,
      actual_equity_curve: [], simulated_equity_curve: [], individual_rules: null, stop_sweep: null, diagnostics: null
    });
  });

  test('supports base schemas without the flag but never retries unrelated errors', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ timezone: 'UTC' }] })
      .mockRejectedValueOnce(Object.assign(new Error('column t.is_simulated does not exist'), { code: '42703' }))
      .mockResolvedValueOnce({ rows: [] });
    await Simulator.getDisciplineSimulator('me');
    const [sql, values] = db.query.mock.calls.at(-1);
    expect(sql).toContain("to_jsonb(t)->>'is_simulated'");
    expect(sql).toContain("broker = 'Sample'");
    expect(sql).toContain('t.user_id = $1');
    expect(values).toEqual(['me', 'UTC']);
    const missing = Object.assign(new Error('column t.broker does not exist'), { code: '42703' });
    db.query.mockResolvedValueOnce({ rows: [{ timezone: 'UTC' }] }).mockRejectedValueOnce(missing);
    await expect(Simulator.getDisciplineSimulator('me')).rejects.toBe(missing);
  });

  test('binds the date, account and time zone and excludes sample, simulated and open rows', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ timezone: 'America/Chicago' }] }).mockResolvedValueOnce({ rows: rows([1, 2, 3, 4, 5]) });
    const result = await Simulator.getDisciplineSimulator('me', { startDate: '2026-03-01', endDate: '2026-04-01', accounts: ['A'] });
    expect(result.diagnostics.session_windows.timezone).toBe('America/Chicago');
    expect(result.diagnostics.session_windows.windows[0].key).toBe('before_09');
    const [sql, values] = db.query.mock.calls.at(-1);
    expect(values).toEqual(['me', '2026-03-01', '2026-04-01', 'A', 'America/Chicago']);
    for (const predicate of ['AT TIME ZONE $5', "broker = 'Sample'", 'COALESCE(t.is_simulated, false) = false',
      't.exit_time IS NOT NULL', 't.pnl IS NOT NULL', 'trade_amount_usd(t.pnl', 't.side',
      't.expiration_date', 't.point_value', 't.contract_size', 't.underlying_asset', 'trade_amount_usd(t.post_exit_mfe']) expect(sql).toContain(predicate);
    expect(sql).not.toContain('t.option_type');
  });
});

describe('rules ported from the Analytics what-if card', () => {
  // Five closed trades in New York time: 09:35, 11:05, 12:10, 15:05 and 15:25.
  const ny = [
    { symbol: 'AAPL', entry: '2026-03-02T14:35:00Z', pnl: 200, tags: ['setup', 'sample'] },
    { symbol: 'MSFT', entry: '2026-03-02T16:05:00Z', pnl: 200, tags: ['setup'] },
    { symbol: 'NVDA', entry: '2026-03-02T17:10:00Z', pnl: -40, tags: ['fomo'] },
    { symbol: 'tsla ', entry: '2026-03-03T20:05:00Z', pnl: -150, tags: ['fomo'], review_type: 'adherence', review_adherence_score: 55 },
    { symbol: 'TSLA', entry: '2026-03-03T20:25:00Z', pnl: -450, tags: [], review_type: 'manual_grading', review_followed_plan: true }
  ].map((t, i) => ({
    id: i, trade_date: t.entry.slice(0, 10), symbol: t.symbol, pnl: t.pnl, tags: t.tags,
    entry_time: t.entry, exit_time: t.entry.replace(/:(\d\d):00Z$/, (_, m) => `:${m}:30Z`),
    review_type: t.review_type, review_adherence_score: t.review_adherence_score, review_followed_plan: t.review_followed_plan
  }));
  const run = (options = {}) => simulateTrades(ny, { timezone: 'America/New_York', ...off, ...options });

  test('all default off, so callers without options get the plain replay', () => {
    const { rules, summary } = run();
    expect(rules).toMatchObject({
      entry_cutoff_minute: 0, skip_tag: null, skip_broken_playbook: false, skip_worst_symbol: false, skip_worst_hour: false
    });
    expect(summary.trades_removed).toBe(0);
  });

  test('cuts entries at or after a time of day in the user time zone and offers half-hour steps', () => {
    const result = run({ entryCutoffMinute: '660' });
    expect(result.summary).toMatchObject({ trades_removed: 4, simulated_pnl: 200 });
    // First entry 09:35, last 15:25: 10:00 through 15:00, and 11:00 is the default.
    expect(result.individual_rules.entry_cutoff.values).toEqual(Array.from({ length: 11 }, (_, i) => 600 + i * 30));
    expect(run().individual_rules.entry_cutoff).toMatchObject({ enabled_value: 660, trades_removed: 4, delta_pnl: 440 });
    expect(run({ entryCutoffMinute: 15 * 60 + 10 }).summary.trades_removed).toBe(1);
    // A trade without an entry time is never cut.
    const noEntry = ny.map((row, i) => i === 4 ? { ...row, entry_time: null } : row);
    expect(simulateTrades(noEntry, { timezone: 'America/New_York', ...off, entryCutoffMinute: 600 }).summary.trades_removed).toBe(3);
  });

  test('skips the worst symbol and worst entry hour with the old card’s definition', () => {
    const { individual_rules: rules } = run();
    // Symbols are trimmed and upper-cased; NVDA loses on a single trade, so it does not qualify.
    expect(rules.skip_worst_symbol).toMatchObject({ symbol: 'TSLA', trade_count: 2, total_pnl: -600, delta_pnl: 600, trades_removed: 2 });
    expect(rules.skip_worst_hour).toMatchObject({ hour: 15, trade_count: 2, total_pnl: -600, delta_pnl: 600, trades_removed: 2 });
    expect(run({ skipWorstSymbol: 'true' }).summary).toMatchObject({ trades_removed: 2, simulated_pnl: 360 });
    expect(run({ skipWorstHour: true }).summary).toMatchObject({ trades_removed: 2, simulated_pnl: 360 });
    const winners = simulateTrades(ny.map(row => ({ ...row, pnl: Math.abs(row.pnl) })), { timezone: 'UTC' });
    expect(winners.individual_rules).toMatchObject({ skip_worst_symbol: null, skip_worst_hour: null });
  });

  test('skipped trades do not count toward the daily trade cap', () => {
    const symbols = ['TSLA', 'TSLA', 'AAPL', 'AAPL'];
    const trades = [...rows([-100, -100, 50, 5]).map((row, i) => ({ ...row, symbol: symbols[i] })), ...rows([1], '2026-04-02')];
    // The first AAPL trade is the day's first kept entry, so only the second one hits the cap.
    expect(simulateTrades(trades, { ...off, skipWorstSymbol: true, maxTradesPerDay: 1 }).summary)
      .toMatchObject({ trades_removed: 3, simulated_pnl: 51 });
  });

  test('skips one tag at a time and lists the most-used tags with their impact', () => {
    const { individual_rules: { skip_tag: tag } } = run();
    expect(tag.options).toEqual([
      { tag: 'fomo', trade_count: 2, delta_pnl: 190 },
      { tag: 'setup', trade_count: 2, delta_pnl: -400 }
    ]);
    expect(tag).toMatchObject({ enabled_value: 'fomo', delta_pnl: 190, trades_removed: 2 });
    expect(run({ skipTag: 'setup' }).summary.trades_removed).toBe(2);
    expect(run({ skipTag: 'sample' }).summary.trades_removed).toBe(0);
    // An active tag stays selectable after the range drops it below two trades.
    expect(run({ skipTag: 'rare' }).individual_rules.skip_tag.options.at(-1)).toEqual({ tag: 'rare', trade_count: 0, delta_pnl: 0 });
  });

  test('skips trades whose playbook review says the plan was broken', () => {
    const { individual_rules: rules } = run();
    expect(rules.skip_broken_playbook).toMatchObject({ reviewed_trades: 2, broken_trades: 1, score_threshold: 70, delta_pnl: 150 });
    expect(run({ skipBrokenPlaybook: 'true' }).summary.trades_removed).toBe(1);
    const unreviewed = simulateTrades(rows([1, 2, 3, 4, -5]), off);
    expect(unreviewed.individual_rules.skip_broken_playbook).toBeNull();
  });

  test('keeps hindsight picks and data-derived rules out of the best plan search', () => {
    const { best_plan: plan } = run();
    for (const key of ['skip_worst_symbol', 'skip_worst_hour', 'entry_cutoff_minute', 'skip_tag', 'skip_broken_playbook']) {
      expect(plan.rules[key]).toBeUndefined();
    }
  });

  test('loads tags and one playbook review per trade', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ timezone: 'UTC' }] }).mockResolvedValueOnce({ rows: [] });
    await Simulator.getDisciplineSimulator('me');
    const [sql] = db.query.mock.calls.at(-1);
    for (const part of ['t.tags', 'LEFT JOIN LATERAL', 'FROM trade_playbook_reviews r', 'LIMIT 1']) expect(sql).toContain(part);
  });
});

describe('baseline diagnostics', () => {
  test('partitions every post-loss entry by all losing tickers in the current streak', () => {
    const symbols = ['AAPL', 'NVDA', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'NVDA'];
    const trades = rows([-10, -20, -30, -10, 40, -5, 15]).map((row, i) => ({ ...row, symbol: symbols[i] }));
    const { tilt_spiral, post_loss_reentry } = computeDiagnostics(trades.reverse());
    // The NVDA win clears the streak, so the final NVDA entry is a switch from TSLA.
    expect(post_loss_reentry).toEqual({
      same_symbol: { trades: 2, win_rate: 50, avg_pnl: 5, total_pnl: 10 },
      different_symbol: { trades: 3, win_rate: 33.3, avg_pnl: -5, total_pnl: -15 },
      evidence: 'none'
    });
    expect(post_loss_reentry.same_symbol.trades + post_loss_reentry.different_symbol.trades)
      .toBe(tilt_spiral.after_one_loss.trades + tilt_spiral.after_two_plus_losses.trades);
  });

  test('clears losing tickers at session boundaries and on breakeven exits', () => {
    const trades = [...rows([-10]), ...rows([-20, 0, -5, 15], '2026-04-02', 'B')];
    trades[2].symbol = 'A';
    trades[3].symbol = 'C';
    expect(computeDiagnostics(trades).post_loss_reentry).toEqual({
      same_symbol: { trades: 0, win_rate: 0, avg_pnl: 0, total_pnl: 0 },
      different_symbol: { trades: 2, win_rate: 50, avg_pnl: 7.5, total_pnl: 15 },
      evidence: 'none'
    });
  });

  test('separates streaks from daily loss counts and measures tail concentration and ticker use', () => {
    const trades = rows([-10, -10, 20, -10, -100]);
    trades.push(...rows([10, -10], '2026-04-02', 'B'), ...rows([5], '2026-04-03', 'C'), ...rows([5], '2026-04-04', 'D'));
    const d = computeDiagnostics(trades);
    expect(d.tilt_spiral.fresh_day.trades).toBe(4);
    expect(d.tilt_spiral.after_one_loss.trades).toBe(2);
    expect(d.tilt_spiral.after_two_plus_losses).toEqual({ trades: 1, win_rate: 100, avg_pnl: 20, total_pnl: 20 });
    expect(d.tilt_spiral.after_win.trades).toBe(2);
    expect(d.tail_risk).toEqual({ worst_loss: 100, biggest_win: 20, worst_loss_to_best_win_ratio: 5,
      outlier_loss_count: 1, outlier_loss_trade_pct: 11.1, outlier_loss_share_pct: 71.4 });
    expect(d.ticker_focus).toEqual({ unique_symbols: 4, top_three_share_pct: 88.9, core_symbols_count: 1,
      core_trades: 5, core_win_rate: 20, core_pnl: -110, one_off_symbols_count: 3,
      one_off_trades: 4, one_off_win_rate: 75, one_off_pnl: 10 });
  });

  test('restricts the MFE funnel to sane losing stock positions', () => {
    const base = { ...rows([-20])[0], entry_price: 100, quantity: 1, instrument_type: 'stock' };
    const trades = [0, 1, 10, 20, 300, 301, null, -1].map(mfe => ({ ...base, mfe }));
    trades.push({ ...base, mfe: 30, instrument_type: 'option' }, { ...base, mfe: 30, pnl: 20 }, { ...base, mfe: 0, quantity: 0 });
    expect(computeDiagnostics(trades).green_to_red).toEqual({ available: true, losing_trades_analyzed: 5,
      went_green_count: 4, went_green_pct: 80, reached_half_loss_count: 3, reached_half_loss_pct: 60,
      reached_full_r_count: 2, reached_full_r_pct: 40 });
    expect(computeDiagnostics(trades.slice(1)).green_to_red.available).toBe(false);
  });

  test('grades the journal gap on how often winners and losers get a note', () => {
    const noted = (wins, winsNoted, losses, lossesNoted) => computeDiagnostics(sessions([
      ...Array(wins).fill(0).map((_, i) => ({ pnl: 10, has_notes: i < winsNoted })),
      ...Array(losses).fill(0).map((_, i) => ({ pnl: -10, has_notes: i < lossesNoted }))
    ].map(({ pnl }) => [pnl])).map((row, i) => ({ ...row, has_notes: i < wins ? i < winsNoted : i - wins < lossesNoted })))
      .journaling_balance;

    // 494 of 499 trades have a note, and the five without are all losers.
    expect(noted(290, 290, 209, 204)).toMatchObject({
      noted_trades: 494, unnoted_trades: 5, winning_trades: 290, winners_noted_pct: 100,
      losing_trades: 209, losers_noted: 204, losers_noted_pct: 97.6, note_gap_evidence: 'none'
    });
    // A ten-point gap on five-trade groups was enough before.
    expect(noted(5, 2, 5, 4).note_gap_evidence).toBe('none');
    expect(noted(15, 6, 15, 12)).toMatchObject({ winners_noted_pct: 40, losers_noted_pct: 80, note_gap_evidence: 'weak' });
    expect(noted(100, 40, 100, 80).note_gap_evidence).toBe('strong');
    // Large samples with a gap too small to matter.
    expect(noted(400, 300, 400, 324).note_gap_evidence).toBe('none');
    expect(noted(5, 2, 5, 4)).not.toHaveProperty('loss_note_bias');
  });

  test('grades same-ticker re-entries and the losing-streak win rate only on enough trades', () => {
    // Each session: a loss on A, a same-ticker re-entry that loses, then a switch to B that wins.
    const day = d => rows([-10, -9 - d % 3, 12 + d % 3], new Date(Date.UTC(2026, 0, 5 + d)).toISOString().slice(0, 10))
      .map((row, i) => ({ ...row, id: `${d}-${i}`, symbol: i === 2 ? 'B' : 'A' }));
    const run = count => computeDiagnostics(Array.from({ length: count }, (_, d) => day(d)).flat());

    expect(run(3).post_loss_reentry.evidence).toBe('none');
    expect(run(3).tilt_spiral.comparison).toEqual({ reference: 'fresh_day', evidence: 'none' });
    expect(run(12).post_loss_reentry).toMatchObject({ same_symbol: { trades: 12 }, different_symbol: { trades: 12 }, evidence: 'weak' });
    expect(run(30).post_loss_reentry.evidence).toBe('strong');
    expect(run(30).tilt_spiral.comparison).toEqual({ reference: 'fresh_day', evidence: 'strong' });
  });
});

describe('adaptive profile and replay', () => {
  test('normalizes instruments, uses 60% dominance and excludes invalid holds', () => {
    const trades = rows([5, -5, 0, 10, 20]).map((row, i) => ({
      ...row, instrument_type: [undefined, '', ' Stock ', 'Futures', 'crypto'][i],
      exit_time: i === 4 ? null : new Date(Date.parse(row.entry_time) + [5, 16, 20, 60][i] * 60000)
    }));
    expect(simulateTrades(trades).profile).toEqual({
      primary_instrument: 'stock', instrument_counts: { stock: 3, option: 0, future: 1, forex: 0, crypto: 1, other: 0 },
      dominant_symbol_share_pct: 100, hold_style: 'intraday', median_hold_minutes: 18, options_trade_count: 0, is_option_seller: false
    });
    trades[0].instrument_type = 'forex';
    trades[1].instrument_type = 'bond';
    expect(simulateTrades(trades.map(t => ({ ...t, exit_time: t.entry_time }))).profile).toMatchObject({
      primary_instrument: 'mixed', hold_style: null, median_hold_minutes: null,
      instrument_counts: { stock: 1, forex: 1, other: 1 }
    });
  });

  test.each([[0.5, 'scalper'], [5, 'intraday'], [60, 'day_swing'], [1440, 'multi_day_swing']])(
    'classifies %s minute holds as %s', (minutes, style) => {
      const trades = rows([1, 2, 3, 4, 5]).map(row => ({
        ...row, exit_time: new Date(Date.parse(row.entry_time) + minutes * 60000)
      }));
      expect(simulateTrades(trades).profile).toMatchObject({ hold_style: style, median_hold_minutes: minutes });
    }
  );

  test.each([
    { skipSameSymbolAfterLoss: ['true'], lockInBigWinMultiplier: ['3'] },
    { skipSameSymbolAfterLoss: { value: 'true' }, lockInBigWinMultiplier: { value: 3 } }
  ])('ignores non-scalar rule parameters %j', params => {
    const result = simulateTrades(rows([-10, 100, -10, 10, 10]), { ...off, ...params });
    expect(result.rules).toMatchObject({ skip_same_symbol_after_loss: false, lock_in_big_win_multiplier: 0, big_win_lock_amount: null });
    expect(result.summary.trades_removed).toBe(0);
  });

  test('a skipped winner cannot unblock a single ticker before the next day', () => {
    const trades = [...rows([10, -5, 50, 40, 30]), ...rows([5], '2026-04-02')];
    const result = simulateTrades(trades, { ...off, skipSameSymbolAfterLoss: true });
    expect(result.profile.dominant_symbol_share_pct).toBe(100);
    expect(result.diagnostics.post_loss_reentry.same_symbol).toMatchObject({ trades: 1, total_pnl: 50 });
    expect(result.individual_rules.skip_same_symbol_after_loss).toMatchObject({ trades_removed: 3, delta_pnl: -120 });
    expect(result.simulated_equity_curve).toEqual(simulateTrades(trades, { ...off, lockoutLosses: 1 }).simulated_equity_curve);
    trades[5].symbol = 'B';
    expect(simulateTrades(trades).profile.dominant_symbol_share_pct).toBe(83.3);
  });

  test('normalizes stock aliases and missing instruments for both MAE and MFE', () => {
    const trades = rows([10, 10, 10, -5, -5]).map((row, i) => ({
      ...row, instrument_type: i % 2 ? ' Stocks ' : null, entry_price: 100, quantity: 1, mae: 20, mfe: 30
    }));
    const result = simulateTrades(trades, { lockoutLosses: 0 });
    expect(result.summary).toMatchObject({ mae_covered_winners: 3, winners_stopped_out: 3 });
    expect(result.diagnostics.hold_asymmetry.mfe_capture_winners).toBe(3);
    expect(result.diagnostics.green_to_red.losing_trades_analyzed).toBe(2);
  });

  test('ignores skipped exits, clears on breakeven, and keeps the daily loss count separate', () => {
    const trades = rows([-5, -10, 100, 5, 0, -10, 10]).map((row, i) => ({
      ...row, symbol: ['A', 'B', 'A', 'B', 'C', 'A', 'C'][i]
    }));
    const baseline = simulateTrades(trades, off);
    expect(baseline.rules).toMatchObject({ skip_same_symbol_after_loss: false, lock_in_big_win_multiplier: 0, big_win_lock_amount: null });
    expect(baseline.summary.trades_removed).toBe(0);
    expect(baseline.individual_rules.skip_same_symbol_after_loss).toMatchObject({ enabled_value: true, trades_removed: 2, delta_pnl: -105 });
    const result = simulateTrades(trades, { ...off, skipSameSymbolAfterLoss: 'true', lockInBigWinMultiplier: 2, lockoutLosses: 3 });
    expect(result.summary).toMatchObject({ trades_removed: 3, simulated_pnl: -25 });
  });

  test('locks only on a taken, realized big win, resetting the next day', () => {
    const trades = [...rows([20, 10, -60, 10]), ...rows([10, -1], '2026-04-02')];
    trades[0].exit_time = '2026-04-01T10:01:45Z';
    const result = simulateTrades(trades, { ...off, lockInBigWinMultiplier: '2' });
    expect(result.rules.big_win_lock_amount).toBe(20);
    expect(result.individual_rules.lock_in_big_wins).toMatchObject({ enabled_value: 2, threshold_amount: 20, trades_removed: 2, delta_pnl: 50 });
    expect(result.simulated_equity_curve.map(day => day.daily_pnl)).toEqual([30, 9]);
    expect(simulateTrades(trades, { lockInBigWinMultiplier: '1' }).rules.lock_in_big_win_multiplier).toBe(1.5);
    expect(simulateTrades(trades, { lockInBigWinMultiplier: 11 }).rules.lock_in_big_win_multiplier).toBe(10);
    const noWins = simulateTrades(rows([-1, -2, 0, -4, -5]), { ...off, lockInBigWinMultiplier: 2 });
    expect(noWins.rules.big_win_lock_amount).toBeNull();
    expect(noWins.summary.trades_removed).toBe(0);
  });

  test('a stopped-out home run triggers symbol avoidance instead of a big-win lock', () => {
    const trades = rows([100, 10, 10, -5, -5]);
    Object.assign(trades[0], { instrument_type: 'stock', quantity: 1, entry_price: 100, mae: 30 });
    trades[2].symbol = 'B';
    const result = simulateTrades(trades, { lockoutLosses: 0, skipSameSymbolAfterLoss: true, lockInBigWinMultiplier: 2 });
    expect(result.summary).toMatchObject({ winners_stopped_out: 1, trades_removed: 2, simulated_pnl: -10 });
  });
});

describe('adaptive diagnostics', () => {
  test('uses the first close and the latest close independently even for overlapping entries', () => {
    const trades = [...rows([50, 10, -20, -5]), ...rows([-10, 10, 10], '2026-04-02')];
    trades[0].exit_time = '2026-04-01T10:02:15Z';
    expect(computeDiagnostics(trades).big_win_giveback).toMatchObject({
      big_win_threshold: 20,
      after_normal_win: { trades: 2, total_pnl: -10 }, after_big_win: { trades: 0 },
      after_green_start: { trades: 2, total_pnl: -25 }, after_red_start: { trades: 2, total_pnl: 20 }
    });
    trades[0].exit_time = '2026-04-01T10:02:45Z';
    expect(computeDiagnostics(trades).big_win_giveback.after_big_win).toMatchObject({ trades: 1, total_pnl: -5 });
  });

  test('sizes against the latest valid loss within a streak, including the ratio boundaries', () => {
    const trades = rows([-1, -2, -3, -4, -5, 10, 30]).map((row, i) => ({
      ...row, entry_price: [100, 75, 100.5, 100, null, 200, 600][i], quantity: i === 1 ? 2 : 1
    }));
    expect(computeDiagnostics(trades).post_loss_sizing).toMatchObject({
      sized_up: { trades: 1, total_pnl: -2 }, sized_down: { trades: 1, total_pnl: -3 }, same_size: { trades: 1, total_pnl: -4 }
    });
  });

  test('compares only the same normalized instrument and applies contract sizes and point values', () => {
    const positions = [
      { instrument_type: 'stock' },
      { instrument_type: 'option', contract_size: 10 },
      { instrument_type: 'Options' }, // default 100 vs 10
      { instrument_type: 'future', symbol: 'ES', point_value: '50' },
      { instrument_type: 'Futures', symbol: 'MES', point_value: '5' },
      { instrument_type: 'future', symbol: 'MESZ26' }, // fallback 5
      { instrument_type: 'future', symbol: 'UNKNOWN' },
      { instrument_type: 'future', symbol: 'ES' }
    ];
    const trades = rows(positions.map((_, i) => -i - 1)).map((row, i) => ({
      ...row, entry_price: 100, quantity: 1, ...positions[i]
    }));
    expect(computeDiagnostics(trades).post_loss_sizing).toMatchObject({
      sized_up: { trades: 1, total_pnl: -3 }, sized_down: { trades: 1, total_pnl: -5 }, same_size: { trades: 1, total_pnl: -6 }
    });
  });

  test.each([['UTC', 0], ['America/Chicago', 5], ['America/Los_Angeles', 7], ['America/New_York', 4]])(
    'uses neutral clock bands in %s with inclusive lower bounds', (zone, offset) => {
      const times = ['00:00', '08:59', '09:00', '09:15', '10:59', '11:00', '13:29', '13:30', '14:00', '15:59', '16:00'];
      const trades = rows([1, 1, 10, 10, 10, 1, 1, -5, -5, -5, 1]).map((row, i) => ({
        ...row, entry_time: new Date(Date.parse('2026-04-01T' + times[i] + ':00Z') + offset * 3600000)
      }));
      const { windows, best_window, worst_window, timezone } = computeDiagnostics(trades, { timezone: zone }).session_windows;
      expect(timezone).toBe(zone);
      expect(windows.map(w => [w.key, w.label, w.trades])).toEqual([
        ['before_09', 'Before 09:00', 2], ['h09_11', '09:00–11:00', 3], ['h11_1330', '11:00–13:30', 2],
        ['h1330_16', '13:30–16:00', 3], ['after_16', '16:00+', 1]
      ]);
      // Three trades in a window are not enough to call it the best or the worst.
      expect(windows.map(w => w.evidence)).toEqual(Array(5).fill('none'));
      expect(best_window).toBeNull();
      expect(worst_window).toBeNull();
    }
  );

  test('names a best or worst window only when it stands apart from the rest', () => {
    const at = (time, pnls) => pnls.map((pnl, i) => ({
      id: `${time}-${i}`, pnl: String(pnl), symbol: 'A', trade_date: '2026-01-05',
      entry_time: new Date(Date.UTC(2026, 0, 5 + i, ...time.split(':').map(Number))),
      exit_time: new Date(Date.UTC(2026, 0, 5 + i, ...time.split(':').map(Number), 30))
    }));
    const swing = (base, count) => Array.from({ length: count }, (_, i) => base + (i % 2 ? 2 : -2));
    const clear = computeDiagnostics([...at('09:30', swing(10, 30)), ...at('12:00', swing(0, 30)), ...at('14:00', swing(-10, 30))]).session_windows;
    expect(clear.best_window).toMatchObject({ key: 'h09_11', trades: 30, evidence: 'strong', vs_rest: 'higher' });
    expect(clear.worst_window).toMatchObject({ key: 'h1330_16', trades: 30, evidence: 'strong', vs_rest: 'lower' });
    expect(clear.best_window).not.toBe(clear.windows[0]);

    // The same spread of results in every window: one is still lowest, but not by more than chance.
    const noise = computeDiagnostics([...at('09:30', [1, ...swing(0, 29)]), ...at('12:00', swing(0, 30)), ...at('14:00', [-5, ...swing(0, 29)])]).session_windows;
    expect(noise.windows.map(w => w.total_pnl)).toEqual([-1, 0, -7]);
    expect(noise.windows.map(w => w.evidence)).toEqual(['none', 'none', 'none']);
    expect(noise.best_window).toBeNull();
    expect(noise.worst_window).toBeNull();
  });

  test('flags tied entry times and handles missing times or invalid zones', () => {
    const trade = rows([10])[0];
    expect(computeDiagnostics([trade, { ...trade, id: 2 }]).session_windows.has_tied_entries).toBe(true);
    expect(computeDiagnostics([{ pnl: 1 }], { timezone: 'bad/zone' }).session_windows)
      .toEqual({ timezone: 'UTC', has_tied_entries: false, windows: [], best_window: null, worst_window: null });
  });

  test('requires a losing fatigue cliff clearly below every earlier trade', () => {
    // Trades 1-5 make money every session and the sixth loses.
    const day = d => [10 + d % 3, 10 - d % 3, 9 + d % 2, 9 - d % 2, 8, -15 - d % 4];
    const fatigue = count => computeDiagnostics(sessions(Array.from({ length: count }, (_, d) => day(d)))).trade_fatigue;

    const { buckets, cliff_bucket } = fatigue(30);
    expect(buckets.map(b => [b.key, b.trades])).toEqual([['trades_1_2', 60], ['trades_3_5', 90], ['trades_6_10', 30]]);
    expect(cliff_bucket).toMatchObject({ key: 'trades_6_10', trades: 30, evidence: 'strong' });
    expect(cliff_bucket).not.toBe(buckets[2]);
    expect(fatigue(12).cliff_bucket).toMatchObject({ key: 'trades_6_10', evidence: 'weak' });
    // Three sessions used to be enough.
    expect(fatigue(3).cliff_bucket).toBeNull();
    // A later group that loses less than the earlier trades is not a cliff.
    expect(computeDiagnostics(sessions(Array.from({ length: 30 }, (_, d) => [-50 - d % 3, -50 + d % 3, -1, -2, -1])))
      .trade_fatigue.cliff_bucket).toBeNull();
    expect(computeDiagnostics(rows([-5, -5, -5, -5, -5])).trade_fatigue.cliff_bucket).toBeNull();
  });

  test('clamps capture and counts only another full realized gain above both MFE and realized P&L', () => {
    const trades = rows([10, 10, 10, 10, -5, -5, -5]).map((row, i) => ({
      ...row, instrument_type: 'stock', quantity: 1, entry_price: 100, mfe: [5, 20, 40, 301][i],
      post_exit_mfe: [20, 21, 30, null][i], exit_time: new Date(Date.parse(row.entry_time) + (i < 4 ? 12 : 30) * 60000)
    }));
    expect(simulateTrades(trades).diagnostics.hold_asymmetry).toEqual({
      available: true, median_win_minutes: 12, median_loss_minutes: 30, loss_to_win_ratio: 2.5,
      is_option_seller: false, mfe_capture_winners: 3, median_mfe_capture_pct: 50,
      post_exit_winners: 3, ran_2x_after_exit_count: 1, ran_2x_after_exit_pct: 33.3,
      hold_evidence: 'none', capture_evidence: 'none', runner_evidence: 'none'
    });
    expect(computeDiagnostics(trades.slice(0, 2)).hold_asymmetry).toMatchObject({
      available: false, loss_to_win_ratio: null, median_loss_minutes: null, median_mfe_capture_pct: null
    });
  });

  test('in-trade peaks and lower extended readings are not post-exit runners', () => {
    const trades = rows([100, 100, 100]).map((row, i) => ({
      ...row, entry_price: 100, quantity: 10, mfe: 300, post_exit_mfe: [300, 299, 399][i]
    }));
    expect(computeDiagnostics(trades).hold_asymmetry).toMatchObject({
      median_mfe_capture_pct: 33.3, post_exit_winners: 3, ran_2x_after_exit_count: 0
    });
    trades[2].post_exit_mfe = 400;
    expect(computeDiagnostics(trades).hold_asymmetry.ran_2x_after_exit_count).toBe(1);
  });

  test.each([
    ['stock', {}, 300], ['future', { point_value: '2', symbol: 'ES' }, 600],
    ['futures', { point_value: 0, underlying_asset: 'MES' }, 1500], ['future', { symbol: 'ESZ26' }, 15000]
  ])('applies the same notional bound to both excursions for %s %j', (instrument_type, fields, max) => {
    const base = { ...rows([10])[0], instrument_type, entry_price: 100, quantity: 1, ...fields };
    const pairs = [[max, max], [0, 0], [10, max + 1], [max + 1, max], [-1, 30], [10, -1], [null, 30], [10, null]];
    const trades = pairs.map(([mfe, post_exit_mfe]) => ({ ...base, mfe, post_exit_mfe }));
    trades.push({ ...base, quantity: 0, mfe: 10, post_exit_mfe: 20 }, { ...base, entry_price: -1, mfe: 10, post_exit_mfe: 20 });
    expect(computeDiagnostics(trades).hold_asymmetry).toMatchObject({
      mfe_capture_winners: 4, post_exit_winners: 2, ran_2x_after_exit_count: 0
    });
  });

  test('excludes unsupported instruments and unknown futures from otherwise valid stock metrics', () => {
    const trades = ['stock', 'stock', 'stock', 'option', 'crypto', 'forex', 'future'].map((instrument_type, i) => ({
      ...rows([10])[0], symbol: 'UNKNOWN', instrument_type, entry_price: 100, quantity: 1, mfe: i < 3 ? 20 : 100, post_exit_mfe: 120
    }));
    expect(computeDiagnostics(trades).hold_asymmetry).toMatchObject({
      mfe_capture_winners: 3, median_mfe_capture_pct: 50, post_exit_winners: 3, ran_2x_after_exit_count: 3
    });
  });

  test('grades hold, capture, runner, sizing and big-win findings on sample size and gap', () => {
    // Winners held about 12 minutes and losers about 35. Winners keep 40% of
    // their peak and run on after the exit. Each loss is followed by a larger losing entry.
    const day = d => rows([10, -5, -8 - d % 3], new Date(Date.UTC(2026, 0, 5 + d)).toISOString().slice(0, 10)).map((row, i) => {
      const entry = Date.parse(row.entry_time) + i * 3600000; // an hour apart, so each closes before the next opens
      return {
        ...row, id: `${d}-${i}`, instrument_type: 'stock', quantity: i === 2 ? 2 : 1, entry_price: 100,
        mfe: i === 0 ? 25 : null, post_exit_mfe: i === 0 ? 60 : null,
        entry_time: new Date(entry), exit_time: new Date(entry + (i === 0 ? 12 + d % 3 : 35 + d % 5) * 60000)
      };
    });
    const run = count => computeDiagnostics(Array.from({ length: count }, (_, d) => day(d)).flat());

    const few = run(3);
    expect(few.hold_asymmetry).toMatchObject({ available: true, hold_evidence: 'none', capture_evidence: 'none', runner_evidence: 'none' });
    expect(few.post_loss_sizing).toMatchObject({ sized_up: { trades: 3 }, sized_up_evidence: 'none', sized_up_vs_same: 'same' });
    expect(few.big_win_giveback).toMatchObject({ big_win_evidence: 'none', start_evidence: 'none' });

    const many = run(30);
    expect(many.hold_asymmetry).toMatchObject({
      loss_to_win_ratio: 2.85, median_mfe_capture_pct: 40, ran_2x_after_exit_pct: 100,
      hold_evidence: 'strong', capture_evidence: 'strong', runner_evidence: 'strong'
    });
    // Nothing was entered at the same size, so there is nothing to compare the larger entries with.
    expect(many.post_loss_sizing).toMatchObject({ sized_up: { trades: 30 }, same_size: { trades: 0 }, sized_up_evidence: 'none' });
  });

  test('compares sized-up entries with same-size ones on return, not on dollars', () => {
    // Each session: a loss, then one more entry at the same size (even days) or double size (odd days).
    const run = largerLoss => computeDiagnostics(Array.from({ length: 60 }, (_, d) => {
      const doubled = d % 2 === 1;
      const next = (doubled ? largerLoss : -2) + (d % 3 - 1) * (doubled ? 2 : 1);
      return rows([-5, next], new Date(Date.UTC(2026, 0, 5 + d)).toISOString().slice(0, 10)).map((row, i) => ({
        ...row, id: `${d}-${i}`, instrument_type: 'stock', entry_price: 100, quantity: i === 1 && doubled ? 2 : 1
      }));
    }).flat()).post_loss_sizing;

    // Twice the size and twice the loss is the same return: no finding.
    expect(run(-4)).toMatchObject({
      sized_up: { trades: 30, avg_pnl: -4 }, same_size: { trades: 30, avg_pnl: -2 }, sized_up_evidence: 'none', sized_up_vs_same: 'same'
    });
    expect(run(-16)).toMatchObject({ sized_up: { avg_pnl: -16 }, sized_up_evidence: 'strong', sized_up_vs_same: 'lower' });
    expect(run(8)).toMatchObject({ sized_up_evidence: 'strong', sized_up_vs_same: 'higher' });
  });

  test('distinguishes paired spread legs from a seller in a stock-primary account', () => {
    const options = rows(Array(10).fill(10)).map((row, i) => ({ ...row, instrument_type: 'option', side: i < 5 ? 'short' : 'long' }));
    expect(simulateTrades(options).profile.is_option_seller).toBe(false);
    options[5].side = 'short';
    expect(simulateTrades([...options, ...rows(Array(15).fill(-10))]).profile)
      .toMatchObject({ primary_instrument: 'stock', options_trade_count: 10, is_option_seller: true });
  });

  test('detects a seller at 60%, skips negative DTE by session date and holds by local midnight', () => {
    const trades = rows([10, 10, 10, 10, -10, -10, -10, -10, -10, -10]).map((row, i) => ({
      ...row, instrument_type: 'option', side: i < 6 ? 'short' : 'long', entry_price: 100, quantity: 1, mfe: 20, post_exit_mfe: 50,
      session_date: '2026-04-02', entry_time: '2026-04-02T03:00:00Z',
      exit_time: i === 0 ? '2026-04-02T03:30:00Z' : i === 1 ? '2026-04-02T04:00:00Z' : '2026-04-03T05:00:00Z',
      expiration_date: ['2026-04-01', '2026-04-02', '2026-04-03', '2026-04-09', '2026-04-10',
        '2026-05-02', '2026-05-03', null, 'bad', '2026-02-30'][i]
    }));
    const { profile, diagnostics } = simulateTrades(trades, { timezone: 'America/New_York' });
    expect(profile).toMatchObject({ primary_instrument: 'option', is_option_seller: true, options_trade_count: 10, hold_style: 'multi_day_swing' });
    expect(diagnostics.hold_asymmetry).toMatchObject({ is_option_seller: true, mfe_capture_winners: 0, median_mfe_capture_pct: null, post_exit_winners: 0 });
    expect(diagnostics.options_breakdown).toMatchObject({
      available: true, by_direction: { long: { trades: 4, total_pnl: -40 }, short: { trades: 6, total_pnl: 20 } },
      by_hold: { intraday: { trades: 1 }, overnight: { trades: 9 } },
      by_dte: [{ key: 'dte_0', trades: 1, total_pnl: 10 }, { key: 'dte_1_7', trades: 2 }, { key: 'dte_8_30', trades: 2 }, { key: 'dte_31_plus', trades: 1 }]
    });
    expect(simulateTrades(trades.slice(0, 9)).profile.is_option_seller).toBe(false);
    expect(computeDiagnostics(trades.slice(0, 4)).options_breakdown)
      .toEqual({ available: false, by_direction: null, by_dte: [], by_hold: null, overnight_evidence: 'none' });
  });
});

test('strategy filters entries before loss lockout and daily counts in user time', () => {
  const fixture = require('../../../tests/fixtures/trading-calculation-contracts.json').strategy_replay;
  const trades = rows(fixture.pnl).map((row, i) => ({ ...row, side: i === 1 ? 'short' : 'long' }));
  const options = {
    ...off, timezone: 'America/New_York', entry_side: 'long', entry_start: fixture.entry_start,
    entry_end: fixture.entry_end, lockoutLosses: 1, maxTradesPerDay: 3
  };
  expect(simulateTrades(trades, options).summary).toMatchObject({
    actual_pnl: fixture.actual_pnl, simulated_pnl: fixture.simulated_pnl, trades_removed: 3
  });
  expect(simulateTrades(trades, { ...options, maxTradesPerDay: 1 }).summary.simulated_pnl).toBe(30);
  expect(simulateTrades(trades, { ...options, entry_start: '22:00', entry_end: '06:01' }).summary.simulated_pnl).toBe(-50);
});

describe('paired stock exits', () => {
  const fixture = require('../../../tests/fixtures/trading-calculation-contracts.json').paired_exit_replay;
  const options = { ...off, ...fixture.rules };
  const trades = rows(fixture.pnl).map((row, i) => ({
    ...row, side: i % 2 ? 'short' : 'long', entry_price: 100, quantity: 10, commission: 1.5, fees: 0.5,
    mae: fixture.excursions[i][0], mfe: fixture.excursions[i][1]
  }));

  test('touches include equality, charge fees once and retain missing or untouched trades', () => {
    const result = simulateTrades(trades, options);
    expect(result.summary).toMatchObject({ actual_pnl: 15, simulated_pnl: fixture.stop_first, trades_affected: 3 });
    expect(result.exit_scenarios.stop_first).toMatchObject({ evaluated: 4, unscored: 1, both: 1, stops: 2, targets: 1 });
    expect(result.exit_scenarios.target_first).toMatchObject({ simulated_pnl: fixture.target_first, stops: 1, targets: 2 });
    expect(result.exit_scenarios.target_first_curve[0].cumulative_pnl).toBe(fixture.target_first);
  });

  test('each scenario recomputes lockouts after realized exits', () => {
    const result = simulateTrades(trades, { ...options, lockoutLosses: 1 });
    expect(result.exit_scenarios.stop_first).toMatchObject({ evaluated: 1, simulated_pnl: -12 });
    expect(result.exit_scenarios.target_first).toMatchObject({ evaluated: 3, simulated_pnl: 24 });
  });

  test('unscorable trades keep net results and can still trigger lockout', () => {
    const mixed = trades.map((trade, i) => ({
      ...trade, ...[{ multiple_fills: true }, { instrument_type: 'option' }, { quantity: 0 }, { pnl: -50, mfe: null }, {}][i]
    }));
    expect(simulateTrades(mixed, { ...options, lockoutLosses: 1 }).exit_scenarios.stop_first)
      .toMatchObject({ evaluated: 0, unscored: 4, simulated_pnl: -44 });
  });
});
