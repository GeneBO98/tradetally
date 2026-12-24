// Works out the true result of closed trades that older versions saved wrong.
// Pure: each plan returns the values to save, or null when the stored data does
// not prove a better answer. positionRepair does the reading and writing.
const { computeTradePnl, deriveAction, hasGroupedShape, isBuyAction, isSellAction } = require('../services/pnlEngine');
const { parseExecutions, toEpochSeconds } = require('./tradeFills');
const { fillExitEvents, fillPnlGap } = require('./executionPnlByDate');
const { parseInstrumentData } = require('./csv/shared');
const { getFuturesTickSize } = require('./futuresUtils');
const { addQuantity, normalizePositionQuantity } = require('./tradeQuantity');

const number = value => Number(value) || 0;
const close = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
const isStock = trade => (trade.instrument_type || 'stock') === 'stock';
const native = trade => Number(trade.exchange_rate ?? 1) === 1 && (trade.original_currency || 'USD') === 'USD';
const percent = (pnl, notional) => (notional > 0 ? pnl / notional * 100 : null);

/** Buys, sells and cash of plain fills in time order, or null if one cannot be read. */
function tally(executions, side) {
  if (!executions.length || hasGroupedShape(executions)) return null;
  const fills = [];
  for (const fill of executions) {
    const action = deriveAction(fill, side);
    const quantity = Math.abs(normalizePositionQuantity(fill.quantity));
    const time = toEpochSeconds(fill.datetime ?? fill.time ?? fill.exitTime ?? fill.exit_time ?? fill.entryTime ?? fill.entry_time);
    const buy = isBuyAction(action);
    const entry = fill.entryPrice ?? fill.entry_price;
    const exit = fill.exitPrice ?? fill.exit_price;
    const price = fill.price ?? (buy === (side === 'long') ? entry ?? exit : exit ?? entry);
    if (price == null || !quantity || time === null || buy === isSellAction(action)) return null;
    fills.push({ fill, buy, quantity, time, value: Number(price) * quantity });
  }
  fills.sort((a, b) => a.time - b.time);
  const sum = (buy, field) => fills.filter(item => item.buy === buy).reduce((total, item) => addQuantity(total, item[field]), 0);
  const [bought, sold, paid, received] = [sum(true, 'quantity'), sum(false, 'quantity'), sum(true, 'value'), sum(false, 'value')];
  return { fills, bought, sold, cash: received - paid, average_buy: paid / bought, average_sell: received / sold };
}

/**
 * Trades whose fills are complete but whose prices or profit were saved wrong,
 * such as shorts imported with the entry and exit the wrong way round. Every
 * share bought was sold, so the cash that changed hands is the result whatever
 * order the fills came in.
 */
function planFromCash(trade, timezone) {
  const executions = parseExecutions(trade.executions).filter(Boolean);
  const book = isStock(trade) && native(trade) && trade.entry_price != null && trade.pnl != null ? tally(executions, trade.side) : null;
  if (!book || !book.bought || book.bought !== book.sold || book.bought !== Number(trade.quantity)) return null;
  const { side } = trade;
  const [entry_price, exit_price] = side === 'long' ? [book.average_buy, book.average_sell] : [book.average_sell, book.average_buy];
  const { aggregate, annotatedExecutions } = computeTradePnl({ side, instrumentType: 'stock', executions,
    fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone, tradeId: trade.id });
  const commission = number(trade.commission);
  const fees = number(trade.fees);
  const pnl = book.cash - commission - fees;
  const same = (a, b) => close(Number(a), b, Math.abs(b) * 1e-5 + 1e-4);
  const swapped = same(trade.entry_price, exit_price) && same(trade.exit_price, entry_price) && !same(entry_price, exit_price);
  // A difference no larger than the costs can be a cost one of the two left out.
  if (!swapped && close(pnl, Number(trade.pnl), 0.02 + Math.abs(commission + fees) + Math.abs(aggregate.commission + aggregate.fees))) return null;
  return { entry_price, exit_price, commission, fees, pnl, pnl_percent: percent(pnl, entry_price * book.bought), executions: annotatedExecutions };
}

/**
 * Futures that were saved as shares, so a point counted as one dollar. Many
 * files also give a result for each row. When those results fit the contract's
 * point value less a normal cost, both are right. Without them, the stored
 * profit has to be exactly what counting a point as one dollar gives.
 */
function planContract(trade, timezone) {
  const stored = parseExecutions(trade.executions).filter(Boolean);
  const { side, quantity: size, entry_price: entry, exit_price: exit } = trade;
  const legs = stored.length ? stored : [{ side, quantity: Number(size), entry_price: entry, exit_price: exit }];
  if (!isStock(trade) || !native(trade)) return null;
  const contract = parseInstrumentData(trade.symbol);
  const point_value = contract.instrumentType === 'future' ? contract.pointValue : null;
  if (!point_value) return null;
  const tick_size = getFuturesTickSize(contract.underlyingAsset);
  const file = hasGroupedShape(legs) && legs.every(leg => leg.pnl != null) ? fromFile(legs, trade.side, point_value, tick_size) : null;
  const value = (pointValue, executions) => computeTradePnl({ side: trade.side, instrumentType: 'future', pointValue, executions,
    fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone, tradeId: trade.id });
  const { aggregate, annotatedExecutions } = value(point_value, file?.legs || legs);
  const closed = trade.exit_price != null;
  if (aggregate.is_fully_closed !== closed || aggregate.quantity !== Number(trade.quantity)) return null;
  if (!file?.proven) {
    // Two contracts under one symbol, such as ES and NQ, sit far apart in price.
    if (closed && Math.abs(Math.log(aggregate.exit_price / aggregate.entry_price)) > Math.log(1.25)) return null;
    if (!close(number(value(1, legs).aggregate.pnl), number(trade.pnl), 0.02)) return null;
  }
  const { entry_price, exit_price, quantity, commission, fees, pnl, pnl_percent } = aggregate;
  return { entry_price, exit_price, quantity, commission, fees, pnl, pnl_percent, executions: stored.length ? annotatedExecutions : stored, instrument_type: 'future',
    point_value, tick_size, underlying_asset: contract.underlyingAsset, contract_month: contract.contractMonth, contract_year: contract.contractYear };
}

/** The legs with the cost and direction each file result implies, or null if one does not fit. */
function fromFile(legs, side, point_value, tick_size) {
  let proven = false;
  const fitted = [];
  for (const leg of legs) {
    const [entry, exit, quantity] = [leg.entryPrice ?? leg.entry_price, leg.exitPrice ?? leg.exit_price, Math.abs(number(leg.quantity))];
    if (entry == null || exit == null || !quantity) return null;
    // Files round prices, which moves each side by up to half a cent or half a tick.
    const rounding = Math.min(0.01, tick_size) * point_value * quantity + 0.01;
    const own = leg.side || side;
    // Some files list longs and shorts together and were all read as one side.
    const fit = [own, own === 'short' ? 'long' : 'short'].map(direction => {
      const gross = (exit - entry) * (direction === 'short' ? -1 : 1) * quantity * point_value;
      return { direction, gross, cost: gross - leg.pnl };
    }).find(({ cost }) => cost >= -rounding && cost <= 15 * quantity + rounding);
    if (!fit) return null;
    // A flat leg fits any point value, so at least one has to prove it.
    if (Math.abs(fit.gross) > fit.cost + rounding) proven = true;
    fitted.push({ ...leg, side: fit.direction, commission: fit.cost < 0.005 ? 0 : fit.cost, fees: 0 });
  }
  return { legs: fitted, proven };
}

/** A sale (or a buy to cover) saved with no opening fill, so its proceeds counted as profit. */
function planUnknownCost(trade) {
  const executions = parseExecutions(trade.executions).filter(Boolean);
  if (trade.entry_price != null || trade.exit_price == null || trade.pnl == null) return null;
  const book = tally(executions, trade.side);
  if (!book || (book.bought && book.sold)) return null;
  return { side: book.sold ? 'long' : 'short', entry_price: null, pnl: null, pnl_percent: null, r_value: null,
    executions: executions.map(fill => ({ ...fill, realized_pnl: null, gross_realized_pnl: null })) };
}

/** A closed trade in which the shares bought and sold differ. */
function isUnbalanced(trade) {
  const book = tally(parseExecutions(trade.executions).filter(Boolean), trade.side);
  return Boolean(book && book.bought !== book.sold);
}

/**
 * One position from closed trades of one symbol that are each missing shares
 * the others have. Some fills carry only a date, so their order is unknown, but
 * once every share bought was sold the cash is the result in any order. The
 * first trade decides the side. Null unless the fills cancel out exactly.
 */
function planJoined(trades, timezone) {
  const { side } = trades[0];
  const owner = new Map();
  const executions = [];
  for (const trade of trades) {
    const book = isStock(trade) && native(trade) ? tally(parseExecutions(trade.executions).filter(Boolean), trade.side) : null;
    if (!book) return null;
    for (const { fill: { type, ...fill }, buy, quantity, time, value } of book.fills) {
      // The same fill in two trades would count twice. Repeats within one are partial fills.
      const key = [fill.orderId, time, buy, quantity, value].join('|');
      if (fill.orderId && (owner.get(key) || trade.id) !== trade.id) return null;
      owner.set(key, trade.id);
      executions.push({ ...fill, side: undefined, action: buy ? 'buy' : 'sell' });
    }
  }
  const book = tally(executions, side);
  if (!book.bought || book.bought !== book.sold) return null;
  const sum = field => trades.reduce((total, trade) => total + number(trade[field]), 0);
  const [commission, fees] = [sum('commission'), sum('fees')];
  const [entry_price, exit_price] = side === 'long' ? [book.average_buy, book.average_sell] : [book.average_sell, book.average_buy];
  const pnl = book.cash - commission - fees;
  const { annotatedExecutions } = computeTradePnl({ side, instrumentType: 'stock', executions: book.fills.map(item => item.fill),
    fallbackCommission: commission, fallbackFees: fees, timezone, tradeId: trades[0].id });
  const times = field => trades.map(trade => new Date(trade[field]).getTime()).filter(Number.isFinite);
  return { side, quantity: book.bought, entry_price, exit_price, commission, fees, pnl, pnl_percent: percent(pnl, entry_price * book.bought),
    executions: annotatedExecutions, exit_time: new Date(Math.max(...times('exit_time'))).toISOString() };
}

/**
 * Why a closed trade's profit cannot be confirmed from what was stored, or null.
 * `bought` and `sold` are there when some fills are missing.
 */
function unprovenProfit(trade, timezone) {
  if (trade.exit_price == null || !native(trade)) return null;
  const contract = isStock(trade) && /\d/.test(trade.symbol) ? parseInstrumentData(trade.symbol) : {};
  if (contract.pointValue > 0) return { problem: 'contract', kind: 'futures contract' };
  if (contract.instrumentType === 'option') return { problem: 'contract', kind: 'option contract' };
  const executions = parseExecutions(trade.executions).filter(Boolean);
  if (!executions.length) return null;
  if (trade.entry_price == null) return trade.pnl == null ? { problem: 'no_opening' } : null;
  if (trade.pnl == null) return null;
  const pnl = Number(trade.pnl);
  const row = { ...trade, executions };
  if (Math.abs(fillPnlGap(row, fillExitEvents(row, timezone))) <= 1) return null;
  if (hasGroupedShape(executions)) {
    // A leg without an exit time has a result but no day to show it on.
    const results = executions.map(leg => leg.pnl ?? leg.realized_pnl);
    return results.every(value => value != null) && close(results.reduce((sum, value) => sum + Number(value), 0), pnl, 1)
      ? null : { problem: 'prices' };
  }
  const book = tally(executions, trade.side);
  if (!book) return { problem: 'prices' };
  if (book.bought !== book.sold) return { problem: 'fills', bought: book.bought, sold: book.sold };
  const multiplier = trade.instrument_type === 'option' ? number(trade.contract_size) || 100
    : trade.instrument_type === 'future' ? number(trade.point_value) : 1;
  const costs = number(trade.commission) + number(trade.fees);
  return close(book.cash * multiplier - costs, pnl, 1 + Math.abs(costs)) ? null : { problem: 'prices' };
}

module.exports = { planFromCash, planContract, planUnknownCost, planJoined, isUnbalanced, unprovenProfit };
