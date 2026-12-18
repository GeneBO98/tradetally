const { realTrades, queryRealTrades } = require('../utils/realTradeQuery');
const TradeQueries = require('./tradeQueries');
const { getFuturesPointValue, resolveFuturesRoot } = require('../utils/futuresUtils');
const { fxUsd } = require('../utils/tradeFx');
const { getDateInTimezone, getUserTimezone } = require('../utils/timezone');

const MIN_TRADES = 5;
const STOP_SWEEP_MULTIPLIERS = [1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
const STOP_SWEEP_PERCENTS = [1, 2, 3, 4, 5, 6, 8, 10];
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

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function entryNotional(row, instrument) {
  if (!(row.entry_price > 0 && row.quantity > 0)) return null;
  let multiplier = 1;
  if (instrument === 'option') {
    multiplier = Number(row.contract_size) || 100;
  } else if (instrument === 'future') {
    const stored = Number(row.point_value);
    multiplier = Number.isFinite(stored) && stored > 0 ? stored
      : getFuturesPointValue(row.underlying_asset || resolveFuturesRoot(row.symbol));
    if (multiplier == null) return null;
  }
  const value = row.entry_price * row.quantity * multiplier;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function validExcursion(raw, notional) {
  if (raw == null || notional == null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= notional * 3 ? value : null;
}

const round1 = n => Math.round(n * 10) / 10;

function medianOf(values) {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function safeTimezone(timezone) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'UTC' }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

const instruments = ['stock', 'option', 'future', 'crypto', 'forex'];

function instrumentOf(row) {
  const type = String(row.instrument_type || '').trim().toLowerCase().replace(/^(stock|option|future)s$/, '$1') || 'stock';
  return instruments.includes(type) ? type : 'other';
}

function profileFor(counts, total, shortOptions, holds, dominantCount) {
  const minutes = medianOf(holds);
  return {
    primary_instrument: instruments.find(type => total && counts[type] >= 0.6 * total) || 'mixed',
    instrument_counts: counts,
    dominant_symbol_share_pct: percent(dominantCount, total),
    hold_style: !minutes ? null : minutes < 5 ? 'scalper' : minutes < 60 ? 'intraday'
      : minutes < 1440 ? 'day_swing' : 'multi_day_swing',
    median_hold_minutes: minutes ? round1(minutes) : null,
    options_trade_count: counts.option,
    is_option_seller: counts.option >= 10 && shortOptions / counts.option >= 0.6
  };
}

function rulesFor(options, medianLoss, medianWin) {
  const bigWin = limit(options.lockInBigWinMultiplier, 0, 1.5, 10, false);
  const paired = options.stop_loss_percent != null && options.take_profit_percent != null;
  const isPercent = !paired && options.stopCapMode === 'percent';
  const multiplier = paired || isPercent ? 0 : limit(options.stopCapMultiplier, 3, 1.5, 10, false);
  return {
    ...(paired && {
      stop_loss_percent: Number(options.stop_loss_percent),
      take_profit_percent: Number(options.take_profit_percent)
    }),
    ...(options.signals && { signals: options.signals }),
    ...(options.candle_replay && { candle_replay: true }),
    entry_side: options.entry_side,
    entry_start: options.entry_start,
    entry_end: options.entry_end,
    lockout_losses: limit(options.lockoutLosses, 2, 1, 5),
    stop_cap_mode: isPercent ? 'percent' : 'fixed',
    stop_cap_percent: isPercent ? limit(options.stopCapPercent, 3, 0.5, 25, false) : 0,
    stop_cap_multiplier: multiplier,
    include_mae_stopouts: parseBool(options.includeMaeStopouts, true),
    exclude_one_off_tickers: parseBool(options.excludeOneOffTickers, false),
    max_one_off_count: limit(options.maxOneOffCount, 2, 1, 2) || 2,
    max_trades_per_day: limit(options.maxTradesPerDay, 0, 1, 25),
    stop_cap_amount: multiplier && medianLoss ? round(multiplier * medianLoss) : null,
    skip_same_symbol_after_loss: parseBool(options.skipSameSymbolAfterLoss, false),
    lock_in_big_win_multiplier: bigWin,
    big_win_lock_amount: bigWin && medianWin ? round(bigWin * medianWin) : null
  };
}

// Build the baseline once. Entry order controls daily volume, but a loss cannot
// trigger a lockout (or a streak) until the position has actually closed.
function prepare(trades, userTimezone) {
  const timezone = safeTimezone(userTimezone);
  const counts = { stock: 0, option: 0, future: 0, crypto: 0, forex: 0, other: 0 };
  const holds = [], wins = [];
  let shortOptions = 0, dominantCount = 0;
  const symbols = new Map();
  const sessions = new Map();
  const losses = [];
  let maeCoveredWinners = 0;
  for (const [index, row] of trades.entries()) {
    const pnl = Number(row.pnl);
    const entry = row.entry_time ?? row.exit_time;
    const date = row.session_date ?? row.trade_date ?? getDateInTimezone(entry, timezone, false);
    const opened = entry == null ? index : new Date(entry).getTime();
    const closed = row.exit_time == null ? opened : Math.max(opened, new Date(row.exit_time).getTime());
    const instrument = instrumentOf(row);
    const notional = entryNotional(row, instrument);
    // Option excursions can reflect underlying candles rather than the premium.
    // Stop-outs and the green-to-red loss funnel remain stock-only.
    const validMae = instrument === 'stock' ? validExcursion(row.mae, notional) : null;
    const useMfe = instrument === 'stock' || (pnl > 0 && instrument === 'future');
    const validMfe = useMfe ? validExcursion(row.mfe, notional) : null;
    const validPostExitMfe = pnl > 0 && validMfe !== null ? validExcursion(row.post_exit_mfe, notional) : null;
    counts[instrument]++;
    if (instrument === 'option' && row.side === 'short') shortOptions++;
    const hold = row.entry_time != null ? (closed - opened) / 60000 : 0;
    if (hold > 0) holds.push(hold);
    const trade = { row, pnl, opened, closed, validMae, validMfe, validPostExitMfe, notional, instrument, hold };
    if (!sessions.has(date)) sessions.set(date, []);
    sessions.get(date).push({ time: opened, trade, exit: false }, { time: closed, trade, exit: true });
    const symbolCount = (symbols.get(row.symbol) || 0) + 1;
    symbols.set(row.symbol, symbolCount);
    dominantCount = Math.max(dominantCount, symbolCount);
    if (pnl < 0) losses.push(-pnl);
    else if (pnl > 0) {
      wins.push(pnl);
      if (validMae !== null) maeCoveredWinners++;
    }
  }
  const days = [...sessions.keys()].sort().map(date => {
    const events = sessions.get(date);
    events.sort((a, b) => a.time - b.time || a.trade.opened - b.trade.opened ||
      a.trade.closed - b.trade.closed || String(a.trade.row.id).localeCompare(String(b.trade.row.id)) ||
      a.exit - b.exit);
    return { date, events };
  });
  return {
    days, symbols, median: medianOf(losses), medianWin: medianOf(wins), totalWinners: wins.length, maeCoveredWinners,
    timezone, profile: profileFor(counts, trades.length, shortOptions, holds, dominantCount)
  };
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

// Use unrounded caps for all comparisons. A zero setting disables the rule,
// while a missing position size disables only that trade's percentage cap.
function stopCap(mode, value, median) {
  if (mode === 'percent') {
    const fraction = value / 100;
    return {
      amount: null,
      capFor: trade => fraction && trade.notional ? trade.notional * fraction : null
    };
  }
  const cap = median && value ? median * value : null;
  return { amount: cap === null ? null : round(cap), capFor: () => cap };
}

// MAE and MFE already encode direction. Each is a gross dollar magnitude.
// They reveal touches during the holding period but cannot order them.
function pairedExit(trade, rules, counts) {
  const { row, validMae, validMfe, notional, pnl } = trade;
  const touch = rules.candle_replay && row.first_touch;
  if (trade.instrument !== 'stock' || !notional || (!touch && (validMae === null || validMfe === null)) ||
      row.multiple_fills || !['long', 'short'].includes(row.side)) {
    counts.unscored++;
    return pnl;
  }
  counts.evaluated++;
  const stop = notional * rules.stop_loss_percent / 100;
  const target = notional * rules.take_profit_percent / 100;
  const costs = Number(row.commission ?? 0) + Number(row.fees ?? 0);
  // Include the actual fill when candle estimates understate the excursion.
  if (touch) counts.candle_resolved++;
  const hitStop = touch ? touch === 'stop' : Math.max(validMae, -(pnl + costs)) >= stop;
  const hitTarget = touch ? touch === 'target' : Math.max(validMfe, pnl + costs) >= target;
  if (hitStop && hitTarget) counts.both++;
  if (!hitStop && !hitTarget) return pnl;
  const takeTarget = hitTarget && (!hitStop || rules.target_first);
  counts[takeTarget ? 'targets' : 'stops']++;
  const net = round((takeTarget ? target : -stop) - costs);
  if (net !== round(pnl)) counts.changed++;
  return net;
}

function replay({ days, symbols, medianWin, timezone }, rules = {}, capFor = null, withCurve = false, includeMaeStopouts = true) {
  const bigWin = rules.lock_in_big_win_multiplier && medianWin ? rules.lock_in_big_win_multiplier * medianWin : null;
  const { entry_start, entry_end, entry_side } = rules;
  const clock = entry_start && new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit'
  });
  const coverage = { eligible: 0, missing: 0, matched: 0 };
  const trackExits = rules.lockout_losses || bigWin || rules.skip_same_symbol_after_loss;
  const totals = stats();
  const exits = { candle_resolved: 0, evaluated: 0, unscored: 0, both: 0, targets: 0, stops: 0, changed: 0 };
  const curve = [];
  let capped = 0;
  let lossCapSavings = 0;
  let winnersStoppedOut = 0;
  let winnerStopoutCost = 0;
  for (const { date, events } of days) {
    // Keep simulated outcomes until exit. Skipped entries never affect later decisions.
    const pending = trackExits ? new Map() : null;
    const consecutiveLossSymbols = rules.skip_same_symbol_after_loss ? new Set() : null;
    let bigWinLocked = false;
    let losses = 0;
    let count = 0;
    let daily = 0;
    for (const { trade, exit } of events) {
      if (exit) {
        if (!pending) continue;
        const pnl = pending.get(trade);
        if (!pending.delete(trade)) continue;
        if (pnl < 0) {
          losses++;
          consecutiveLossSymbols?.add(trade.row.symbol);
        } else {
          consecutiveLossSymbols?.clear();
          if (bigWin && pnl >= bigWin) bigWinLocked = true;
        }
        continue;
      }
      if (entry_side && trade.row.side !== entry_side) continue;
      if (clock) {
        if (trade.row.entry_time == null || !Number.isFinite(trade.opened)) continue;
        const time = clock.format(trade.opened);
        const inside = entry_start < entry_end
          ? time >= entry_start && time < entry_end
          : time >= entry_start || time < entry_end;
        if (!inside) continue;
      }
      if (rules.signals) {
        coverage.eligible++;
        if (trade.row.signal_match == null) coverage.missing++;
        if (!trade.row.signal_match) continue;
        coverage.matched++;
      }
      if (rules.exclude_one_off_tickers && symbols.get(trade.row.symbol) <= rules.max_one_off_count) continue;
      if (rules.max_trades_per_day && count >= rules.max_trades_per_day) continue;
      if (rules.lockout_losses && losses >= rules.lockout_losses) continue;
      if (bigWinLocked || consecutiveLossSymbols?.has(trade.row.symbol)) continue;
      count++;
      let pnl = trade.pnl;
      const tradeCap = capFor?.(trade) ?? null;
      if (rules.stop_loss_percent) {
        pnl = pairedExit(trade, rules, exits);
      } else if (tradeCap !== null) {
        if (trade.pnl < -tradeCap) {
          pnl = -tradeCap;
          capped++;
          lossCapSavings += (-trade.pnl - tradeCap);
        } else if (includeMaeStopouts && trade.pnl >= 0 && trade.validMae !== null && trade.validMae > tradeCap) {
          pnl = -tradeCap;
          winnersStoppedOut++;
          winnerStopoutCost += (trade.pnl + tradeCap);
        }
      }
      pending?.set(trade, pnl);
      daily += pnl;
      record(totals, pnl);
    }
    if (withCurve) curve.push({ date, daily_pnl: round(daily), cumulative_pnl: round(totals.net), trades: count });
  }
  return {
    ...totals,
    exits, coverage,
    net: round(totals.net),
    capped,
    lossCapSavings: round(lossCapSavings),
    winnersStoppedOut,
    winnerStopoutCost: round(winnerStopoutCost),
    curve
  };
}

function computeDiagnostics(trades, options = {}) {
  return diagnostics(prepare(trades, options.timezone));
}

// Upper bounds are exclusive. Keep empty groups out of the ordered tables.
const sessionBands = [
  [540, 'before_09', 'Before 09:00'],
  [660, 'h09_11', '09:00–11:00'],
  [810, 'h11_1330', '11:00–13:30'],
  [960, 'h1330_16', '13:30–16:00'],
  [Infinity, 'after_16', '16:00+']
];
const fatigueBands = [
  [3, 'trades_1_2', 'Trades 1–2'], [6, 'trades_3_5', 'Trades 3–5'],
  [11, 'trades_6_10', 'Trades 6–10'], [Infinity, 'trades_11_plus', 'Trades 11+']
];
const expirationBands = [
  [1, 'dte_0', '0DTE'], [8, 'dte_1_7', '1–7 DTE'],
  [31, 'dte_8_30', '8–30 DTE'], [Infinity, 'dte_31_plus', '31+ DTE']
];

function groupedStats(bands) {
  const groups = bands.map(([end, key, label]) => ({ end, key, label, totals: stats() }));
  return {
    add(value, pnl) {
      record(groups.find(group => value < group.end).totals, pnl);
    },
    rows() {
      return groups.filter(group => group.totals.trades)
        .map(({ key, label, totals }) => ({ key, label, ...bucket(totals) }));
    }
  };
}

function buckets(groups) {
  return Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, bucket(value)]));
}

// The currency converter walks each path, so highlights must own their money fields.
function sessionWindows(timezone, windows) {
  const eligible = windows.filter(row => row.trades >= 3).sort((a, b) => a.total_pnl - b.total_pnl);
  const best = eligible.at(-1), worst = eligible[0];
  return {
    timezone, windows,
    best_window: best?.total_pnl > 0 ? { ...best } : null,
    worst_window: worst?.total_pnl < 0 ? { ...worst } : null
  };
}

function tradeFatigue(buckets) {
  let earlierNet = 0, earlierTrades = 0;
  for (const row of buckets) {
    if (row.key !== 'trades_1_2' && row.trades >= 3 && row.avg_pnl < 0 && row.avg_pnl < earlierNet / earlierTrades) {
      return { buckets, cliff_bucket: { ...row } };
    }
    earlierNet += row.total_pnl;
    earlierTrades += row.trades;
  }
  return { buckets, cliff_bucket: null };
}

// DATE columns are calendar dates. Compare their UTC midnights to avoid DST offsets.
function calendarDay(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) value = value.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value) ? ms / 86400000 : NaN;
}

function optionStats(profile, timezone) {
  const available = profile.options_trade_count >= 5;
  const direction = { long: stats(), short: stats() };
  const hold = { intraday: stats(), overnight: stats() };
  const dte = groupedStats(expirationBands);
  return {
    add({ row, pnl, opened, closed }, date) {
      if (!available) return;
      if (row.side === 'long' || row.side === 'short') record(direction[row.side], pnl);
      const days = calendarDay(row.expiration_date) - calendarDay(date);
      if (Number.isFinite(days) && days >= 0) dte.add(days, pnl);
      if (row.entry_time != null && row.exit_time != null && Number.isFinite(opened) && Number.isFinite(closed)) {
        const sameDay = getDateInTimezone(row.entry_time, timezone, false) === getDateInTimezone(row.exit_time, timezone, false);
        record(sameDay ? hold.intraday : hold.overnight, pnl);
      }
    },
    result() {
      return {
        available, by_direction: available ? buckets(direction) : null,
        by_dte: dte.rows(), by_hold: available ? buckets(hold) : null
      };
    }
  };
}

function holdStats(profile) {
  const winners = [], losers = [], captures = [];
  let postExit = 0, runners = 0;
  return {
    add({ pnl, hold, validMfe, validPostExitMfe }) {
      if (hold > 0 && pnl !== 0) (pnl > 0 ? winners : losers).push(hold);
      if (pnl <= 0 || validMfe === null) return;
      if (validMfe > 0) captures.push(Math.min(100, pnl / validMfe * 100));
      if (validPostExitMfe !== null) {
        // The extended window starts at entry, so subtract the high already reached.
        const postExitExtension = Math.max(0, validPostExitMfe - Math.max(validMfe, pnl));
        postExit++;
        if (postExitExtension >= pnl) runners++;
      }
    },
    result() {
      const available = winners.length >= 3 && losers.length >= 3;
      const win = medianOf(winners), loss = medianOf(losers);
      return {
        available, median_win_minutes: win ? round1(win) : null, median_loss_minutes: loss ? round1(loss) : null,
        loss_to_win_ratio: available ? ratio(loss, win) : null, is_option_seller: profile.is_option_seller,
        mfe_capture_winners: captures.length,
        median_mfe_capture_pct: captures.length >= 3 ? round1(medianOf(captures)) : null,
        post_exit_winners: postExit, ran_2x_after_exit_count: runners, ran_2x_after_exit_pct: percent(runners, postExit)
      };
    }
  };
}

function diagnostics({ days, symbols, median, medianWin, timezone, profile }) {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const windows = groupedStats(sessionBands), fatigue = groupedStats(fatigueBands);
  const holds = holdStats(profile), options = optionStats(profile, timezone);
  const giveback = { after_big_win: stats(), after_normal_win: stats(), after_green_start: stats(), after_red_start: stats() };
  const sizing = { sized_up: stats(), same_size: stats(), sized_down: stats() };
  const tilt = { fresh_day: stats(), after_win: stats(), after_one_loss: stats(), after_two_plus_losses: stats() };
  const postLossSameSymbol = stats(), postLossDiffSymbol = stats();
  const core = stats(), oneOff = stats(), noted = stats(), unnoted = stats();
  let worst = 0, best = 0, grossLoss = 0, outliers = 0, outlierLoss = 0;
  let hasTiedEntries = false;
  let analyzed = 0, green = 0, half = 0, full = 0;
  for (const { date, events } of days) {
    let previousEntry = null;
    let firstClose = null, lastLoss = null, tradeNumber = 0;
    const streakSymbols = new Set();
    let streak = 0;
    let previousPnl = 0;
    for (const { trade, exit } of events) {
      const { pnl, row, validMfe } = trade;
      if (exit) {
        firstClose ??= pnl;
        previousPnl = pnl;
        if (pnl < 0) {
          streak++;
          lastLoss = trade;
          streakSymbols.add(row.symbol);
        } else {
          streak = 0;
          lastLoss = null;
          streakSymbols.clear();
        }
        continue;
      }
      fatigue.add(++tradeNumber, pnl);
      if (row.entry_time != null && Number.isFinite(trade.opened)) {
        if (previousEntry === trade.opened) hasTiedEntries = true;
        previousEntry = trade.opened;
        const [hour, minute] = clock.format(trade.opened).split(':').map(Number);
        windows.add(hour * 60 + minute, pnl);
      }
      holds.add(trade);
      if (trade.instrument === 'option') options.add(trade, date);
      if (firstClose > 0) record(giveback.after_green_start, pnl);
      if (firstClose < 0) record(giveback.after_red_start, pnl);
      if (previousPnl > 0 && medianWin > 0) {
        record(previousPnl >= 2 * medianWin ? giveback.after_big_win : giveback.after_normal_win, pnl);
      }
      const prior = streak >= 2 ? tilt.after_two_plus_losses : streak === 1 ? tilt.after_one_loss
        : previousPnl > 0 ? tilt.after_win : tilt.fresh_day;
      record(prior, pnl);
      if (streak >= 1) {
        if (lastLoss.instrument === trade.instrument && lastLoss.notional && trade.notional) {
          const size = trade.notional / lastLoss.notional;
          record(size >= 1.5 ? sizing.sized_up : size <= 0.67 ? sizing.sized_down : sizing.same_size, pnl);
        }
        record(streakSymbols.has(row.symbol) ? postLossSameSymbol : postLossDiffSymbol, pnl);
      }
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
      if (validMfe !== null) {
        analyzed++;
        if (validMfe > 0) green++;
        if (validMfe >= -pnl / 2) half++;
        if (validMfe >= -pnl) full++;
      }
    }
  }
  const counts = [...symbols.values()].sort((a, b) => b - a);
  const total = noted.trades + unnoted.trades;
  const notedRate = percent(noted.wins, noted.trades);
  const unnotedRate = percent(unnoted.wins, unnoted.trades);
  return {
    big_win_giveback: { big_win_threshold: medianWin ? round(2 * medianWin) : null, ...buckets(giveback) },
    post_loss_sizing: buckets(sizing),
    session_windows: { ...sessionWindows(timezone, windows.rows()), has_tied_entries: hasTiedEntries },
    trade_fatigue: tradeFatigue(fatigue.rows()),
    hold_asymmetry: holds.result(),
    options_breakdown: options.result(),
    tilt_spiral: buckets(tilt),
    post_loss_reentry: {
      same_symbol: bucket(postLossSameSymbol),
      different_symbol: bucket(postLossDiffSymbol)
    },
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

function buildStopSweep(baseline, actualNet, includeMaeStopouts, mode) {
  const isPercent = mode === 'percent';
  const { median, totalWinners, maeCoveredWinners } = baseline;
  const base = {
    mode,
    mae_adjusted: includeMaeStopouts && maeCoveredWinners > 0,
    mae_covered_winners: maeCoveredWinners,
    total_winners: totalWinners,
    mae_coverage_pct: percent(maeCoveredWinners, totalWinners),
    optimal_stop: null,
    points: []
  };
  if (!isPercent && !median) return base;

  const settings = isPercent ? STOP_SWEEP_PERCENTS : STOP_SWEEP_MULTIPLIERS;
  const points = settings.map(value => {
    const { amount, capFor } = stopCap(mode, value, median);
    const res = replay(baseline, {}, capFor, false, includeMaeStopouts);
    const delta = round(res.net - actualNet);
    return {
      ...(isPercent ? { percent: value, multiplier: null } : { multiplier: value }),
      cap_amount: amount,
      simulated_pnl: res.net,
      delta_pnl: delta,
      losses_capped: res.capped,
      loss_cap_savings: res.lossCapSavings,
      winners_stopped_out: res.winnersStoppedOut,
      winner_stopout_cost: res.winnerStopoutCost,
      flipped_profitable: actualNet <= 0 && res.net > 0
    };
  });

  const bestPositive = points
    .filter(p => p.delta_pnl > 0)
    .reduce((best, cur) => (!best || cur.delta_pnl > best.delta_pnl ? cur : best), null);

  return { ...base, optimal_stop: bestPositive ? { ...bestPositive } : null, points };
}

function simulateTrades(trades, options = {}) {
  const baseline = prepare(trades, options.timezone);
  const { median, symbols, totalWinners, maeCoveredWinners } = baseline;
  const rules = rulesFor(options, median, baseline.medianWin);
  if (trades.length < MIN_TRADES) {
    return {
      ready: false, profile: null, trade_count: trades.length, min_trades_required: MIN_TRADES, rules, summary: null,
      actual_equity_curve: [], simulated_equity_curve: [], individual_rules: null, stop_sweep: null, diagnostics: null
    };
  }

  const actual = replay(baseline, {}, null, true, false);
  const mode = rules.stop_cap_mode;
  const setting = mode === 'percent' ? rules.stop_cap_percent : rules.stop_cap_multiplier;
  const activeCap = stopCap(mode, setting, median);
  const simulated = replay(baseline, rules, activeCap.capFor, true, rules.include_mae_stopouts);
  // Re-run all entry decisions. A different exit can change a later lockout,
  // so these scenarios are not guaranteed upper and lower bounds.
  const alternate = rules.stop_loss_percent
    ? replay(baseline, { ...rules, target_first: true }, null, true)
    : null;
  const avgWin = actual.wins ? actual.grossWin / actual.wins : 0;
  const avgLoss = actual.losses ? actual.grossLoss / actual.losses : 0;
  function impact(result) {
    return {
      simulated_pnl: result.net, delta_pnl: round(result.net - actual.net),
      flipped_profitable: actual.net <= 0 && result.net > 0
    };
  }
  function exclusion(single) {
    const result = replay(baseline, single, null, false, false);
    return { ...impact(result), trades_removed: actual.trades - result.trades };
  }
  const lockout = rules.lockout_losses || 2;
  const enabledValue = setting || 3;
  const bigWinMult = rules.lock_in_big_win_multiplier || 2;
  const maxCount = rules.max_one_off_count;
  const maxTrades = rules.max_trades_per_day || 5;
  const standaloneCap = setting ? activeCap : stopCap(mode, enabledValue, median);
  const stopped = replay(baseline, {}, standaloneCap.capFor, false, rules.include_mae_stopouts);
  const stopSweep = buildStopSweep(baseline, actual.net, rules.include_mae_stopouts, mode);

  return {
    ready: true, profile: baseline.profile, trade_count: trades.length, trading_days: baseline.days.length, rules,
    ...(rules.signals && { signal_coverage: simulated.coverage }),
    ...(alternate && {
      exit_scenarios: {
        stop_first: { ...simulated.exits, simulated_pnl: simulated.net },
        target_first: { ...alternate.exits, simulated_pnl: alternate.net },
        target_first_curve: alternate.curve
      }
    }),
    summary: {
      actual_pnl: actual.net, ...impact(simulated),
      actual_win_rate: percent(actual.wins, actual.trades), simulated_win_rate: percent(simulated.wins, simulated.trades),
      actual_profit_factor: ratio(actual.grossWin, actual.grossLoss),
      simulated_profit_factor: ratio(simulated.grossWin, simulated.grossLoss),
      actual_avg_win: round(avgWin), actual_avg_loss: round(avgLoss), median_loss: round(median),
      payoff_ratio: ratio(avgWin, avgLoss),
      trades_removed: actual.trades - simulated.trades,
      losses_capped: simulated.capped,
      loss_cap_savings: simulated.lossCapSavings,
      winners_stopped_out: simulated.winnersStoppedOut,
      winner_stopout_cost: simulated.winnerStopoutCost,
      mae_covered_winners: maeCoveredWinners,
      total_winners: totalWinners,
      trades_affected: actual.trades - simulated.trades + simulated.capped + simulated.winnersStoppedOut + simulated.exits.changed
    },
    actual_equity_curve: actual.curve, simulated_equity_curve: simulated.curve,
    individual_rules: {
      daily_loss_lockout: { enabled_value: lockout, ...exclusion({ lockout_losses: lockout }) },
      hard_stop_cap: {
        mode,
        enabled_value: enabledValue,
        cap_amount: standaloneCap.amount,
        ...impact(stopped),
        losses_capped: stopped.capped,
        loss_cap_savings: stopped.lossCapSavings,
        winners_stopped_out: stopped.winnersStoppedOut,
        winner_stopout_cost: stopped.winnerStopoutCost
      },
      exclude_one_off_tickers: {
        max_count: maxCount, unique_one_off_symbols: [...symbols.values()].filter(n => n <= maxCount).length,
        ...exclusion({ exclude_one_off_tickers: true, max_one_off_count: maxCount })
      },
      skip_same_symbol_after_loss: { enabled_value: true, ...exclusion({ skip_same_symbol_after_loss: true }) },
      lock_in_big_wins: {
        enabled_value: bigWinMult,
        threshold_amount: baseline.medianWin ? round(bigWinMult * baseline.medianWin) : null,
        ...exclusion({ lock_in_big_win_multiplier: bigWinMult })
      },
      daily_trade_cap: { enabled_value: maxTrades, ...exclusion({ max_trades_per_day: maxTrades }) }
    },
    stop_sweep: stopSweep,
    diagnostics: diagnostics(baseline)
  };
}

class DisciplineSimulatorService {
  static async getDisciplineSimulator(userId, dateFilter = {}, options = {}) {
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, dateFilter);
    const timezone = safeTimezone(await getUserTimezone(userId));
    const exitFields = options.stop_loss_percent ? `
        ${fxUsd('commission', 't')} AS commission, ${fxUsd('fees', 't')} AS fees,
        CASE WHEN jsonb_typeof(t.executions) = 'array' THEN jsonb_array_length(t.executions) > 1
          ELSE false END AS multiple_fills,` : '';
    const { rows } = await queryRealTrades(`
      SELECT t.id, t.symbol, t.trade_date, t.entry_time, t.exit_time, t.instrument_type, t.quantity,
        ${exitFields}
        t.side, t.expiration_date, t.point_value, t.contract_size, t.underlying_asset, ${fxUsd('post_exit_mfe', 't')} AS post_exit_mfe,
        COALESCE(t.trade_date, (COALESCE(t.entry_time, t.exit_time) AT TIME ZONE $${values.length + 1})::date) AS session_date,
        ${fxUsd('pnl', 't')} AS pnl, ${fxUsd('entry_price', 't')} AS entry_price,
        ${fxUsd('mfe', 't')} AS mfe, ${fxUsd('mae', 't')} AS mae,
        (t.notes IS NOT NULL AND length(trim(t.notes)) > 0) AS has_notes
      FROM trades t
      ${whereClause}
        AND ${realTrades}
        AND t.exit_time IS NOT NULL AND t.pnl IS NOT NULL
      ORDER BY COALESCE(t.entry_time, t.exit_time), t.exit_time, t.id
    `, [...values, timezone]);
    if (rows.length >= MIN_TRADES && (options.signals || options.candle_replay)) {
      await require('./strategyCandles').enrich(rows, options);
    }
    return simulateTrades(rows, { ...options, timezone });
  }
}

module.exports = DisciplineSimulatorService;
module.exports.simulateTrades = simulateTrades;
module.exports.computeDiagnostics = computeDiagnostics;
