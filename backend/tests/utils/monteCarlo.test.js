const {
  createRng,
  percentileSorted,
  simulateEquity,
  riskOfRuinBySize,
  simulatePropChallenge,
  runChallenge,
  normalizeRules
} = require('../../src/utils/monteCarlo');

function sequence(values) {
  return (i) => values[i];
}

describe('monteCarlo engine', () => {
  describe('createRng', () => {
    it('is deterministic for a seed and stays in [0, 1)', () => {
      const a = createRng(42);
      const b = createRng(42);
      for (let i = 0; i < 1000; i++) {
        const value = a();
        expect(value).toBe(b());
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
      }
    });

    it('differs across seeds', () => {
      expect(createRng(1)()).not.toBe(createRng(2)());
    });
  });

  describe('percentileSorted', () => {
    it('interpolates linearly', () => {
      const sorted = [0, 10, 20, 30, 40];
      expect(percentileSorted(sorted, 0)).toBe(0);
      expect(percentileSorted(sorted, 0.5)).toBe(20);
      expect(percentileSorted(sorted, 1)).toBe(40);
      expect(percentileSorted(sorted, 0.125)).toBe(5);
    });
  });

  describe('simulateEquity', () => {
    it('returns identical results for identical inputs and seed', () => {
      const params = { samples: [100, -50, 200, -75, 30], startingBalance: 10000, horizon: 50, simulations: 500, seed: 7 };
      expect(simulateEquity(params)).toEqual(simulateEquity(params));
    });

    it('never ruins and always profits when every trade wins', () => {
      const result = simulateEquity({ samples: [10, 20, 30], startingBalance: 1000, horizon: 20, simulations: 200 });
      expect(result.risk_of_ruin).toBe(0);
      expect(result.probability_of_profit).toBe(1);
      expect(result.max_drawdown.p95).toBe(0);
      expect(result.final_pnl.p5).toBeGreaterThanOrEqual(200);
      expect(result.final_pnl.p95).toBeLessThanOrEqual(600);
    });

    it('always ruins when every trade loses enough to cross the threshold', () => {
      // 10 trades x -100 from 1000 = -1000 total; ruin at 50% = equity <= 500
      const result = simulateEquity({ samples: [-100], startingBalance: 1000, horizon: 10, simulations: 100, ruinPct: 0.5 });
      expect(result.risk_of_ruin).toBe(1);
      expect(result.probability_of_profit).toBe(0);
      expect(result.final_pnl.p50).toBe(-1000);
      expect(result.max_drawdown.p50).toBe(1000);
      expect(result.longest_losing_streak.p50).toBe(10);
      expect(result.inputs.ruin_level).toBe(500);
    });

    it('produces monotone percentile bands starting at the balance', () => {
      const result = simulateEquity({ samples: [120, -100, 80, -60], startingBalance: 5000, horizon: 200, simulations: 1000 });
      expect(result.bands[0]).toMatchObject({ trade: 0, p5: 5000, p50: 5000, p95: 5000 });
      expect(result.bands[result.bands.length - 1].trade).toBe(200);
      for (const band of result.bands) {
        expect(band.p5).toBeLessThanOrEqual(band.p25);
        expect(band.p25).toBeLessThanOrEqual(band.p50);
        expect(band.p50).toBeLessThanOrEqual(band.p75);
        expect(band.p75).toBeLessThanOrEqual(band.p95);
      }
      const probs = result.drawdown_probabilities.map((d) => d.probability);
      for (let i = 1; i < probs.length; i++) {
        expect(probs[i]).toBeLessThanOrEqual(probs[i - 1]);
      }
    });

    it('keeps real breakevens while excluding missing outcomes from the sampling pool', () => {
      const result = simulateEquity({
        samples: [null, undefined, '', '  ', false, '0', 100, -40], startingBalance: 1000, simulations: 100
      });
      expect(result.sample).toMatchObject({ count: 3, win_rate: 0.3333, expectancy: 20, total_pnl: 60 });
    });

    it('describes the realized sample', () => {
      const result = simulateEquity({ samples: [100, -50, 100, -50], startingBalance: 1000, horizon: 5, simulations: 100 });
      expect(result.sample).toEqual({
        count: 4,
        win_rate: 0.5,
        avg_win: 100,
        avg_loss: -50,
        expectancy: 25,
        profit_factor: 2,
        total_pnl: 100,
        best: 100,
        worst: -50
      });
    });

    it('rejects empty samples and non-positive balances', () => {
      expect(() => simulateEquity({ samples: [], startingBalance: 1000 })).toThrow(/No closed trades/);
      expect(() => simulateEquity({ samples: [1], startingBalance: 0 })).toThrow(/Starting balance/);
    });

    it('clamps horizon and simulation counts', () => {
      const result = simulateEquity({ samples: [1, -1], startingBalance: 100, horizon: 99999, simulations: 5 });
      expect(result.inputs.horizon).toBe(1000);
      expect(result.inputs.simulations).toBe(100);
    });
  });

  describe('position sizing', () => {
    it('scales every trade by the size multiplier', () => {
      const result = simulateEquity({ samples: [-100], startingBalance: 1000, horizon: 3, simulations: 100, sizeMultiplier: 2 });
      expect(result.final_pnl.p50).toBe(-600);
      expect(result.inputs.size_multiplier).toBe(2);
    });

    it('risk of ruin rises with size and is 0 at a size that cannot reach the ruin level', () => {
      // Small edge, small size vs a 10k account: 1x can never lose 5k in 50 trades of at most -60
      const ladder = riskOfRuinBySize({
        samples: [50, -60, 40, -60, 70],
        startingBalance: 10000,
        horizon: 50,
        ruinPct: 0.5,
        multipliers: [1, 5, 20],
        simulations: 1000
      });
      expect(ladder.map((r) => r.multiplier)).toEqual([1, 5, 20]);
      expect(ladder[0].risk_of_ruin).toBe(0);
      expect(ladder[2].risk_of_ruin).toBeGreaterThan(ladder[1].risk_of_ruin);
      expect(ladder[2].risk_of_ruin).toBeGreaterThan(0);
    });

    it('returns an empty ladder without samples', () => {
      expect(riskOfRuinBySize({ samples: [], startingBalance: 1000 })).toEqual([]);
    });
  });

  describe('runChallenge', () => {
    const base = normalizeRules({
      account_size: 50000,
      profit_target: 3000,
      max_daily_loss: 1000,
      max_drawdown: 2000,
      drawdown_mode: 'static'
    });

    it('passes when the target is reached before any breach', () => {
      expect(runChallenge(base, sequence([1500, 1500]), 100)).toEqual({ outcome: 'passed', days: 2 });
    });

    it('fails on the daily loss limit first, even if the target comes later', () => {
      expect(runChallenge(base, sequence([-1200, 5000]), 100)).toEqual({ outcome: 'failed_daily_loss', days: 1 });
    });

    it('a day exactly at the daily loss limit is not a breach', () => {
      expect(runChallenge(base, sequence([-1000, 4000]), 100).outcome).toBe('passed');
    });

    it('fails on the static drawdown floor', () => {
      // -900 x 3 = -2700 < -2000 floor on day 3
      expect(runChallenge(base, sequence([-900, -900, -900]), 100)).toEqual({ outcome: 'failed_drawdown', days: 3 });
    });

    it('trailing floor ratchets with the high-water close', () => {
      const trailing = normalizeRules({ ...base, drawdown_mode: 'trailing', max_daily_loss: null, profit_target: 10000 });
      // up 2500 -> floor 50500; then -900 x 3 -> 49800 < 50500 on day 4
      expect(runChallenge(trailing, sequence([2500, -900, -900, -900]), 100)).toEqual({ outcome: 'failed_drawdown', days: 4 });
    });

    it('trailing floor can lock at the starting balance', () => {
      const locked = normalizeRules({
        ...base,
        drawdown_mode: 'trailing',
        trailing_locks_at_start: true,
        max_daily_loss: null,
        profit_target: 10000
      });
      // up 2500 -> floor would be 50500 but locks at 50000; -900 x 2 -> 50700 stays above
      expect(runChallenge(locked, sequence([2500, -900, -900]), 3)).toEqual({ outcome: 'unresolved', days: 3 });
      // a third loss -> 49800 < 50000
      expect(runChallenge(locked, sequence([2500, -900, -900, -900]), 100)).toEqual({ outcome: 'failed_drawdown', days: 4 });
    });

    it('requires the minimum trading days before passing', () => {
      const minDays = normalizeRules({ ...base, min_trading_days: 3 });
      expect(runChallenge(minDays, sequence([4000, 10, 10]), 100)).toEqual({ outcome: 'passed', days: 3 });
    });

    it('times out at the maximum trading days', () => {
      const capped = normalizeRules({ ...base, max_trading_days: 2 });
      expect(runChallenge(capped, sequence([100, 100, 100]), 2)).toEqual({ outcome: 'timed_out', days: 2 });
    });

    it('reports unresolved when the sequence runs out', () => {
      expect(runChallenge(base, sequence([100]), 100)).toEqual({ outcome: 'unresolved', days: 1 });
    });
  });

  describe('normalizeRules', () => {
    it('requires a target and at least one loss rule', () => {
      expect(() => normalizeRules({ account_size: 50000, max_drawdown: 2000 })).toThrow(/profit target/);
      expect(() => normalizeRules({ account_size: 50000, profit_target: 3000 })).toThrow(/max daily loss or a max drawdown/);
      expect(() => normalizeRules({ account_size: 0, profit_target: 3000, max_drawdown: 1 })).toThrow(/Account size/);
    });

    it('rejects min days above max days', () => {
      expect(() => normalizeRules({
        account_size: 50000, profit_target: 3000, max_drawdown: 2000, min_trading_days: 10, max_trading_days: 5
      })).toThrow(/Minimum trading days/);
    });
  });

  describe('simulatePropChallenge', () => {
    const rules = { account_size: 50000, profit_target: 3000, max_daily_loss: 1000, max_drawdown: 2000 };

    it('always passes with only winning days and reports pass timing', () => {
      const result = simulatePropChallenge({ dailyPnls: [500, 600, 700], rules, simulations: 200 });
      expect(result.monte_carlo.pass_probability).toBe(1);
      expect(result.monte_carlo.days_to_pass.p50).toBeGreaterThanOrEqual(5);
      expect(result.monte_carlo.days_to_pass.p50).toBeLessThanOrEqual(6);
      expect(result.monte_carlo.days_to_fail).toBeNull();
    });

    it('always fails the daily loss rule with only big losing days', () => {
      const result = simulatePropChallenge({ dailyPnls: [{ trade_date: '2026-01-02', daily_pnl: -1500 }], rules, simulations: 200 });
      expect(result.monte_carlo.fail_daily_loss_probability).toBe(1);
      expect(result.monte_carlo.pass_probability).toBe(0);
    });

    it('applies the size multiplier to each day', () => {
      // 600/day passes; doubled to 1200 still passes faster
      const normal = simulatePropChallenge({ dailyPnls: [600], rules, simulations: 100 });
      const doubled = simulatePropChallenge({ dailyPnls: [600], rules, simulations: 100, sizeMultiplier: 2 });
      expect(normal.monte_carlo.days_to_pass.p50).toBe(5);
      expect(doubled.monte_carlo.days_to_pass.p50).toBe(3);
      // -600 doubled breaches the 1000 daily loss limit
      const losing = simulatePropChallenge({ dailyPnls: [-600], rules, simulations: 100, sizeMultiplier: 2 });
      expect(losing.monte_carlo.fail_daily_loss_probability).toBe(1);
    });

    it('historical replay excludes starts that never resolve', () => {
      // Starting on day 0: +1500, +1500 -> pass on day 2. Starting on day 1: +1500 then end -> unresolved.
      const result = simulatePropChallenge({ dailyPnls: [1500, 1500], rules, simulations: 100 });
      expect(result.historical.start_days).toBe(2);
      expect(result.historical.resolved_starts).toBe(1);
      expect(result.historical.pass_probability).toBe(1);
      expect(result.historical.days_to_pass.p50).toBe(2);
    });

    it('is deterministic for the same seed', () => {
      const params = { dailyPnls: [800, -700, 400, -300, 1200, -900], rules, simulations: 1000, seed: 11 };
      expect(simulatePropChallenge(params)).toEqual(simulatePropChallenge(params));
    });

    it('outcome probabilities sum to 1', () => {
      const result = simulatePropChallenge({
        dailyPnls: [800, -700, 400, -300, 1200, -1100, 50],
        rules: { ...rules, max_trading_days: 30 },
        simulations: 2000
      });
      const mc = result.monte_carlo;
      const sum = mc.pass_probability + mc.fail_daily_loss_probability + mc.fail_drawdown_probability
        + mc.timed_out_probability + mc.unresolved_probability;
      expect(sum).toBeCloseTo(1, 3);
      expect(mc.unresolved_probability).toBe(0);
    });
  });
});
