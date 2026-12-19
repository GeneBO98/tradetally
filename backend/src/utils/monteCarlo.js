/**
 * Monte Carlo simulation engine (pure, seeded, no I/O).
 *
 * Two simulations share one bootstrap core:
 *
 * 1. simulateEquity - resamples the trader's realized per-trade P&L (with
 *    replacement) into many alternative trade sequences of a fixed length.
 *    Reports the spread of outcomes, drawdown odds and risk of ruin.
 *
 * 2. simulatePropChallenge - resamples realized DAILY P&L into alternative
 *    evaluation runs and steps each run day by day against prop-firm rules
 *    (profit target, max daily loss, static/trailing drawdown, minimum and
 *    maximum trading days). The first terminal event wins: a run that breaks
 *    a rule before reaching the target fails even if it would have recovered.
 *
 * Assumptions (surfaced in the UI):
 * - Fixed-dollar sizing: each resampled trade/day keeps its historical dollar
 *   P&L (optionally multiplied by a size factor). No compounding.
 * - Independence: trades (or days) are drawn independently, so streakiness
 *   in the real history is not preserved.
 * - Daily-close granularity for prop rules: intraday drawdowns that recover
 *   before the close are invisible, which overstates pass odds for firms that
 *   enforce limits intraday.
 *
 * Determinism: the same inputs and seed always produce the same numbers, so
 * results do not jitter between page refreshes.
 */

const DEFAULT_SEED = 0x5eed1234;
const MAX_SIMULATIONS = 10000;
const MAX_EQUITY_HORIZON = 1000;
const MAX_CHALLENGE_DAYS = 500;
const BAND_POINTS = 60;
const DRAWDOWN_LEVELS = [0.1, 0.2, 0.3, 0.5];

// mulberry32: tiny, fast, good-enough PRNG for resampling
function createRng(seed = DEFAULT_SEED) {
  let state = (Number(seed) >>> 0) || DEFAULT_SEED;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampInt(value, min, max, fallback) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

// Linear-interpolated percentile of a SORTED numeric array (p in [0, 1])
function percentileSorted(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function summarizeDistribution(values, rounder = round2) {
  const sorted = Float64Array.from(values).sort();
  return {
    p5: rounder(percentileSorted(sorted, 0.05)),
    p25: rounder(percentileSorted(sorted, 0.25)),
    p50: rounder(percentileSorted(sorted, 0.5)),
    p75: rounder(percentileSorted(sorted, 0.75)),
    p95: rounder(percentileSorted(sorted, 0.95))
  };
}

function cleanSamples(samples) {
  const cleaned = [];
  for (const sample of samples || []) {
    if (typeof sample !== 'number' && !(typeof sample === 'string' && sample.trim())) continue;
    const value = Number(sample);
    if (Number.isFinite(value)) cleaned.push(value);
  }
  return cleaned;
}

// Step indices (1-based trade counts) at which equity bands are recorded
function bandCheckpoints(horizon) {
  const points = Math.min(horizon, BAND_POINTS);
  const steps = new Set([0]);
  for (let i = 1; i <= points; i++) {
    steps.add(Math.round((i / points) * horizon));
  }
  return Array.from(steps).sort((a, b) => a - b);
}

/**
 * Historical stats of the realized sample (not simulated).
 */
function describeSample(samples) {
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let total = 0;
  let best = -Infinity;
  let worst = Infinity;
  for (const value of samples) {
    total += value;
    best = Math.max(best, value);
    worst = Math.min(worst, value);
    if (value > 0) {
      wins++;
      grossWin += value;
    } else if (value < 0) {
      losses++;
      grossLoss -= value;
    }
  }
  return {
    count: samples.length,
    win_rate: samples.length ? round4(wins / samples.length) : 0,
    avg_win: wins ? round2(grossWin / wins) : 0,
    avg_loss: losses ? round2(-grossLoss / losses) : 0,
    expectancy: samples.length ? round2(total / samples.length) : 0,
    profit_factor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
    total_pnl: round2(total),
    best: samples.length ? round2(best) : 0,
    worst: samples.length ? round2(worst) : 0
  };
}

/**
 * Resample per-trade P&L into `simulations` equity paths of `horizon` trades.
 *
 * @param {Object} params
 * @param {number[]} params.samples - realized per-trade P&L (dollars)
 * @param {number} params.startingBalance - equity at trade 0 (> 0)
 * @param {number} [params.horizon=100] - trades per simulated path
 * @param {number} [params.simulations=5000]
 * @param {number} [params.ruinPct=0.5] - fraction of starting balance whose
 *   loss counts as ruin (0.5 = equity touches 50% of start)
 * @param {number} [params.seed]
 */
function simulateEquity({
  samples,
  startingBalance,
  horizon = 100,
  simulations = 5000,
  ruinPct = 0.5,
  sizeMultiplier = 1,
  seed = DEFAULT_SEED
}) {
  const size = normalizeSize(sizeMultiplier);
  const pool = cleanSamples(samples).map((value) => value * size);
  const start = Number(startingBalance);
  if (pool.length === 0) {
    throw Object.assign(new Error('No closed trades to simulate'), { statusCode: 422 });
  }
  if (!Number.isFinite(start) || start <= 0) {
    throw Object.assign(new Error('Starting balance must be greater than zero'), { statusCode: 400 });
  }

  const steps = clampInt(horizon, 1, MAX_EQUITY_HORIZON, 100);
  const runs = clampInt(simulations, 100, MAX_SIMULATIONS, 5000);
  const ruinFraction = Math.min(0.99, Math.max(0.01, Number(ruinPct) || 0.5));
  const ruinLevel = start * (1 - ruinFraction);
  const rng = createRng(seed);

  const checkpoints = bandCheckpoints(steps);
  const checkpointIndex = new Map(checkpoints.map((step, i) => [step, i]));
  const bandValues = checkpoints.map(() => new Float64Array(runs));

  const finalPnl = new Float64Array(runs);
  const maxDrawdownAmount = new Float64Array(runs);
  const maxDrawdownPct = new Float64Array(runs);
  const longestLosingStreak = new Float64Array(runs);
  let ruinCount = 0;
  let profitableCount = 0;
  const drawdownHits = DRAWDOWN_LEVELS.map(() => 0);

  for (let run = 0; run < runs; run++) {
    let equity = start;
    let peak = start;
    let worstDd = 0;
    let worstDdPct = 0;
    let ruined = false;
    let streak = 0;
    let worstStreak = 0;
    bandValues[0][run] = equity;

    for (let step = 1; step <= steps; step++) {
      const pnl = pool[Math.floor(rng() * pool.length)];
      equity += pnl;
      if (pnl < 0) {
        streak += 1;
        if (streak > worstStreak) worstStreak = streak;
      } else if (pnl > 0) {
        streak = 0;
      }
      if (equity > peak) peak = equity;
      const dd = peak - equity;
      if (dd > worstDd) worstDd = dd;
      const ddPct = peak > 0 ? dd / peak : 1;
      if (ddPct > worstDdPct) worstDdPct = ddPct;
      if (!ruined && equity <= ruinLevel) ruined = true;

      const bandSlot = checkpointIndex.get(step);
      if (bandSlot !== undefined) bandValues[bandSlot][run] = equity;
    }

    finalPnl[run] = equity - start;
    maxDrawdownAmount[run] = worstDd;
    maxDrawdownPct[run] = worstDdPct;
    longestLosingStreak[run] = worstStreak;
    if (ruined) ruinCount += 1;
    if (equity > start) profitableCount += 1;
    for (let i = 0; i < DRAWDOWN_LEVELS.length; i++) {
      if (worstDdPct >= DRAWDOWN_LEVELS[i]) drawdownHits[i] += 1;
    }
  }

  const bands = checkpoints.map((step, i) => {
    const sorted = bandValues[i].sort();
    return {
      trade: step,
      p5: round2(percentileSorted(sorted, 0.05)),
      p25: round2(percentileSorted(sorted, 0.25)),
      p50: round2(percentileSorted(sorted, 0.5)),
      p75: round2(percentileSorted(sorted, 0.75)),
      p95: round2(percentileSorted(sorted, 0.95))
    };
  });

  // Drawdown percentages are fractions; keep 4 decimals instead of cents
  const ddPctSummary = summarizeDistribution(maxDrawdownPct, round4);

  return {
    inputs: {
      starting_balance: round2(start),
      horizon: steps,
      simulations: runs,
      ruin_pct: round4(ruinFraction),
      ruin_level: round2(ruinLevel),
      size_multiplier: size,
      seed: Number(seed) >>> 0
    },
    sample: describeSample(pool),
    risk_of_ruin: round4(ruinCount / runs),
    probability_of_profit: round4(profitableCount / runs),
    final_pnl: summarizeDistribution(finalPnl),
    max_drawdown: summarizeDistribution(maxDrawdownAmount),
    max_drawdown_pct: ddPctSummary,
    // Streaks are whole trades; interpolated percentiles would read as 9.05
    longest_losing_streak: Object.fromEntries(
      Object.entries(summarizeDistribution(longestLosingStreak)).map(([key, value]) => [key, Math.round(value)])
    ),
    drawdown_probabilities: DRAWDOWN_LEVELS.map((level, i) => ({
      level,
      probability: round4(drawdownHits[i] / runs)
    })),
    bands
  };
}

function normalizeSize(value) {
  const size = Number(value);
  return Number.isFinite(size) && size > 0 ? Math.min(size, 100) : 1;
}

const DEFAULT_SIZE_LADDER = [0.5, 1, 2, 3, 5, 10];

/**
 * Risk of ruin across a ladder of position sizes. Each rung rescales every
 * historical trade by the multiplier (2 = twice the size on every trade) and
 * re-runs a smaller simulation with the same seed, so rungs are comparable.
 * This answers "how far can I size up before blowing up becomes likely",
 * which is the useful reading of risk of ruin for a profitable trader whose
 * current size makes ruin effectively impossible.
 */
function riskOfRuinBySize({
  samples,
  startingBalance,
  horizon = 100,
  ruinPct = 0.5,
  multipliers = DEFAULT_SIZE_LADDER,
  simulations = 2000,
  seed = DEFAULT_SEED
}) {
  const base = cleanSamples(samples);
  const start = Number(startingBalance);
  if (base.length === 0 || !Number.isFinite(start) || start <= 0) return [];
  const steps = clampInt(horizon, 1, MAX_EQUITY_HORIZON, 100);
  const runs = clampInt(simulations, 100, MAX_SIMULATIONS, 2000);
  const ruinFraction = Math.min(0.99, Math.max(0.01, Number(ruinPct) || 0.5));
  const ruinLevel = start * (1 - ruinFraction);

  return multipliers.map((multiplier) => {
    const size = normalizeSize(multiplier);
    const rng = createRng(seed);
    let ruined = 0;
    let profitable = 0;
    for (let run = 0; run < runs; run++) {
      let equity = start;
      let hit = false;
      for (let step = 0; step < steps; step++) {
        equity += base[Math.floor(rng() * base.length)] * size;
        if (!hit && equity <= ruinLevel) hit = true;
      }
      if (hit) ruined += 1;
      if (equity > start) profitable += 1;
    }
    return {
      multiplier: size,
      risk_of_ruin: round4(ruined / runs),
      probability_of_profit: round4(profitable / runs)
    };
  });
}

function normalizeRules(rules = {}) {
  const num = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };
  const accountSize = Number(rules.account_size);
  if (!Number.isFinite(accountSize) || accountSize <= 0) {
    throw Object.assign(new Error('Account size must be greater than zero'), { statusCode: 400 });
  }
  const profitTarget = num(rules.profit_target);
  const maxDailyLoss = num(rules.max_daily_loss);
  const maxDrawdown = num(rules.max_drawdown);
  if (!profitTarget) {
    throw Object.assign(new Error('A profit target is required to simulate a challenge'), { statusCode: 400 });
  }
  if (!maxDailyLoss && !maxDrawdown) {
    throw Object.assign(new Error('Set a max daily loss or a max drawdown'), { statusCode: 400 });
  }
  const minDays = rules.min_trading_days ? clampInt(rules.min_trading_days, 0, MAX_CHALLENGE_DAYS, 0) : 0;
  const maxDays = rules.max_trading_days
    ? clampInt(rules.max_trading_days, 1, MAX_CHALLENGE_DAYS, MAX_CHALLENGE_DAYS)
    : null;
  if (maxDays !== null && minDays > maxDays) {
    throw Object.assign(new Error('Minimum trading days cannot exceed maximum trading days'), { statusCode: 400 });
  }
  return {
    account_size: accountSize,
    profit_target: profitTarget,
    max_daily_loss: maxDailyLoss,
    max_drawdown: maxDrawdown,
    drawdown_mode: rules.drawdown_mode === 'trailing' ? 'trailing' : 'static',
    trailing_locks_at_start: rules.drawdown_mode === 'trailing' && rules.trailing_locks_at_start === true,
    min_trading_days: minDays,
    max_trading_days: maxDays
  };
}

/**
 * Step one evaluation run through a sequence of daily P&L values.
 * Pure; shared by the Monte Carlo and the historical-start replay.
 *
 * Within a day: the daily loss limit is checked first, then the drawdown
 * floor against the day's closing equity, then the profit target (which
 * also requires the minimum trading days). The first terminal event wins.
 *
 * @param {Object} rules - normalized rules
 * @param {(dayIndex: number) => number|undefined} nextDayPnl - returns the
 *   P&L for day i, or undefined when the sequence is exhausted
 * @param {number} dayLimit - hard cap on days stepped
 * @returns {{ outcome: 'passed'|'failed_daily_loss'|'failed_drawdown'|'timed_out'|'unresolved', days: number }}
 */
function runChallenge(rules, nextDayPnl, dayLimit) {
  const start = rules.account_size;
  let equity = start;
  let highWater = start;
  let floor = rules.max_drawdown ? start - rules.max_drawdown : null;

  for (let day = 1; day <= dayLimit; day++) {
    const pnl = nextDayPnl(day - 1);
    if (pnl === undefined) return { outcome: 'unresolved', days: day - 1 };

    if (rules.max_daily_loss && pnl < -rules.max_daily_loss) {
      return { outcome: 'failed_daily_loss', days: day };
    }

    equity += pnl;
    if (floor !== null) {
      if (rules.drawdown_mode === 'trailing') {
        if (equity > highWater) highWater = equity;
        floor = highWater - rules.max_drawdown;
        if (rules.trailing_locks_at_start && floor > start) floor = start;
      }
      if (equity < floor) {
        return { outcome: 'failed_drawdown', days: day };
      }
    }

    if (equity - start >= rules.profit_target && day >= rules.min_trading_days) {
      return { outcome: 'passed', days: day };
    }
  }

  return { outcome: rules.max_trading_days ? 'timed_out' : 'unresolved', days: dayLimit };
}

function outcomeShares(counts, total) {
  const share = (key) => (total > 0 ? round4((counts[key] || 0) / total) : 0);
  return {
    pass_probability: share('passed'),
    fail_daily_loss_probability: share('failed_daily_loss'),
    fail_drawdown_probability: share('failed_drawdown'),
    timed_out_probability: share('timed_out'),
    unresolved_probability: share('unresolved')
  };
}

/**
 * Monte Carlo prop-firm challenge plus a historical-start replay.
 *
 * @param {Object} params
 * @param {Array<{trade_date: string, daily_pnl: number}>|number[]} params.dailyPnls
 *   realized daily P&L, chronological
 * @param {Object} params.rules - challenge rules (see normalizeRules)
 * @param {number} [params.sizeMultiplier=1] - scales every day's P&L
 * @param {number} [params.simulations=5000]
 * @param {number} [params.seed]
 */
function simulatePropChallenge({
  dailyPnls,
  rules,
  sizeMultiplier = 1,
  simulations = 5000,
  seed = DEFAULT_SEED
}) {
  const normalized = normalizeRules(rules);
  const multiplier = Number(sizeMultiplier);
  const scale = Number.isFinite(multiplier) && multiplier > 0 ? Math.min(multiplier, 100) : 1;
  const days = cleanSamples((dailyPnls || []).map((row) =>
    (row && typeof row === 'object' ? row.daily_pnl : row)
  )).map((value) => value * scale);

  if (days.length === 0) {
    throw Object.assign(new Error('No trading days to simulate'), { statusCode: 422 });
  }

  const runs = clampInt(simulations, 100, MAX_SIMULATIONS, 5000);
  const dayLimit = normalized.max_trading_days || MAX_CHALLENGE_DAYS;
  const rng = createRng(seed);

  const counts = {};
  const passDays = [];
  const failDays = [];
  for (let run = 0; run < runs; run++) {
    const result = runChallenge(normalized, () => days[Math.floor(rng() * days.length)], dayLimit);
    counts[result.outcome] = (counts[result.outcome] || 0) + 1;
    if (result.outcome === 'passed') passDays.push(result.days);
    else if (result.outcome.startsWith('failed')) failDays.push(result.days);
  }

  // Historical replay: start the challenge on each real trading day and walk
  // the actual subsequent sequence. Runs that reach the end of the history
  // without a terminal event are 'unresolved' and excluded from the rate.
  const historicalCounts = {};
  const historicalPassDays = [];
  for (let startIndex = 0; startIndex < days.length; startIndex++) {
    const result = runChallenge(
      normalized,
      (offset) => days[startIndex + offset],
      dayLimit
    );
    historicalCounts[result.outcome] = (historicalCounts[result.outcome] || 0) + 1;
    if (result.outcome === 'passed') historicalPassDays.push(result.days);
  }
  const historicalResolved = days.length - (historicalCounts.unresolved || 0);

  const daysSummary = (values) => (values.length
    ? {
      p25: Math.round(percentileSorted(Float64Array.from(values).sort(), 0.25)),
      p50: Math.round(percentileSorted(Float64Array.from(values).sort(), 0.5)),
      p75: Math.round(percentileSorted(Float64Array.from(values).sort(), 0.75))
    }
    : null);

  return {
    rules: normalized,
    inputs: {
      size_multiplier: scale,
      simulations: runs,
      seed: Number(seed) >>> 0
    },
    sample: describeSample(days),
    monte_carlo: {
      ...outcomeShares(counts, runs),
      days_to_pass: daysSummary(passDays),
      days_to_fail: daysSummary(failDays)
    },
    historical: {
      start_days: days.length,
      resolved_starts: historicalResolved,
      ...outcomeShares(
        { ...historicalCounts, unresolved: 0 },
        historicalResolved
      ),
      days_to_pass: daysSummary(historicalPassDays)
    }
  };
}

module.exports = {
  createRng,
  percentileSorted,
  simulateEquity,
  riskOfRuinBySize,
  simulatePropChallenge,
  runChallenge,
  normalizeRules,
  describeSample,
  MAX_SIMULATIONS,
  MAX_EQUITY_HORIZON,
  MAX_CHALLENGE_DAYS
};
