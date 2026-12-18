const { realTrades, queryRealTrades } = require('../utils/realTradeQuery');
const TradeQueries = require('./tradeQueries');
const { fxUsd } = require('../utils/tradeFx');
const { getDateInTimezone, getUserTimezone } = require('../utils/timezone');

const MIN_TRADES = 5;
const round = n => Math.round(n * 100) / 100;
const percent = (n, total) => total ? Math.round(n / total * 1000) / 10 : 0;
const ratio = (n, total) => total ? round(n / total) : null;

function limit(value, fallback, min, max, integer = true) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.min(max, Math.max(min, integer ? Math.trunc(n) : n));
}

function rulesFor(options, median) {
  const multiplier = limit(options.stopCapMultiplier, 3, 1.5, 5, false);
  return {
    lockout_losses: limit(options.lockoutLosses, 2, 1, 5),
    stop_cap_multiplier: multiplier,
    exclude_one_off_tickers: [true, 'true', 1, '1'].includes(options.excludeOneOffTickers),
    max_one_off_count: limit(options.maxOneOffCount, 2, 1, 2) || 2,
    max_trades_per_day: limit(options.maxTradesPerDay, 0, 1, 25),
    stop_cap_amount: multiplier && median ? round(multiplier * median) : null
  };
}

// Build the baseline once. Entry order controls daily volume, but a loss cannot
// trigger a lockout (or a streak) until the position has actually closed.
function prepare(trades, timezone = 'UTC') {
  const symbols = new Map();
  const sessions = new Map();
  const losses = [];
  for (const [index, row] of trades.entries()) {
    const pnl = Number(row.pnl);
    const entry = row.entry_time ?? row.exit_time;
    const date = row.session_date ?? row.trade_date ?? getDateInTimezone(entry, timezone, false);
    const opened = entry == null ? index : new Date(entry).getTime();
    const closed = row.exit_time == null ? opened : Math.max(opened, new Date(row.exit_time).getTime());
    const trade = { row, pnl, opened, closed };
    if (!sessions.has(date)) sessions.set(date, []);
    sessions.get(date).push({ time: opened, trade, exit: false }, { time: closed, trade, exit: true });
    symbols.set(row.symbol, (symbols.get(row.symbol) || 0) + 1);
    if (pnl < 0) losses.push(-pnl);
  }
  const days = [...sessions.keys()].sort().map(date => {
    const events = sessions.get(date);
    events.sort((a, b) => a.time - b.time || a.trade.opened - b.trade.opened ||
      a.trade.closed - b.trade.closed || String(a.trade.row.id).localeCompare(String(b.trade.row.id)) ||
      a.exit - b.exit);
    return { date, events };
  });
  losses.sort((a, b) => a - b);
  const mid = Math.floor(losses.length / 2);
  const median = !losses.length ? 0 : losses.length % 2 ? losses[mid] : (losses[mid - 1] + losses[mid]) / 2;
  return { days, symbols, median };
}

function stats() {
  return { trades: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, net: 0 };
}

function record(s, pnl) {
  s.trades++;
  s.net += pnl;
  if (pnl > 0) {
    s.wins++;
    s.grossWin += pnl;
  } else if (pnl < 0) {
    s.losses++;
    s.grossLoss -= pnl;
  }
}

function bucket(s) {
  return {
    trades: s.trades, win_rate: percent(s.wins, s.trades),
    avg_pnl: s.trades ? round(s.net / s.trades) : 0, total_pnl: round(s.net)
  };
}

function replay({ days, symbols }, rules = {}, cap = null, withCurve = false) {
  const totals = stats();
  const curve = [];
  let capped = 0;
  for (const { date, events } of days) {
    const pendingLosses = new Set();
    let losses = 0;
    let count = 0;
    let daily = 0;
    for (const { trade, exit } of events) {
      if (exit) {
        if (pendingLosses.delete(trade)) losses++;
        continue;
      }
      if (rules.exclude_one_off_tickers && symbols.get(trade.row.symbol) <= rules.max_one_off_count) continue;
      if (rules.max_trades_per_day && count >= rules.max_trades_per_day) continue;
      if (rules.lockout_losses && losses >= rules.lockout_losses) continue;
      count++;
      if (trade.pnl < 0) pendingLosses.add(trade);
      const pnl = cap !== null ? Math.max(-cap, trade.pnl) : trade.pnl;
      if (pnl !== trade.pnl) capped++;
      daily += pnl;
      record(totals, pnl);
    }
    if (withCurve) curve.push({ date, daily_pnl: round(daily), cumulative_pnl: round(totals.net), trades: count });
  }
  return { ...totals, net: round(totals.net), capped, curve };
}

function computeDiagnostics(trades, options = {}) {
  return diagnostics(prepare(trades, options.timezone));
}

function diagnostics({ days, symbols, median }) {
  const tilt = { fresh_day: stats(), after_win: stats(), after_one_loss: stats(), after_two_plus_losses: stats() };
  const core = stats(), oneOff = stats(), noted = stats(), unnoted = stats();
  let worst = 0, best = 0, grossLoss = 0, outliers = 0, outlierLoss = 0;
  let analyzed = 0, green = 0, half = 0, full = 0;
  for (const { events } of days) {
    let streak = 0;
    let previousWin = false;
    for (const { trade: { pnl, row }, exit } of events) {
      if (exit) {
        streak = pnl < 0 ? streak + 1 : 0;
        previousWin = pnl > 0;
        continue;
      }
      const prior = streak >= 2 ? tilt.after_two_plus_losses : streak === 1 ? tilt.after_one_loss
        : previousWin ? tilt.after_win : tilt.fresh_day;
      record(prior, pnl);
      record(row.has_notes ? noted : unnoted, pnl);
      if (symbols.get(row.symbol) >= 5) record(core, pnl);
      if (symbols.get(row.symbol) <= 2) record(oneOff, pnl);
      best = Math.max(best, pnl);
      if (pnl >= 0) continue;
      worst = Math.max(worst, -pnl);
      grossLoss -= pnl;
      if (-pnl > 3 * median) {
        outliers++;
        outlierLoss -= pnl;
      }
      const mfe = Number(row.mfe);
      if (row.instrument_type === 'stock' && row.mfe != null && Number.isFinite(mfe) && mfe >= 0 &&
          row.entry_price > 0 && row.quantity > 0 && mfe <= row.entry_price * row.quantity * 3) {
        analyzed++;
        if (mfe > 0) green++;
        if (mfe >= -pnl / 2) half++;
        if (mfe >= -pnl) full++;
      }
    }
  }
  const counts = [...symbols.values()].sort((a, b) => b - a);
  const total = noted.trades + unnoted.trades;
  const notedRate = percent(noted.wins, noted.trades);
  const unnotedRate = percent(unnoted.wins, unnoted.trades);
  return {
    tilt_spiral: Object.fromEntries(Object.entries(tilt).map(([key, value]) => [key, bucket(value)])),
    ticker_focus: {
      unique_symbols: symbols.size,
      top_three_share_pct: percent(counts.slice(0, 3).reduce((a, b) => a + b, 0), total),
      core_symbols_count: counts.filter(n => n >= 5).length, core_trades: core.trades,
      core_win_rate: percent(core.wins, core.trades), core_pnl: round(core.net),
      one_off_symbols_count: counts.filter(n => n <= 2).length, one_off_trades: oneOff.trades,
      one_off_win_rate: percent(oneOff.wins, oneOff.trades), one_off_pnl: round(oneOff.net)
    },
    // Loss statistics, including worst_loss and median_loss, are positive magnitudes.
    tail_risk: {
      worst_loss: round(worst), biggest_win: round(best), worst_loss_to_best_win_ratio: ratio(worst, best),
      outlier_loss_count: outliers, outlier_loss_trade_pct: percent(outliers, total),
      outlier_loss_share_pct: percent(outlierLoss, grossLoss)
    },
    green_to_red: {
      available: analyzed >= 5, losing_trades_analyzed: analyzed,
      went_green_count: green, went_green_pct: percent(green, analyzed),
      reached_half_loss_count: half, reached_half_loss_pct: percent(half, analyzed),
      reached_full_r_count: full, reached_full_r_pct: percent(full, analyzed)
    },
    journaling_balance: {
      noted_trades: noted.trades, noted_win_rate: notedRate, noted_pnl: round(noted.net),
      unnoted_trades: unnoted.trades, unnoted_win_rate: unnotedRate, unnoted_pnl: round(unnoted.net),
      loss_note_bias: noted.trades >= 5 && unnoted.trades >= 5 && unnotedRate - notedRate >= 10
    }
  };
}

function simulateTrades(trades, options = {}) {
  const baseline = prepare(trades, options.timezone);
  const { median, symbols } = baseline;
  const rules = rulesFor(options, median);
  if (trades.length < MIN_TRADES) {
    return {
      ready: false, trade_count: trades.length, min_trades_required: MIN_TRADES, rules, summary: null,
      actual_equity_curve: [], simulated_equity_curve: [], individual_rules: null, diagnostics: null
    };
  }

  const actual = replay(baseline, {}, null, true);
  const simulated = replay(baseline, rules, rules.stop_cap_multiplier && median ? rules.stop_cap_multiplier * median : null, true);
  const avgWin = actual.wins ? actual.grossWin / actual.wins : 0;
  const avgLoss = actual.losses ? actual.grossLoss / actual.losses : 0;
  function impact(result) {
    return {
      simulated_pnl: result.net, delta_pnl: round(result.net - actual.net),
      flipped_profitable: actual.net <= 0 && result.net > 0
    };
  }
  function exclusion(single) {
    const result = replay(baseline, single);
    return { ...impact(result), trades_removed: actual.trades - result.trades };
  }
  const lockout = rules.lockout_losses || 2;
  const multiplier = rules.stop_cap_multiplier || 3;
  const maxCount = rules.max_one_off_count;
  const maxTrades = rules.max_trades_per_day || 5;
  const cap = median ? multiplier * median : null;
  const stopped = replay(baseline, {}, cap);
  return {
    ready: true, trade_count: trades.length, trading_days: baseline.days.length, rules,
    summary: {
      actual_pnl: actual.net, ...impact(simulated),
      actual_win_rate: percent(actual.wins, actual.trades), simulated_win_rate: percent(simulated.wins, simulated.trades),
      actual_profit_factor: ratio(actual.grossWin, actual.grossLoss),
      simulated_profit_factor: ratio(simulated.grossWin, simulated.grossLoss),
      actual_avg_win: round(avgWin), actual_avg_loss: round(avgLoss), median_loss: round(median),
      payoff_ratio: ratio(avgWin, avgLoss), trades_removed: actual.trades - simulated.trades,
      losses_capped: simulated.capped, trades_affected: actual.trades - simulated.trades + simulated.capped
    },
    actual_equity_curve: actual.curve, simulated_equity_curve: simulated.curve,
    individual_rules: {
      daily_loss_lockout: { enabled_value: lockout, ...exclusion({ lockout_losses: lockout }) },
      hard_stop_cap: {
        enabled_value: multiplier, cap_amount: cap === null ? null : round(cap),
        ...impact(stopped), losses_capped: stopped.capped
      },
      exclude_one_off_tickers: {
        max_count: maxCount, unique_one_off_symbols: [...symbols.values()].filter(n => n <= maxCount).length,
        ...exclusion({ exclude_one_off_tickers: true, max_one_off_count: maxCount })
      },
      daily_trade_cap: { enabled_value: maxTrades, ...exclusion({ max_trades_per_day: maxTrades }) }
    },
    diagnostics: diagnostics(baseline)
  };
}

class DisciplineSimulatorService {
  static async getDisciplineSimulator(userId, dateFilter = {}, options = {}) {
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, dateFilter);
    const timezone = (await getUserTimezone(userId)) || 'UTC';
    const { rows } = await queryRealTrades(`
      SELECT t.id, t.symbol, t.trade_date, t.entry_time, t.exit_time, t.instrument_type, t.quantity,
        COALESCE(t.trade_date, (COALESCE(t.entry_time, t.exit_time) AT TIME ZONE $${values.length + 1})::date) AS session_date,
        ${fxUsd('pnl', 't')} AS pnl, ${fxUsd('entry_price', 't')} AS entry_price,
        ${fxUsd('mfe', 't')} AS mfe, t.mae,
        (t.notes IS NOT NULL AND length(trim(t.notes)) > 0) AS has_notes
      FROM trades t
      ${whereClause}
        AND ${realTrades}
        AND t.exit_time IS NOT NULL AND t.pnl IS NOT NULL
      ORDER BY COALESCE(t.entry_time, t.exit_time), t.exit_time, t.id
    `, [...values, timezone]);
    return simulateTrades(rows, options);
  }
}

module.exports = DisciplineSimulatorService;
module.exports.simulateTrades = simulateTrades;
module.exports.computeDiagnostics = computeDiagnostics;
