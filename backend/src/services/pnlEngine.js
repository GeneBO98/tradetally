const { normalizePositionQuantity, addQuantity } = require('../utils/tradeQuantity');
/**
 * Canonical P&L Engine
 *
 * Single source of truth for per-execution and per-trade P&L. Every write path
 * (CSV import, broker sync, manual edit, addFill, restore) must run executions
 * through this engine before persisting. Every read path then consumes the
 * stored `realized_pnl` and `exit_date` fields written by this engine instead
 * of recomputing.
 *
 * Pure / stateless — no DB access, no I/O. Timezone is passed in.
 */

const { getDateFormatter } = require('../utils/dateFormatter');

function parseNumeric(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeAction(value) {
  return String(value || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
}

function isBuyAction(action) {
  return /\b(buy|bot|long)\b/.test(action);
}

function isSellAction(action) {
  return /\b(sell|sold|short|sld)\b/.test(action);
}

function multiplierFor(instrumentType, contractSize, pointValue) {
  if (instrumentType === 'future') {
    const pv = parseNumeric(pointValue);
    if (pv == null || !Number.isFinite(pv) || pv <= 0) {
      throw new Error('Futures point value is unknown or invalid. Supply the contract multiplier before calculating P&L.');
    }
    return pv;
  }
  if (instrumentType === 'option') {
    const cs = parseNumeric(contractSize);
    return cs != null && cs > 0 ? cs : 100;
  }
  return 1;
}

// A closing fill can carry its position's entryTime/entryPrice beside its own
// exitTime/exitPrice (Questrade partial closes). Read a fill's own side first.
function getExecutionTimestamp(execution, opening = true) {
  if (execution.datetime) return execution.datetime;
  const entry = execution.entryTime || execution.entry_time;
  const exit = execution.exitTime || execution.exit_time;
  return (opening ? entry || exit : exit || entry) || null;
}

function getExecutionPrice(execution, opening) {
  const entry = execution.entryPrice ?? execution.entry_price;
  const exit = execution.exitPrice ?? execution.exit_price;
  return parseNumeric(execution.price ?? (opening ? entry ?? exit : exit ?? entry));
}

function parseTimestampMs(value) {
  if (!value) return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

// Returns epoch ms for a parseable, plausibly-dated timestamp, or null otherwise.
// Use this (not parseTimestampMs) when choosing the earliest entry / latest exit:
//   - parseTimestampMs maps bad values to MAX_SAFE_INTEGER, which always wins the
//     "latest" comparison and would let an unparseable string (e.g. "24-03-12")
//     get written verbatim into a timestamp column.
//   - Date.parse accepts absurd years like a corrupted "0024-03-12" (a mangled
//     "2024"); selecting it would overwrite good data and, once formatted by
//     dateInTimezone, yields an out-of-range date string. Reject those here so a
//     corrupt timestamp is never chosen and COALESCE preserves the stored value.
const MIN_PLAUSIBLE_YEAR = 1900;
const MAX_PLAUSIBLE_YEAR = 9999;
function toEpochMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const year = new Date(ms).getUTCFullYear();
  if (year < MIN_PLAUSIBLE_YEAR || year > MAX_PLAUSIBLE_YEAR) return null;
  return ms;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function dateInTimezone(value, timezone) {
  if (!value) return null;
  const str = String(value);
  if (ISO_DATE.test(str)) return str;
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    const formatter = getDateFormatter(timezone || 'UTC');
    const formatted = formatter.format(parsed);
    if (ISO_DATE.test(formatted)) return formatted;

    // Other ICU layouts and short years need explicit parts. An unpadded
    // year like "24-03-12" can fail when cast to a database date.
    const parts = formatter.formatToParts(parsed);
    const part = (type) => parts.find((p) => p.type === type)?.value || '';
    const year = part('year').padStart(4, '0');
    return `${year}-${part('month')}-${part('day')}`;
  } catch {
    return parsed.toISOString().split('T')[0];
  }
}

function hasGroupedShape(executions) {
  // True grouped only when EVERY execution carries entryPrice/entry_price
  // (Lightspeed round-trip records, broker-sync grouped legs). IBKR partial-close
  // importers decorate just the closing fill with entryPrice/exitPrice — those
  // arrays still have a plain opening fill, so they must run through fill-based
  // FIFO so the opening fill's commission gets matched correctly.
  if (executions.length === 0) return false;
  return executions.every((e) => e && (
    e.entryPrice !== undefined ||
    e.entry_price !== undefined
  ));
}

function actionFromLegType(type, tradeSide) {
  const t = String(type || '').toLowerCase();
  if (t === 'entry') return tradeSide === 'short' ? 'sell' : 'buy';
  if (t === 'exit') return tradeSide === 'short' ? 'buy' : 'sell';
  return '';
}

function deriveAction(execution, tradeSide) {
  const explicit = execution.action || execution.side;
  const typeAction = actionFromLegType(execution.type, tradeSide);
  if (explicit) {
    const normalized = normalizeAction(explicit);
    // A `side` of long/short is ambiguous: broker importers have written both
    // the fill direction (short = sold) and the position side (short trade)
    // into it. Schwab sync wrote the position side on closing legs, so every
    // exit looked like another opening fill and the trade never closed. An
    // explicit entry/exit leg type is unambiguous, so it wins over long/short;
    // a real buy/sell action still wins over everything.
    const positionWordOnly = /\b(long|short)\b/.test(normalized)
      && !/\b(buy|bot|sell|sold|sld)\b/.test(normalized);
    if (typeAction && positionWordOnly) return typeAction;
    return normalized;
  }
  return typeAction;
}

function isOpeningFill(action, tradeSide) {
  if (tradeSide === 'long') return isBuyAction(action);
  return isSellAction(action);
}

// Normalize closing events for partial-exit statistics and target matching.
// The caller decides whether chronological ordering is needed.
function closingFills(executions, side) {
  const exits = [];
  for (const fill of executions) {
    if (!fill) continue;
    const action = deriveAction(fill, side) || normalizeAction(fill.type);
    const grouped_exit = fill.exit_price ?? fill.exitPrice;
    const explicit_exit = side === 'long' ? isSellAction(action) : isBuyAction(action) || action === 'cover';
    const has_direction = /\b(buy|bot|sell|sold|sld|cover)\b/.test(action);
    if (!explicit_exit && (has_direction || grouped_exit == null)) continue;
    const price = parseNumeric(grouped_exit ?? fill.price);
    if (price == null) continue;
    const time = parseTimestampMs(fill.exit_time ?? fill.exitTime ?? fill.datetime);
    exits.push({ price, time, quantity: Math.abs(normalizePositionQuantity(fill.quantity)) });
  }
  return exits;
}

// Remaining size for read paths. A flat fill history is authoritative.
// Only use the stored quantity when there is no readable opening history.
function remaining_quantity(trade) {
  if (trade.exit_price != null || trade.exit_time) return 0;
  const side = String(trade.side || '').toLowerCase();
  const executions = Array.isArray(trade.executions) ? trade.executions : [];
  const fallback = Math.abs(normalizePositionQuantity(trade.quantity));
  let balance = 0;
  let has_entry = false;
  for (const fill of executions) {
    if (!fill) continue;
    const size = Math.abs(normalizePositionQuantity(fill.quantity));
    if (!size) continue;
    const action = deriveAction(fill, side);
    const entry = fill.entry_price ?? fill.entryPrice ?? fill.entry_time ?? fill.entryTime;
    const exit = fill.exit_price ?? fill.exitPrice ?? fill.exit_time ?? fill.exitTime;
    // Explicit buy/sell fills can also carry their position's entry price.
    if (entry != null && !/\b(buy|bot|sell|sold|sld|cover)\b/.test(action)) {
      has_entry = true;
      if (exit == null || exit === '') balance = addQuantity(balance, size);
    } else if (isBuyAction(action) || isSellAction(action) || action === 'cover') {
      const opening = isOpeningFill(action, side);
      if (opening) has_entry = true;
      balance = addQuantity(balance, opening ? size : -size);
    } else if (exit != null) {
      balance = addQuantity(balance, -size);
    }
  }
  return has_entry ? Math.max(0, balance) : fallback;
}

// Both aggregation paths already track the entry notional in price units.
// Scale it once, including for a partial close, and retain net fees in P&L.
function computePnlPercent(pnl, entry_notional, multiplier) {
  const basis = entry_notional * multiplier;
  return Number.isFinite(pnl) && Number.isFinite(basis) && basis > 0 ? pnl / basis * 100 : null;
}

function resolvePerExecCosts(executions, fallbackCommission, fallbackFees) {
  const totalQty = executions.reduce((sum, e) => addQuantity(sum, Math.abs(parseNumeric(e?.quantity) || 0)), 0);

  // If ANY execution carries a non-zero cost, treat per-exec values as authoritative
  // and do NOT also apply trade-level fallbacks. Some importers (notably IBKR) record
  // the broker commission in both `trade.commission` AND `execution.fees` — applying
  // both would double-count.
  // Importers that provide no cost data (e.g. Tradovate) store commission: 0 / fees: 0
  // explicitly. Treat explicit zeros the same as absent — fall back to the trade-level
  // totals (user's custom broker fee settings) in that case.
  const hasAnyExecCost = executions.some((e) =>
    (parseNumeric(e?.commission) ?? 0) !== 0 || (parseNumeric(e?.fees) ?? 0) !== 0
  );

  return executions.map((execution) => {
    const qty = Math.abs(normalizePositionQuantity(parseNumeric(execution?.quantity)));
    const proportion = totalQty > 0 ? qty / totalQty : 0;

    let commission;
    let fees;

    if (hasAnyExecCost) {
      commission = parseNumeric(execution.commission) ?? 0;
      fees = parseNumeric(execution.fees) ?? 0;
    } else {
      commission = (parseNumeric(fallbackCommission) ?? 0) * proportion;
      fees = (parseNumeric(fallbackFees) ?? 0) * proportion;
    }

    return { commission, fees };
  });
}

// Brokers whose reported P&L cannot be rebuilt from price and quantity.
const BROKER_PNL_SOURCES = new Set(['oanda', 'metatrader5']);

function processGrouped(input, executions, timezone) {
  const { side, instrumentType, contractSize, pointValue, fallbackCommission, fallbackFees } = input;
  const multiplier = multiplierFor(instrumentType, contractSize, pointValue);
  const costs = resolvePerExecCosts(executions, fallbackCommission, fallbackFees);

  let totalEntryQty = 0;
  let totalEntryNotional = 0;
  let totalExitQty = 0;
  let totalExitNotional = 0;
  let totalCommission = 0;
  let totalFees = 0;
  let totalRealizedPnl = 0;
  let anyClosed = false;
  let allClosed = true;
  let earliestEntryMs = Number.MAX_SAFE_INTEGER;
  let earliestEntryTs = null;
  let latestExitMs = -Number.MAX_SAFE_INTEGER;
  let latestExitTs = null;

  const annotated = executions.map((execution, index) => {
    const qty = Math.abs(normalizePositionQuantity(parseNumeric(execution.quantity)));
    const entryPrice = parseNumeric(execution.entryPrice ?? execution.entry_price);
    const exitPrice = parseNumeric(execution.exitPrice ?? execution.exit_price);
    const legSide = execution.side || side;
    const { commission, fees } = costs[index];
    const totalCost = commission + fees;
    const entryTime = execution.entryTime ?? execution.entry_time ?? null;
    const exitTime = execution.exitTime ?? execution.exit_time ?? null;

    if (entryPrice != null && qty > 0) {
      totalEntryQty = addQuantity(totalEntryQty, qty);
      totalEntryNotional += qty * entryPrice;
    }

    if (entryTime) {
      const ms = toEpochMs(entryTime);
      if (ms != null && ms < earliestEntryMs) {
        earliestEntryMs = ms;
        earliestEntryTs = entryTime;
      }
    }

    totalCommission += commission;
    totalFees += fees;

    let realizedPnl = null;
    let grossRealizedPnl = null;
    let exitDate = null;

    if (exitPrice != null && qty > 0 && entryPrice != null) {
      const calculated_gross = legSide === 'short'
        ? (entryPrice - exitPrice) * qty * multiplier
        : (exitPrice - entryPrice) * qty * multiplier;
      // OANDA and MetaTrader realize P&L in the account's home currency,
      // independently of the instrument quote currency, and MetaTrader does not
      // export the contract size. Retain the reported amount only
      // while the leg still has the exact economics it was imported with.
      // Editing a price, side or quantity returns to the normal calculation.
      const reported = execution.broker_pnl;
      const matches_report = BROKER_PNL_SOURCES.has(reported?.source)
        && reported.side === legSide
        && ['entry_price', 'exit_price', 'quantity'].every(field => {
          const value = { entry_price: entryPrice, exit_price: exitPrice, quantity: qty }[field];
          return parseNumeric(reported[field]) === value;
        });
      const reported_gross = matches_report ? parseNumeric(reported.gross_pnl) : null;
      const gross = reported_gross ?? calculated_gross;
      grossRealizedPnl = gross;
      realizedPnl = gross - totalCost;
      totalRealizedPnl += realizedPnl;
      totalExitQty = addQuantity(totalExitQty, qty);
      totalExitNotional += qty * exitPrice;
      anyClosed = true;
      exitDate = dateInTimezone(exitTime, timezone);
      if (exitTime) {
        const ms = toEpochMs(exitTime);
        if (ms != null && ms > latestExitMs) {
          latestExitMs = ms;
          latestExitTs = exitTime;
        }
      }
    } else {
      allClosed = false;
    }

    return {
      ...execution,
      commission,
      fees,
      gross_realized_pnl: grossRealizedPnl,
      realized_pnl: realizedPnl,
      exit_date: exitDate
    };
  });

  const isFullyClosed = anyClosed && allClosed && totalExitQty >= totalEntryQty;
  const entryPriceAvg = totalEntryQty > 0 ? totalEntryNotional / totalEntryQty : null;
  const exitPriceAvg = isFullyClosed && totalExitQty > 0 ? totalExitNotional / totalExitQty : null;
  const pnl = anyClosed ? totalRealizedPnl : null;
  const pnlPercent = computePnlPercent(pnl, totalEntryNotional, multiplier);
  const tradeDate = earliestEntryTs ? dateInTimezone(earliestEntryTs, timezone) : null;

  return {
    annotatedExecutions: annotated,
    aggregate: {
      entry_price: entryPriceAvg,
      exit_price: exitPriceAvg,
      entry_time: earliestEntryTs,
      exit_time: isFullyClosed ? latestExitTs : null,
      trade_date: tradeDate,
      quantity: totalEntryQty || totalExitQty,
      commission: totalCommission,
      fees: totalFees,
      pnl,
      pnl_percent: pnlPercent,
      is_fully_closed: isFullyClosed
    }
  };
}

/**
 * Add one fill to a trade stored as entry/exit legs. An entry becomes a new open
 * leg; an exit closes open legs oldest first, splitting the last one it reaches.
 */
function addFillToGroupedLegs(legs, fill, side, is_entry) {
  const snake = legs.some(leg => leg.entry_price !== undefined);
  const [entry_price, entry_time, exit_price, exit_time] = snake
    ? ['entry_price', 'entry_time', 'exit_price', 'exit_time']
    : ['entryPrice', 'entryTime', 'exitPrice', 'exitTime'];
  const { quantity, price, datetime, commission, fees } = fill;
  if (is_entry) {
    return [...legs, { side, quantity, [entry_price]: price, [entry_time]: datetime, commission, fees }];
  }

  const is_open = leg => (leg.exitPrice ?? leg.exit_price) == null;
  const opened_at = leg => parseTimestampMs(leg.entryTime ?? leg.entry_time);
  const queue = legs.filter(is_open).sort((a, b) => opened_at(a) - opened_at(b));
  const closed = new Map();
  let remaining = normalizePositionQuantity(quantity);
  for (const leg of queue) {
    if (remaining <= 0) break;
    const leg_quantity = Math.abs(normalizePositionQuantity(leg.quantity));
    const take = Math.min(leg_quantity, remaining);
    remaining = addQuantity(remaining, -take);
    const part = share => ({
      commission: (parseNumeric(leg.commission) ?? 0) * share,
      fees: (parseNumeric(leg.fees) ?? 0) * share
    });
    const own = part(take / leg_quantity);
    const parts = [{
      ...leg,
      quantity: take,
      [exit_price]: price,
      [exit_time]: datetime,
      commission: own.commission + commission * (take / quantity),
      fees: own.fees + fees * (take / quantity)
    }];
    if (take < leg_quantity) {
      parts.push({ ...leg, quantity: addQuantity(leg_quantity, -take), ...part(1 - take / leg_quantity) });
    }
    closed.set(leg, parts);
  }
  return legs.flatMap(leg => closed.get(leg) || [leg]);
}

function processFillBased(input, executions, timezone, tradeId) {
  const { side, instrumentType, contractSize, pointValue, fallbackCommission, fallbackFees } = input;
  const multiplier = multiplierFor(instrumentType, contractSize, pointValue);
  const costs = resolvePerExecCosts(executions, fallbackCommission, fallbackFees);

  const annotated = executions.map((execution, index) => {
    const { commission, fees } = costs[index];
    return {
      ...execution,
      commission,
      fees,
      gross_realized_pnl: null,
      realized_pnl: null,
      exit_date: null
    };
  });

  // Compute sort keys once per fill. Stable sort preserves input order
  // within each side at a shared timestamp.
  const sorted = annotated.map(execution => {
    const opening = isOpeningFill(deriveAction(execution, side), side);
    const timestamp = getExecutionTimestamp(execution, opening);
    return { execution, opening, timestamp, ms: parseTimestampMs(timestamp) };
  }).sort((a, b) => a.ms - b.ms || Number(b.opening) - Number(a.opening));

  const entryQueue = [];
  let first_open = 0;
  let totalEntryQty = 0;
  let totalEntryNotional = 0;
  let totalExitQty = 0;
  let totalExitNotional = 0;
  let totalCommission = 0;
  let totalFees = 0;
  let totalRealizedPnl = 0;
  let anyClosed = false;
  let earliestEntryMs = Number.MAX_SAFE_INTEGER;
  let earliestEntryTs = null;
  let latestExitMs = -Number.MAX_SAFE_INTEGER;
  let latestExitTs = null;

  for (const { execution, opening, timestamp } of sorted) {
    const qty = Math.abs(normalizePositionQuantity(parseNumeric(execution.quantity)));
    const price = getExecutionPrice(execution, opening);
    const commission = parseNumeric(execution.commission) || 0;
    const fees = parseNumeric(execution.fees) || 0;
    const totalCost = commission + fees;

    totalCommission += commission;
    totalFees += fees;

    if (opening) {
      if (qty > 0 && price != null) {
        entryQueue.push({
          execution,
          originalQty: qty,
          remainingQty: qty,
          price,
          totalCost
        });
        totalEntryQty = addQuantity(totalEntryQty, qty);
        totalEntryNotional += qty * price;
        if (timestamp) {
          const ms = toEpochMs(timestamp);
          if (ms != null && ms < earliestEntryMs) {
            earliestEntryMs = ms;
            earliestEntryTs = timestamp;
          }
        }
      }
      continue;
    }

    if (qty <= 0 || price == null) {
      execution.realized_pnl = parseNumeric(execution.pnl ?? execution.p_l ?? execution.profit_loss);
      execution.gross_realized_pnl = execution.realized_pnl != null
        ? execution.realized_pnl + totalCost
        : null;
      execution.exit_date = dateInTimezone(timestamp, timezone);
      if (execution.realized_pnl != null) {
        totalRealizedPnl += execution.realized_pnl;
        anyClosed = true;
      }
      continue;
    }

    let remainingExit = qty;
    let matchedNotional = 0;
    let matchedQty = 0;
    let matchedEntryCost = 0;

    while (remainingExit > 0 && first_open < entryQueue.length) {
      const entry = entryQueue[first_open];
      const take = Math.min(remainingExit, entry.remainingQty);
      input.on_match?.(entry.execution, execution, take, qty);
      matchedNotional += take * entry.price;
      matchedQty = addQuantity(matchedQty, take);
      if (entry.originalQty > 0) {
        matchedEntryCost += (entry.totalCost * take) / entry.originalQty;
      }
      remainingExit = addQuantity(remainingExit, -take);
      entry.remainingQty = addQuantity(entry.remainingQty, -take);
      if (entry.remainingQty === 0) {
        first_open++;
      }
    }

    if (matchedQty > 0) {
      const matchedAvgEntry = matchedNotional / matchedQty;
      const gross = side === 'short'
        ? (matchedAvgEntry - price) * matchedQty * multiplier
        : (price - matchedAvgEntry) * matchedQty * multiplier;
      const realized = gross - totalCost - matchedEntryCost;
      execution.gross_realized_pnl = gross;
      execution.realized_pnl = realized;
      execution.exit_date = dateInTimezone(timestamp, timezone);
      totalRealizedPnl += realized;
      anyClosed = true;
      totalExitQty = addQuantity(totalExitQty, matchedQty);
      totalExitNotional += matchedQty * price;
      if (timestamp) {
        const ms = toEpochMs(timestamp);
        if (ms != null && ms > latestExitMs) {
          latestExitMs = ms;
          latestExitTs = timestamp;
        }
      }
    } else {
      execution.gross_realized_pnl = null;
      execution.realized_pnl = null;
      execution.exit_date = dateInTimezone(timestamp, timezone);
      const symbol = tradeId ? ` on trade ${tradeId}` : '';
      console.warn(`[PNL_ENGINE] Unmatched exit fill${symbol}: qty=${qty} price=${price} timestamp=${timestamp}`);
    }

    if (remainingExit > 0) {
      const symbol = tradeId ? ` on trade ${tradeId}` : '';
      console.warn(`[PNL_ENGINE] Exit fill exceeded available entries${symbol}: remaining qty=${remainingExit}`);
    }
  }

  // FIFO already discards sub-precision residuals. Independently summing
  // 0.1 + 0.2 and comparing against 0.3 can incorrectly reopen a flat book.
  const isFullyClosed = totalEntryQty > 0 && anyClosed && first_open === entryQueue.length;
  const entryPriceAvg = totalEntryQty > 0 ? totalEntryNotional / totalEntryQty : null;
  const exitPriceAvg = isFullyClosed && totalExitQty > 0 ? totalExitNotional / totalExitQty : null;
  const pnl = anyClosed ? totalRealizedPnl : null;
  const pnlPercent = computePnlPercent(pnl, totalEntryNotional, multiplier);
  const tradeDate = earliestEntryTs ? dateInTimezone(earliestEntryTs, timezone) : null;

  return {
    annotatedExecutions: annotated,
    aggregate: {
      entry_price: entryPriceAvg,
      exit_price: exitPriceAvg,
      entry_time: earliestEntryTs,
      exit_time: isFullyClosed ? latestExitTs : null,
      trade_date: tradeDate,
      quantity: totalEntryQty || totalExitQty,
      commission: totalCommission,
      fees: totalFees,
      pnl,
      pnl_percent: pnlPercent,
      is_fully_closed: isFullyClosed
    }
  };
}

function emptyResult() {
  return {
    annotatedExecutions: [],
    aggregate: {
      entry_price: null,
      exit_price: null,
      entry_time: null,
      exit_time: null,
      trade_date: null,
      quantity: 0,
      commission: 0,
      fees: 0,
      pnl: null,
      pnl_percent: null,
      is_fully_closed: false
    }
  };
}

/**
 * Compute per-execution P&L and trade-level aggregates from raw executions.
 *
 * @param {Object} input
 * @param {('long'|'short')} input.side
 * @param {('stock'|'option'|'future')} input.instrumentType
 * @param {number|null} [input.contractSize]
 * @param {number|null} [input.pointValue]
 * @param {number|null} [input.fallbackCommission] used only when NO execution carries a commission value
 * @param {number|null} [input.fallbackFees]
 * @param {Array<Object>} input.executions one of: fill-based, grouped, or legacy shapes
 * @param {string} [input.timezone] IANA TZ for computing exit_date (default UTC)
 * @param {string} [input.tradeId] optional, only used for diagnostic logging
 * @returns {{ annotatedExecutions: Array, aggregate: Object }}
 */
function computeTradePnl(input) {
  const executions = Array.isArray(input.executions) ? input.executions.filter(Boolean) : [];
  if (executions.length === 0) return emptyResult();

  const timezone = input.timezone || 'UTC';
  const tradeId = input.tradeId || null;

  if (hasGroupedShape(executions)) {
    return processGrouped(input, executions, timezone);
  }
  return processFillBased(input, executions, timezone, tradeId);
}

// Partition the same FIFO matches used for realized P&L. Exit fees and
// commissions follow matched units, including when one exit spans entries.
function partitionClosedFills(trade, executions) {
  const closing = new Map();
  const opening = new Map();
  const parts = [];
  const { annotatedExecutions, aggregate } = computeTradePnl({
    side: trade.side, executions, instrumentType: trade.instrument_type ?? trade.instrumentType,
    pointValue: trade.point_value ?? trade.pointValue, contractSize: trade.contract_size ?? trade.contractSize,
    fallbackCommission: trade.commission, fallbackFees: trade.fees,
    on_match(entry, exit, quantity, size) {
      if (!opening.has(entry)) opening.set(entry, []);
      const share = quantity / size;
      opening.get(entry).push({
        action: trade.side === 'long' ? 'sell' : 'buy', price: getExecutionPrice(exit, false),
        datetime: getExecutionTimestamp(exit, false) || trade.exit_time,
        quantity, fees: exit.fees * share, commission: exit.commission * share
      });
      closing.set(exit, addQuantity(closing.get(exit) || 0, quantity));
    }
  });
  if (!aggregate.is_fully_closed) return null;
  for (const [index, fill] of annotatedExecutions.entries()) {
    if (opening.has(fill)) {
      parts.push({ index, fills: [fill, ...opening.get(fill)] });
    } else if (!closing.has(fill) || closing.get(fill) !== Math.abs(normalizePositionQuantity(fill.quantity))) {
      return null;
    }
  }
  return parts.length ? parts : null;
}

module.exports = {
  addFillToGroupedLegs,
  partitionClosedFills,
  closingFills,
  remaining_quantity,
  computeTradePnl,
  multiplierFor,
  dateInTimezone,
  isBuyAction,
  isSellAction,
  normalizeAction,
  hasGroupedShape,
  deriveAction,
  isOpeningFill
};
