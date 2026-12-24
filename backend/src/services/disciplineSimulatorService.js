const { realTrades, queryRealTrades } = require('../utils/realTradeQuery');
const TradeQueries = require('./tradeQueries');
const { getFuturesPointValue, resolveFuturesRoot } = require('../utils/futuresUtils');
const { fxUsd } = require('../utils/tradeFx');
const { getDateInTimezone, getUserTimezone } = require('../utils/timezone');
const { MIN_GROUP, compareRates, compareMeans, majority, compareRanks } = require('./insightEvidence');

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

const instruments = ['stock', 'option', 'future', 'crypto', 'forex', 'cfd'];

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

const exitLimits = {
  fixed_target: { min: 0.5, max: 10, initial: 2 },
  breakeven_stop: { min: 0.5, max: 5, initial: 1 },
  partial_scale: { min: 0.5, max: 10, initial: 1.5 },
  trailing_stop: { min: 10, max: 75, initial: 35 }
};

function exitRules({ exitStrategy, exitParam }) {
  if (typeof exitStrategy !== 'string' || !Object.hasOwn(exitLimits, exitStrategy)) {
    return { exit_strategy: 'none', exit_param: null };
  }
  const { min, max, initial } = exitLimits[exitStrategy];
  const param = typeof exitParam === 'string' && exitParam.trim() ? Number(exitParam) : exitParam;
  return {
    exit_strategy: exitStrategy,
    exit_param: Number.isFinite(param) ? Math.min(max, Math.max(min, param)) : initial
  };
}

function rulesFor(options, medianLoss, medianWin) {
  const bigWin = limit(options.lockInBigWinMultiplier, 0, 1.5, 10, false);
  const paired = options.stop_loss_percent != null && options.take_profit_percent != null;
  const isPercent = !paired && options.stopCapMode === 'percent';
  const multiplier = paired || isPercent ? 0 : limit(options.stopCapMultiplier, 3, 1.5, 10, false);
  return {
    // A paired stop and target decide every exit, so they replace the
    // exit-strategy models rather than stacking on top of them.
    ...(paired ? { exit_strategy: 'none', exit_param: null } : exitRules(options)),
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
    big_win_lock_amount: bigWin && medianWin ? round(bigWin * medianWin) : null,
    // Minute of the day in the user's time zone; 0 turns the cutoff off.
    entry_cutoff_minute: limit(options.entryCutoffMinute, 0, 1, 1439),
    skip_tag: typeof options.skipTag === 'string' && options.skipTag.trim() ? options.skipTag.trim().slice(0, 100) : null,
    skip_broken_playbook: parseBool(options.skipBrokenPlaybook, false),
    // Hindsight rules: the symbol and hour are picked from these same trades.
    skip_worst_symbol: parseBool(options.skipWorstSymbol, false),
    skip_worst_hour: parseBool(options.skipWorstHour, false)
  };
}

const BROKEN_PLAYBOOK_SCORE = 70;
const MAX_TAG_OPTIONS = 12;
const CUTOFF_STEP_MINUTES = 30;
const DEFAULT_CUTOFF_MINUTE = 11 * 60;

// The playbook review says the plan was broken when the trader marked it as not
// followed or an adherence review scored under a C (70). Null when unreviewed.
function playbookStatus(row) {
  if (!row.review_type) return null;
  if (row.review_followed_plan === false) return 'broken';
  const score = Number(row.review_adherence_score);
  if (row.review_type === 'adherence' && Number.isFinite(score) && score < BROKEN_PLAYBOOK_SCORE) return 'broken';
  return 'followed';
}

function tradeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const unique = new Set();
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (tag && tag.toLowerCase() !== 'sample') unique.add(tag);
  }
  return [...unique];
}

// Entry minute of the day in the user's time zone, from the entry time only.
function localMinute(value, clock) {
  if (value == null) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  const [hour, minute] = clock.format(time).split(':').map(Number);
  return Number.isFinite(hour) && Number.isFinite(minute) ? (hour % 24) * 60 + minute : null;
}

// The net-losing group with the most negative total over at least two trades,
// the same definition the old Analytics card used for its hindsight patterns.
function worstGroup(trades, keyOf) {
  const groups = new Map();
  for (const trade of trades) {
    const key = keyOf(trade);
    if (key === null || key === '') continue;
    const group = groups.get(key) || { key, trades: 0, net: 0 };
    group.trades++;
    group.net += trade.pnl;
    groups.set(key, group);
  }
  let worst = null;
  for (const group of groups.values()) {
    if (group.trades >= 2 && group.net < 0 && (!worst || group.net < worst.net)) worst = group;
  }
  return worst;
}

// Most-used tags first (not most-losing), so the list is not cherry-picked.
function tagOptionsFor(trades) {
  const counts = new Map();
  for (const trade of trades) for (const tag of trade.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TAG_OPTIONS)
    .map(([tag, count]) => ({ tag, trade_count: count }));
}

// Half-hour cutoffs after the first entry bucket through the last one, so every
// choice skips something and none skips everything.
function cutoffValues(trades) {
  let earliest = null, latest = null;
  for (const { entryMinute } of trades) {
    if (entryMinute === null) continue;
    earliest = earliest === null ? entryMinute : Math.min(earliest, entryMinute);
    latest = latest === null ? entryMinute : Math.max(latest, entryMinute);
  }
  if (earliest === null) return [];
  const values = [];
  const start = Math.floor(earliest / CUTOFF_STEP_MINUTES) * CUTOFF_STEP_MINUTES + CUTOFF_STEP_MINUTES;
  const end = Math.floor(latest / CUTOFF_STEP_MINUTES) * CUTOFF_STEP_MINUTES;
  for (let minute = start; minute <= end && minute < 1440; minute += CUTOFF_STEP_MINUTES) values.push(minute);
  return values;
}

const nearest = (values, target) => values.reduce((best, value) =>
  Math.abs(value - target) < Math.abs(best - target) ? value : best, values[0]);

// Build the baseline once. Entry order controls daily volume, but a loss cannot
// trigger a lockout (or a streak) until the position has actually closed.
function prepare(trades, userTimezone) {
  const timezone = safeTimezone(userTimezone);
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const all = [];
  const counts = { stock: 0, option: 0, future: 0, crypto: 0, forex: 0, other: 0 };
  const holds = [], wins = [];
  let shortOptions = 0, dominantCount = 0;
  const symbols = new Map();
  const sessions = new Map();
  const losses = [];
  let maeCoveredWinners = 0, mfeCoveredTrades = 0;
  for (const [index, row] of trades.entries()) {
    const pnl = Number(row.pnl);
    const entry = row.entry_time ?? row.exit_time;
    const date = row.session_date ?? row.trade_date ?? getDateInTimezone(entry, timezone, false);
    const opened = entry == null ? index : new Date(entry).getTime();
    const closed = row.exit_time == null ? opened : Math.max(opened, new Date(row.exit_time).getTime());
    const instrument = instrumentOf(row);
    const notional = entryNotional(row, instrument);
    // Option excursions can reflect underlying candles rather than the premium.
    const exitEligible = instrument === 'stock' || instrument === 'future';
    const validMae = exitEligible ? validExcursion(row.mae, notional) : null;
    const validMfe = exitEligible ? validExcursion(row.mfe, notional) : null;
    if (validMfe > 0) mfeCoveredTrades++;
    const validPostExitMfe = pnl > 0 && validMfe !== null ? validExcursion(row.post_exit_mfe, notional) : null;
    counts[instrument]++;
    if (instrument === 'option' && row.side === 'short') shortOptions++;
    const hold = row.entry_time != null ? (closed - opened) / 60000 : 0;
    if (hold > 0) holds.push(hold);
    const trade = {
      row, pnl, opened, closed, exitEligible, validMae, validMfe, validPostExitMfe, notional, instrument, hold,
      entryMinute: localMinute(row.entry_time, clock),
      symbolKey: String(row.symbol ?? '').trim().toUpperCase(),
      tags: tradeTags(row.tags),
      playbook: playbookStatus(row)
    };
    all.push(trade);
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
  const reviewed = all.filter(trade => trade.playbook !== null);
  return {
    days, symbols, median: medianOf(losses), medianWin: medianOf(wins), totalWinners: wins.length, maeCoveredWinners, mfeCoveredTrades,
    timezone, profile: profileFor(counts, trades.length, shortOptions, holds, dominantCount),
    worstSymbol: worstGroup(all, trade => trade.symbolKey),
    worstHour: worstGroup(all, trade => trade.entryMinute === null ? null : Math.floor(trade.entryMinute / 60)),
    tagOptions: tagOptionsFor(all),
    cutoffValues: cutoffValues(all),
    playbook: { reviewed: reviewed.length, broken: reviewed.filter(trade => trade.playbook === 'broken').length }
  };
}

function stats() {
  return { trades: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, net: 0, sq: 0 };
}

function record(s, pnl) {
  s.trades++;
  s.net += pnl;
  s.sq += pnl * pnl;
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

// Excursions and targets are gross price moves; the result is net, like pnl.
function exitPnl({ row, pnl, validMfe }, unitR, { exit_strategy, exit_param }) {
  const costs = Number(row.commission ?? 0) + Number(row.fees ?? 0);
  // A realized gain proves a target was reached, even with missing or
  // understated MFE. Path-dependent stops still require measured MFE.
  const targetExit = exit_strategy === 'fixed_target' || exit_strategy === 'partial_scale';
  const peak = targetExit ? Math.max(validMfe ?? 0, pnl + costs) : validMfe;
  if (peak === null || peak <= 0) return pnl;
  if (exit_strategy === 'trailing_stop') {
    return peak >= unitR ? Math.max(pnl, peak * (1 - exit_param / 100) - costs) : pnl;
  }
  const target = exit_param * unitR;
  if (peak < target) return pnl;
  if (exit_strategy === 'breakeven_stop') return Math.max(-costs, pnl);
  if (exit_strategy === 'partial_scale') return 0.5 * (target - costs) + 0.5 * pnl;
  return target - costs;
}

// True when a rule that only looks at the trade itself keeps it out.
function skippedUpFront(trade, rules, { symbols, worstSymbol, worstHour }) {
  if (rules.exclude_one_off_tickers && symbols.get(trade.row.symbol) <= rules.max_one_off_count) return true;
  const minute = trade.entryMinute;
  if (rules.entry_cutoff_minute && minute !== null && minute >= rules.entry_cutoff_minute) return true;
  if (rules.skip_tag && trade.tags.includes(rules.skip_tag)) return true;
  if (rules.skip_broken_playbook && trade.playbook === 'broken') return true;
  if (rules.skip_worst_symbol && worstSymbol && trade.symbolKey === worstSymbol.key) return true;
  return Boolean(rules.skip_worst_hour && worstHour && minute !== null && Math.floor(minute / 60) === worstHour.key);
}

function replay(baseline, rules = {}, capFor = null, withCurve = false, includeMaeStopouts = true) {
  const { days, median, medianWin, timezone } = baseline;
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
  let losersStoppedOut = 0;
  let loserStopoutCost = 0;
  let exitTradesModified = 0, exitGainsAdded = 0, exitUpsideCapped = 0;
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
      if (skippedUpFront(trade, rules, baseline)) continue;
      if (rules.max_trades_per_day && count >= rules.max_trades_per_day) continue;
      if (rules.lockout_losses && losses >= rules.lockout_losses) continue;
      if (bigWinLocked || consecutiveLossSymbols?.has(trade.row.symbol)) continue;
      count++;
      let pnl = trade.pnl;
      const tradeCap = capFor?.(trade) ?? null;
      if (rules.stop_loss_percent) {
        pnl = pairedExit(trade, rules, exits);
      } else {
        const maeBreach = tradeCap !== null && includeMaeStopouts && trade.validMae !== null && trade.validMae > tradeCap;
        if (tradeCap !== null && trade.pnl < -tradeCap) {
          pnl = -tradeCap;
          capped++;
          lossCapSavings += (-trade.pnl - tradeCap);
        } else if (maeBreach && trade.pnl > -tradeCap) {
          // The stop fills when it is touched, so a trade that recovered to a
          // smaller loss takes the full cap, just as a winner does.
          pnl = -tradeCap;
          if (trade.pnl >= 0) {
            winnersStoppedOut++;
            winnerStopoutCost += (trade.pnl + tradeCap);
          } else {
            losersStoppedOut++;
            loserStopoutCost += (trade.pnl + tradeCap);
          }
        }
        // Summary excursions cannot put a profit exit ahead of that stop.
        if (rules.exit_param && trade.exitEligible && pnl === trade.pnl && !maeBreach) {
          const unitR = tradeCap ?? median;
          if (unitR > 0) {
            pnl = exitPnl(trade, unitR, rules);
            const change = pnl - trade.pnl;
            if (change !== 0) exitTradesModified++;
            if (change > 0) exitGainsAdded += change;
            if (change < 0) exitUpsideCapped -= change;
          }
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
    losersStoppedOut,
    loserStopoutCost: round(loserStopoutCost),
    exitTradesModified,
    exitGainsAdded: round(exitGainsAdded),
    exitUpsideCapped: round(exitUpsideCapped),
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

// The P&L sample the evidence grader needs from a stats() total.
const sample = s => ({ n: s.trades, sum: s.net, sq: s.sq });
const without = (all, s) => ({ n: all.trades - s.trades, sum: all.net - s.net, sq: all.sq - s.sq });

function groupedStats(bands) {
  const groups = bands.map(([end, key, label]) => ({ end, key, label, totals: stats() }));
  const all = stats();
  return {
    add(value, pnl) {
      record(groups.find(group => value < group.end).totals, pnl);
      record(all, pnl);
    },
    groups() {
      return groups.filter(group => group.totals.trades);
    },
    // Each row is graded against every other trade in the table. A table always
    // has a best and a worst row, so the grade says whether that row stands out.
    rows() {
      return this.groups().map(({ key, label, totals }) => {
        const { strength, direction } = compareMeans(sample(totals), without(all, totals), 'picked');
        return { key, label, ...bucket(totals), evidence: strength, vs_rest: direction };
      });
    }
  };
}

function buckets(groups) {
  return Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, bucket(value)]));
}

// The currency converter walks each path, so highlights must own their money fields.
function sessionWindows(timezone, windows) {
  const stands = (direction, sign) => windows
    .filter(row => row.evidence !== 'none' && row.vs_rest === direction && row.total_pnl * sign > 0)
    .sort((a, b) => (b.total_pnl - a.total_pnl) * sign)[0];
  const best = stands('higher', 1), worst = stands('lower', -1);
  return {
    timezone, windows,
    best_window: best ? { ...best } : null,
    worst_window: worst ? { ...worst } : null
  };
}

// The cliff is the first later group that loses money and is clearly below
// everything entered before it.
function tradeFatigue(fatigue) {
  const buckets = fatigue.rows();
  const earlier = stats();
  for (const { key, totals } of fatigue.groups()) {
    if (earlier.trades && totals.net < 0) {
      const { strength, direction } = compareMeans(sample(totals), sample(earlier), 'picked');
      if (strength !== 'none' && direction === 'lower') {
        return { buckets, cliff_bucket: { ...buckets.find(row => row.key === key), evidence: strength } };
      }
    }
    for (const field of ['trades', 'net', 'sq']) earlier[field] += totals[field];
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
      const overnight = compareMeans(sample(hold.overnight), sample(hold.intraday));
      return {
        available, by_direction: available ? buckets(direction) : null,
        by_dte: dte.rows(), by_hold: available ? buckets(hold) : null,
        overnight_evidence: overnight.direction === 'lower' ? overnight.strength : 'none'
      };
    }
  };
}

function holdStats(profile) {
  const winners = [], losers = [], captures = [];
  let postExit = 0, runners = 0, gaveBackHalf = 0;
  return {
    add({ pnl, hold, validMfe, validPostExitMfe }) {
      if (hold > 0 && pnl !== 0) (pnl > 0 ? winners : losers).push(hold);
      if (pnl <= 0 || validMfe === null) return;
      if (validMfe > 0) {
        const kept = Math.min(100, pnl / validMfe * 100);
        captures.push(kept);
        if (kept < 50) gaveBackHalf++;
      }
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
      const longer = compareRanks(losers, winners);
      const gaveBack = majority(gaveBackHalf, captures.length);
      const ran = majority(runners, postExit);
      return {
        // Each grade covers one sentence: losers held longer than winners, most
        // winners gave back over half their peak, most winners kept running.
        hold_evidence: longer.direction === 'higher' ? longer.strength : 'none',
        capture_evidence: gaveBack.direction === 'higher' ? gaveBack.strength : 'none',
        runner_evidence: ran.direction === 'higher' ? ran.strength : 'none',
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
  // P&L grows with position size, so sizes are compared on return per dollar of position.
  const sizingReturn = { sized_up: stats(), same_size: stats() };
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
          const group = size >= 1.5 ? 'sized_up' : size <= 0.67 ? 'sized_down' : 'same_size';
          record(sizing[group], pnl);
          if (sizingReturn[group]) record(sizingReturn[group], pnl / trade.notional);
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
      if (trade.instrument === 'stock' && validMfe !== null) {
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
  const winners = noted.wins + unnoted.wins, losers = noted.losses + unnoted.losses;
  const tiltReference = tilt.after_win.trades >= MIN_GROUP.weak ? 'after_win' : 'fresh_day';
  const sizedUp = compareMeans(sample(sizingReturn.sized_up), sample(sizingReturn.same_size));
  return {
    big_win_giveback: {
      big_win_threshold: medianWin ? round(2 * medianWin) : null, ...buckets(giveback),
      big_win_evidence: compareMeans(sample(giveback.after_big_win), sample(giveback.after_normal_win)).strength,
      start_evidence: compareMeans(sample(giveback.after_green_start), sample(giveback.after_red_start)).strength
    },
    // Return on position size for sized-up entries against same-size entries.
    post_loss_sizing: { ...buckets(sizing), sized_up_evidence: sizedUp.strength, sized_up_vs_same: sizedUp.direction },
    session_windows: { ...sessionWindows(timezone, windows.rows()), has_tied_entries: hasTiedEntries },
    trade_fatigue: tradeFatigue(fatigue),
    hold_asymmetry: holds.result(),
    options_breakdown: options.result(),
    tilt_spiral: {
      ...buckets(tilt),
      // Win rate after 2+ losses against the calmer reference state.
      comparison: {
        reference: tiltReference,
        evidence: compareRates(tilt.after_two_plus_losses.wins, tilt.after_two_plus_losses.trades,
          tilt[tiltReference].wins, tilt[tiltReference].trades).strength
      }
    },
    post_loss_reentry: {
      same_symbol: bucket(postLossSameSymbol),
      different_symbol: bucket(postLossDiffSymbol),
      evidence: compareMeans(sample(postLossSameSymbol), sample(postLossDiffSymbol)).strength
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
      // How often a winner gets a note against how often a loser does. This is
      // what "journaling balance" means; the win rates above cannot show it.
      winning_trades: winners, winners_noted: noted.wins, winners_noted_pct: percent(noted.wins, winners),
      losing_trades: losers, losers_noted: noted.losses, losers_noted_pct: percent(noted.losses, losers),
      note_gap_evidence: compareRates(noted.losses, losers, noted.wins, winners).strength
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
      losers_stopped_out: res.losersStoppedOut,
      loser_stopout_cost: res.loserStopoutCost,
      flipped_profitable: actualNet <= 0 && res.net > 0
    };
  });

  const bestPositive = points
    .filter(p => p.delta_pnl > 0)
    .reduce((best, cur) => (!best || cur.delta_pnl > best.delta_pnl ? cur : best), null);

  return { ...base, optimal_stop: bestPositive ? { ...bestPositive } : null, points };
}

const stopChoice = (multiplier, percent = 0) => ({
  stop_cap_mode: percent ? 'percent' : 'fixed',
  stop_cap_multiplier: multiplier,
  stop_cap_percent: percent
});
// The first value in each dimension is off. Both stop modes share one
// dimension so a candidate cannot accidentally enable two caps.
const planDimensions = [
  [0, 1, 2, 3, 4].map(lockout_losses => ({ lockout_losses })),
  [false, true].map(skip_same_symbol_after_loss => ({ skip_same_symbol_after_loss })),
  [false, true].map(exclude_one_off_tickers => ({ exclude_one_off_tickers })),
  [0, 2, 3, 5].map(lock_in_big_win_multiplier => ({ lock_in_big_win_multiplier })),
  [0, 3, 5, 8, 10].map(max_trades_per_day => ({ max_trades_per_day })),
  [stopChoice(0), ...STOP_SWEEP_MULTIPLIERS.map(x => stopChoice(x)), ...STOP_SWEEP_PERCENTS.map(x => stopChoice(0, x))]
];

function findBestPlan(baseline, actual) {
  const { totalWinners, maeCoveredWinners, median } = baseline;
  const allowStops = totalWinners === 0 || maeCoveredWinners / totalWinners >= 0.2;
  const dimensions = allowStops ? planDimensions : planDimensions.slice(0, -1);
  const minRetained = Math.max(MIN_TRADES, Math.ceil(actual.trades * 0.25));
  const off = planDimensions.map(() => 0);
  const rulesForPlan = choices => Object.assign({ include_mae_stopouts: true },
    ...choices.map((choice, i) => planDimensions[i][choice]));
  const initial = { choices: off, rules: rulesForPlan(off), count: 0, result: actual };

  const evaluated = new Map([[off.join(','), initial]]);
  function evaluate(choices) {
    const key = choices.join(',');
    if (evaluated.has(key)) return evaluated.get(key);
    const rules = rulesForPlan(choices);
    const setting = rules.stop_cap_multiplier || rules.stop_cap_percent;
    const capFor = setting ? stopCap(rules.stop_cap_mode, setting, median).capFor : null;
    const result = replay(baseline, { ...rules, max_one_off_count: 2 }, capFor);
    const candidate = { choices, rules, count: choices.filter(Boolean).length, result };
    evaluated.set(key, candidate);
    return candidate;
  }
  function better(candidate, best) {
    if (candidate.result.trades < minRetained) return false;
    if (candidate.result.net !== best.result.net) return candidate.result.net > best.result.net;
    if (candidate.count !== best.count) return candidate.count < best.count;
    return candidate.result.trades > best.result.trades;
  }
  function optimizeDimension(seed, i) {
    let best = seed;
    for (let j = 0; j < dimensions[i].length; j++) {
      if (j === seed.choices[i]) continue;
      const choices = seed.choices.slice();
      choices[i] = j;
      const candidate = evaluate(choices);
      if (better(candidate, best)) best = candidate;
    }
    return best;
  }

  // Include every eligible standalone sweep point, then try two passes
  // from each seed. Reuse overlapping candidates across both searches.
  let bestSingle = initial;
  for (let i = 0; i < dimensions.length; i++) {
    const single = optimizeDimension(initial, i);
    if (better(single, bestSingle)) bestSingle = single;
  }
  let best = bestSingle;
  for (const seed of new Set([initial, bestSingle])) {
    let current = seed;
    for (let pass = 0; pass < 2; pass++) {
      const start = current;
      for (let i = 0; i < dimensions.length; i++) current = optimizeDimension(current, i);
      if (current === start) break;
    }
    if (better(current, best)) best = current;
  }
  const { rules, result } = best;
  const delta = round(result.net - actual.net);
  return {
    available: best.count > 0 && delta > 0,
    mae_verified: Boolean(rules.stop_cap_multiplier || rules.stop_cap_percent) &&
      totalWinners > 0 && maeCoveredWinners === totalWinners,
    stop_excluded_for_low_mae: !allowStops,
    // Rule combinations replayed in the search, not counting "no rules". The
    // winner is picked on the same trades it is scored on, so the UI says so.
    plans_tested: evaluated.size - 1,
    rules,
    simulated_pnl: result.net,
    delta_pnl: delta,
    flipped_profitable: actual.net <= 0 && result.net > 0,
    trades_kept: result.trades,
    trades_removed: actual.trades - result.trades,
    losses_capped: result.capped,
    winners_stopped_out: result.winnersStoppedOut
  };
}

// Every threshold the simulator offers. The comparison table runs each one so a
// row's threshold picker can show real numbers without another request.
const exitModels = [
  { strategy: 'fixed_target', values: [1, 1.5, 2, 2.5, 3, 4], label: n => `Fixed Target (${n}R)` },
  { strategy: 'breakeven_stop', values: [0.5, 1, 1.5, 2], label: n => `Breakeven Stop (+${n}R → breakeven)` },
  { strategy: 'partial_scale', values: [1, 1.5, 2, 3], label: n => `Partial Scale-Out (50% at ${n}R)` },
  { strategy: 'trailing_stop', values: [25, 35, 50], label: n => `Trailing Floor (${n}% max giveback)` }
].flatMap(({ strategy, values, label }) => values.map(param => ({
  strategy, param, label: label(param), default: param === exitLimits[strategy].initial
})));

// Rules ported from the old Analytics what-if card. Each is null when the
// history has nothing for it to act on, and the page hides that row.
function extraRules(baseline, rules, exclusion) {
  const { cutoffValues: values, tagOptions, playbook, worstSymbol, worstHour } = baseline;
  const cutoff = rules.entry_cutoff_minute || (values.length ? nearest(values, DEFAULT_CUTOFF_MINUTE) : 0);
  // Keep an active setting selectable even when the new range has no such option.
  const cutoffChoices = cutoff && !values.includes(cutoff) ? [...values, cutoff].sort((a, b) => a - b) : values;
  const tags = rules.skip_tag && !tagOptions.some(option => option.tag === rules.skip_tag)
    ? [...tagOptions, { tag: rules.skip_tag, trade_count: 0 }] : tagOptions;
  const tag = rules.skip_tag || tags[0]?.tag;
  return {
    entry_cutoff: cutoffChoices.length ? {
      enabled_value: cutoff, values: cutoffChoices, ...exclusion({ entry_cutoff_minute: cutoff })
    } : null,
    skip_tag: tags.length ? {
      enabled_value: tag,
      options: tags.map(option => ({ ...option, delta_pnl: exclusion({ skip_tag: option.tag }).delta_pnl })),
      ...exclusion({ skip_tag: tag })
    } : null,
    skip_broken_playbook: playbook.reviewed ? {
      reviewed_trades: playbook.reviewed, broken_trades: playbook.broken, score_threshold: BROKEN_PLAYBOOK_SCORE,
      ...exclusion({ skip_broken_playbook: true })
    } : null,
    skip_worst_symbol: worstSymbol ? {
      symbol: worstSymbol.key, trade_count: worstSymbol.trades, total_pnl: round(worstSymbol.net),
      ...exclusion({ skip_worst_symbol: true })
    } : null,
    skip_worst_hour: worstHour ? {
      hour: worstHour.key, trade_count: worstHour.trades, total_pnl: round(worstHour.net),
      ...exclusion({ skip_worst_hour: true })
    } : null
  };
}

function simulateTrades(trades, options = {}) {
  const baseline = prepare(trades, options.timezone);
  const { median, symbols, totalWinners, maeCoveredWinners } = baseline;
  const rules = rulesFor(options, median, baseline.medianWin);
  if (trades.length < MIN_TRADES) {
    return {
      ready: false, profile: null, trade_count: trades.length, min_trades_required: MIN_TRADES, rules, summary: null,
      best_plan: null, exit_comparison: null, exit_analysis: null,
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
  const exitAnalysis = { mfe_covered_trades: baseline.mfeCoveredTrades, total_trades: trades.length };
  const exitsApply = baseline.mfeCoveredTrades > 0 && (median > 0 || (mode === 'percent' && setting > 0));
  const compareExits = exitsApply && baseline.mfeCoveredTrades >= 5;

  const guardrailsNet = exitsApply && rules.exit_param
    ? replay(baseline, { ...rules, exit_strategy: 'none', exit_param: null }, activeCap.capFor, false, rules.include_mae_stopouts).net
    : simulated.net;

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
    best_plan: findBestPlan(baseline, actual),
    exit_analysis: exitAnalysis,
    exit_comparison: {
      ...exitAnalysis,
      available: compareExits && !rules.stop_loss_percent,
      unit_r_amount: mode === 'percent' ? null : activeCap.amount ?? round(median),
      models: exitsApply && !rules.stop_loss_percent ? exitModels.map(model => {
        const { strategy, param } = model;
        const modelRules = { ...rules, exit_strategy: strategy, exit_param: param };
        const result = replay(baseline, modelRules, activeCap.capFor, false, rules.include_mae_stopouts);
        return {
          ...model, ...impact(result), exit_delta_pnl: round(result.net - guardrailsNet),
          trades_modified: result.exitTradesModified,
          gains_added: result.exitGainsAdded,
          upside_capped: result.exitUpsideCapped,
          path_caveat: strategy === 'breakeven_stop' || strategy === 'trailing_stop'
        };
      }) : []
    },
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
      losers_stopped_out: simulated.losersStoppedOut,
      loser_stopout_cost: simulated.loserStopoutCost,
      mae_covered_winners: maeCoveredWinners,
      total_winners: totalWinners,
      exit_trades_modified: simulated.exitTradesModified,
      exit_gains_added: simulated.exitGainsAdded,
      exit_upside_capped: simulated.exitUpsideCapped,
      trades_affected: actual.trades - simulated.trades + simulated.capped + simulated.winnersStoppedOut + simulated.losersStoppedOut + simulated.exitTradesModified + simulated.exits.changed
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
        winner_stopout_cost: stopped.winnerStopoutCost,
        losers_stopped_out: stopped.losersStoppedOut,
        loser_stopout_cost: stopped.loserStopoutCost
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
      daily_trade_cap: { enabled_value: maxTrades, ...exclusion({ max_trades_per_day: maxTrades }) },
      ...extraRules(baseline, rules, exclusion)
    },
    stop_sweep: stopSweep,
    diagnostics: diagnostics(baseline)
  };
}

class DisciplineSimulatorService {
  static async getDisciplineSimulator(userId, tradeFilters = {}, options = {}) {
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, tradeFilters);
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
        (t.notes IS NOT NULL AND length(trim(t.notes)) > 0) AS has_notes,
        t.tags, pr.review_type, pr.adherence_score AS review_adherence_score, pr.followed_plan AS review_followed_plan
      FROM trades t
      LEFT JOIN LATERAL (
        SELECT r.review_type, r.adherence_score, r.followed_plan
        FROM trade_playbook_reviews r
        WHERE r.trade_id = t.id AND r.user_id = t.user_id
        ORDER BY (r.review_type = 'adherence') DESC, r.reviewed_at DESC NULLS LAST
        LIMIT 1
      ) pr ON true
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
