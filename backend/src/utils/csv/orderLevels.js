'use strict';

/**
 * Reads a trade's original stop and target from the unfilled and exit orders
 * in an order-history export.
 *
 * Exports show an order's last price, not its history, so a stop that was
 * trailed or moved to breakeven looks like any other. A wrong stop is worse
 * than none (it sets the R-multiple), so a level only counts when it
 *  - closes the position (opposite side),
 *  - was set no earlier than the entry order and soon after the entry fill,
 *  - was still alive when the position opened, and
 *  - sits on the correct side of the entry price.
 */

// How long after the entry a level still belongs to the original plan. Where the
// export gives the time of the last change instead of the placing time, only a
// level untouched since the entry qualifies: stops get moved within a minute.
const SETUP_WINDOW_MS = 5 * 60 * 1000;
const UNCHANGED_WINDOW_MS = 15 * 1000;
// Closer than this is a breakeven stop, not the risk taken at entry.
const MIN_STOP_DISTANCE = 0.0001;

const toMs = value => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

function orderKind(type) {
  const name = String(type || '').toLowerCase().replace(/[^a-z]/g, '');
  if (name.includes('trail')) return null; // the export holds its last price only
  if (name.includes('takeprofit') || name === 'limit') return 'target';
  if (name.startsWith('stop')) return 'stop';
  return null;
}

/**
 * @param {Object} row type, action, stopPrice, limitPrice, quantity, setAt
 *   (when it was placed, or last changed if setAtIsLastChange), endedAt,
 *   account, status
 */
function toOrder(row) {
  if (/reject/i.test(row.status || '')) return null;
  const kind = orderKind(row.type);
  const price = Number(kind === 'stop' ? row.stopPrice : row.limitPrice);
  return {
    kind: kind && price > 0 ? kind : null,
    action: row.action,
    price,
    quantity: Math.abs(Number(row.quantity)) || 0,
    setAt: toMs(row.setAt),
    window: row.setAtIsLastChange ? UNCHANGED_WINDOW_MS : SETUP_WINDOW_MS,
    endedAt: toMs(row.endedAt),
    filled: /^filled$/i.test(String(row.status || '').trim()),
    account: row.account || null
  };
}

/** Is `price` where a stop (or target) for this trade belongs? */
function isOnCorrectSide(kind, price, trade) {
  const entry = Number(trade.entryPrice);
  if (!(price > 0) || !(entry > 0)) return false;
  const below = price < entry;
  const wanted = (trade.side === 'long') === (kind === 'stop');
  if (price === entry || below !== wanted) return false;
  return kind !== 'stop' || Math.abs(price - entry) / entry >= MIN_STOP_DISTANCE;
}

function findLevel(kind, trade, orders) {
  const entry = toMs(trade.entryTime);
  if (entry === null) return null;
  const exit = trade.exitTime ? toMs(trade.exitTime) : Infinity;
  const entryAction = trade.side === 'long' ? 'buy' : 'sell';
  const sameAccount = order => !order.account || !trade.accountIdentifier || order.account === trade.accountIdentifier;

  // Bracket legs carry the entry order's time, which precedes its fill.
  const entryPlaced = orders
    .filter(o => o.filled && o.action === entryAction && o.endedAt === entry && o.setAt !== null && o.setAt <= entry && sameAccount(o))
    .reduce((earliest, o) => Math.min(earliest, o.setAt), entry);

  return orders
    .filter(o => o.kind === kind && o.action !== entryAction && sameAccount(o) &&
      o.setAt !== null && o.setAt >= entryPlaced && o.setAt <= Math.min(entry + o.window, exit) &&
      (o.endedAt === null || o.endedAt >= entry) &&
      isOnCorrectSide(kind, o.price, trade))
    // The first level set; for several at once, the one covering most of the position.
    .sort((a, b) => a.setAt - b.setAt || b.quantity - a.quantity)[0]?.price ?? null;
}

/**
 * Set stopLoss / takeProfit on new trades. Positions that already exist keep
 * what is stored: the trader may have entered it by hand.
 */
function applyOrderLevels(trades, rows) {
  const orders = rows.map(toOrder).filter(Boolean);
  for (const trade of trades) {
    if (trade.isExistingPosition || trade.isUpdate) continue;
    const stop = findLevel('stop', trade, orders);
    const target = findLevel('target', trade, orders);
    if (stop !== null) trade.stopLoss = stop;
    if (target !== null) trade.takeProfit = target;
    if (stop !== null || target !== null) trade.levelsFromOrders = true;
  }
}

/**
 * Trades merged by time gap get a new average entry. Average their levels the
 * same way; if one of them had no level, the merged trade has none either.
 */
function mergeOrderLevels(group, trade) {
  if (!group.levelsFromOrders && !trade.levelsFromOrders) return;
  const a = Number(group.quantity), b = Number(trade.quantity);
  for (const field of ['stopLoss', 'takeProfit']) {
    group[field] = group[field] != null && trade[field] != null
      ? Number(((group[field] * a + trade[field] * b) / (a + b)).toFixed(8))
      : null;
  }
  group.levelsFromOrders = true;
}

/** How many imported trades carry a level read from the order history. */
function countOrderLevels(trades) {
  const read = trades.filter(trade => trade?.levelsFromOrders);
  const stops = read.filter(trade => trade.stopLoss != null).length;
  const targets = read.filter(trade => trade.takeProfit != null).length;
  return stops || targets ? { stops, targets } : null;
}

module.exports = { applyOrderLevels, mergeOrderLevels, countOrderLevels };
