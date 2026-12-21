const { normalizeFills, parseExecutions, toEpochSeconds } = require('./tradeFills');
const { history } = require('../services/splitHistory');
const { rawFill } = require('./splitFills');

const day = seconds => new Date(seconds * 1000).toISOString().slice(0, 10);
const distance = (a, b) => Math.abs(Math.log(a / b));

function rescale(bar, factor) {
  if (factor === 1) return bar;
  const result = { ...bar };
  for (const field of ['open', 'high', 'low', 'close']) {
    if (bar[field] != null) result[field] = Number(bar[field]) * factor;
  }
  if (bar.volume != null) result.volume = Number(bar.volume) / factor;
  return result;
}

// Prices are expressed per entry-day share. A 2:1 event doubles the
// price of a subsequent raw print in that unit and halves its quantity.
// Fully adjusted series have one factor. Cached series can be adjusted
// through an earlier event, so try each possible adjustment cutoff.
function reconcile(trade, bars, events) {
  const unchanged = { trade, bars, scale: 1 };
  if (!events.length || !bars.length) return unchanged;
  const entry = toEpochSeconds(trade.entry_time || trade.trade_date);
  const exit = toEpochSeconds(trade.exit_time);
  if (!entry || !(trade.entry_price > 0)) return unchanged;
  const start = day(entry);
  const end = exit ? day(exit) : day(Date.now() / 1000);
  const times = bars.map(b => toEpochSeconds(b.time ?? b.timestamp));
  if (times.some((t, i) => !t || (i && t < times[i - 1]))) throw Error('Invalid split candle timestamps');
  const dates = times.map(day);
  const actions = events.filter(e => e.date > (dates[0] < start ? dates[0] : start));
  if (!actions.length) return unchanged;
  const cumulative = date => actions.reduce((r, e) => e.date <= date ? r * e.ratio : r, 1);
  let basis = cumulative(trade.split_adjusted ? end : start);
  const factor = date => cumulative(date) / basis;
  const crossing = actions.some(e => e.date > start && e.date <= end);
  // Positions adjusted for a split keep the broker's own units alongside. Those
  // are what the reported dates and prices below are checked against.
  const reported = { ...trade, executions: parseExecutions(trade.executions).map(rawFill) };
  const actual = normalizeFills(reported, false);
  const hasExecutions = actual.length > 0;
  const raw = hasExecutions ? actual : normalizeFills(trade);
  const opening = trade.side === 'short' ? 'sell' : 'buy';
  const signed = f => f.action === opening ? f.quantity : -f.quantity;
  if (crossing && exit && !hasExecutions) throw Error('Split inside position without executions');

  let fills = raw;
  let adjusted = trade;
  if (crossing && hasExecutions) {
    if (exit && (Math.abs(raw[0].time - entry) > 1 || Math.abs(raw.at(-1).time - exit) > 1)) {
      throw Error('Incomplete split execution coverage');
    }
    fills = raw.map(f => {
      const multiplier = factor(day(f.time));
      return { ...f, price: f.price * multiplier, quantity: f.quantity / multiplier };
    });
    // Some brokers restate both legs in post-split units. Only accept
    // that interpretation if quantities net to zero without adjustment,
    // and every fill can be verified on that same basis below.
    function balanced(list) {
      let balance = 0;
      for (const f of list) {
        balance += signed(f);
        if (balance < -1e-7) return false;
      }
      return !exit || Math.abs(balance) < 1e-7;
    }
    if (!balanced(fills)) {
      if (!exit || !balanced(raw)) throw Error('Unbalanced split executions');
      basis = cumulative(end);
      fills = raw;
    }
    const entries = fills.filter(f => f.action === opening);
    const exits = fills.filter(f => f.action !== opening);
    const total = list => list.reduce((n, f) => n + f.quantity, 0);
    const average = list => list.reduce((n, f) => n + f.price * f.quantity, 0) / total(list);
    if (!entries.length || (exit && !exits.length)) throw Error('Missing split executions');
    adjusted = { ...trade, entry_price: average(entries), quantity: total(entries),
      exit_price: exit ? average(exits) : trade.exit_price };
  }

  const anchors = fills.filter(f => f.price > 0 && day(f.time) >= dates[0] &&
    day(f.time) <= dates.at(-1)).map(f => {
    let i = 0;
    while (i + 1 < times.length && times[i + 1] <= f.time) i++;
    return { i, price: f.price };
  });
  // Daily APIs sometimes omit the entry day when queried mid-session.
  if (!anchors.length) throw Error('No fills inside split price history');
  const restated = crossing && hasExecutions && fills === raw;
  if (restated && anchors.length !== raw.length) throw Error('Unbalanced split executions');
  // Calculate the factor once per actual trading date.
  const factors = new Map([...new Set([...dates, ...actions.map(e => e.date)])].map(d => [d, factor(d)]));
  const boundaries = dates.flatMap((d, i) => i && actions.some(e =>
    dates[i - 1] < e.date && e.date <= d) ? [i] : []);
  let best;
  for (const cutoff of ['', ...actions.map(e => e.date)]) {
    const multipliers = dates.map(d => factors.get(d < cutoff ? cutoff : d));
    const errors = anchors.map(({ i, price }) => {
      const bar = bars[i];
      const nearest = Math.min(Number(bar.high), Math.max(Number(bar.low), price / multipliers[i]));
      return distance(nearest * multipliers[i], price);
    });
    let score = errors.reduce((a, b) => a + b, 0) / errors.length;
    // Use continuity only at actual split boundaries, never smooth away
    // unrelated market moves or select a ratio from price magnitude alone.
    for (const i of boundaries) {
      const before = bars[i-1].close * multipliers[i-1];
      const after = (bars[i].open || bars[i].close) * multipliers[i];
      if (before > 0 && after > 0) score += distance(before, after) / 2;
    }
    if (!best || score < best.score) best = { multipliers, score, errors };
  }
  if (restated && best.errors.some(e => e > Math.log(1.05))) throw Error('Unbalanced split executions');
  if (!Number.isFinite(best.score) || best.errors.some(e => e > Math.log(1.25))) {
    throw Error('Split history does not match execution prices');
  }
  const normalized = bars.map((bar, i) => rescale(bar, best.multipliers[i]));
  return { trade: adjusted, bars: normalized, fills, crossing, scale: 1 / best.multipliers[0] };
}

async function align(trade, bars) {
  if (!bars?.length) return { trade, bars, scale: 1 };
  const events = await history(trade, toEpochSeconds(bars[0].time ?? bars[0].timestamp));
  return reconcile(trade, bars, events);
}

// Mark only shares actually held at each point. At a partial exit realized
// cash stays in the running P&L. The post-exit counterfactual retains the
// position just before final liquidation.
function excursions({ fills, bars, trade }, daily) {
  const exit = toEpochSeconds(trade.exit_time);
  const timestamp = bar => toEpochSeconds(bar.time);
  const key = t => daily ? day(t) : t;
  let cash = 0, shares = 0, mae = 0, mfe = 0, index = 0;
  const mark = price => {
    const value = cash + price * shares;
    mae = Math.max(mae, -value);
    mfe = Math.max(mfe, value);
  };
  for (const bar of bars) {
    const time = key(timestamp(bar));
    while (index < fills.length && key(fills[index].time) <= time) {
      const f = fills[index++];
      mark(f.price);
      if (f.time === exit && f.action === (trade.side === 'short' ? 'buy' : 'sell')) continue;
      const change = f.action === 'buy' ? f.quantity : -f.quantity;
      cash -= f.price * change;
      shares += change;
    }
    mark(bar.low);
    mark(bar.high);
  }
  while (index < fills.length) mark(fills[index++].price);
  if (![mae, mfe].every(Number.isFinite)) throw Error('Invalid split excursion');
  return { mae, mfe };
}
module.exports = { reconcile, align, excursions };
