const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../tradeQuantity');
const { rawFill } = require('../splitFills');
const { localToUTC } = require('../timezone');


// CUSIP resolution is now handled by the cusipQueue module

function hasValue(value) {
  return value !== null && value !== undefined && value !== '';
}

/**
 * Parsers check for duplicates before wall-clock times become UTC, but stored
 * fills are already UTC. Read a zoneless time in the import's own timezone.
 */
function importTimeMs(datetime, context) {
  const timezone = context?.file_timezone || context?.userTimezone;
  const value = timezone && typeof datetime === 'string' ? localToUTC(datetime, timezone) : datetime;
  return new Date(value).getTime();
}

// A stored fill that was converted to USD has another price than the same row in
// the file. Time, direction and size have to identify it.
function fillPricesMatch(stored, execution) {
  if (Boolean(stored.converted_to_usd) !== Boolean(execution.converted_to_usd)) return true;
  return Math.abs((stored.price || 0) - (execution.price || 0)) < 0.01;
}

// Stored fills are already in UTC. A UTC import can leave off the Z, so
// do not interpret those timestamps in the server's local timezone.
function storedTimeMs(datetime, context) {
  const utc = typeof datetime === 'string' && context?.userTimezone;
  return new Date(utc ? localToUTC(datetime, 'UTC') : datetime).getTime();
}

/**
 * The fills a stored execution record stands for, each with datetime/price.
 *
 * trades.executions holds several shapes. Fill-based importers store
 * { action, datetime, price }. Position-tracking importers (tastytrade,
 * Questrade, TradingView paper trades) store an opening fill as
 * { entryTime, entryPrice } and a closing fill as { exitTime, exitPrice } with
 * no datetime or price. Grouped round-trip records (and Questrade partial
 * closes) carry both an entry and an exit. Comparing only datetime/entryTime
 * meant a stored closing fill never matched, so re-importing the same file
 * replayed the exit and opened a phantom position.
 *
 * Returns the record itself when it is already fill-shaped, otherwise copies
 * with datetime/price filled in; the stored object is never modified.
 */
function storedExecutionFills(execution) {
  if (!execution) return [];
  // A fill adjusted for a split still arrives from the broker in its original
  // units, unless the broker restates its history. Accept either.
  if (execution.split?.original) {
    const { split, ...restated } = execution;
    return [...storedExecutionFills(rawFill(execution)), ...storedExecutionFills(restated)];
  }

  if (hasValue(execution.datetime)) {
    if (hasValue(execution.price)) return [execution];
    return [{ ...execution, price: execution.entryPrice ?? execution.entry_price }];
  }

  const fills = [];
  const entryTime = execution.entryTime || execution.entry_time;
  if (entryTime) {
    fills.push({ ...execution, datetime: entryTime, price: execution.price ?? execution.entryPrice ?? execution.entry_price, fill_leg: 'entry' });
  }
  const exitTime = execution.exitTime || execution.exit_time;
  if (exitTime) {
    fills.push({ ...execution, datetime: exitTime, price: execution.exitPrice ?? execution.exit_price ?? execution.price, fill_leg: 'exit' });
  }
  return fills;
}

/**
 * Quantity still open on a stored position, worked out from its executions.
 *
 * trades.quantity on an open trade is the total quantity entered, not what is
 * left after partial closes, so a parser that seeds its running position from
 * it over-counts. Position-tracking importers used to be rescued by replaying
 * the stored exit as a new fill; with exits now recognised as duplicates they
 * need the real remainder. Returns null when the shapes are ambiguous (e.g. a
 * datetime fill labelled only long/short), so the caller keeps trades.quantity.
 */
function openQuantityFromStoredExecutions(executions, positionSide) {
  const side = String(positionSide || '').toLowerCase();
  if (!Array.isArray(executions) || executions.length === 0 || (side !== 'long' && side !== 'short')) return null;

  let net = 0;
  for (const execution of executions) {
    if (!execution) continue;
    const quantity = Math.abs(normalizePositionQuantity(execution.quantity));
    if (!Number.isFinite(quantity) || quantity === 0) continue;
    const label = String(execution.action || execution.side || '').trim().toLowerCase();

    if (label === 'long' || label === 'short') {
      // Position-side label: an entry record opens, an exit record closes and
      // a record carrying both is a flat round trip.
      const hasEntry = hasValue(execution.entryTime) || hasValue(execution.entry_time);
      const hasExit = hasValue(execution.exitTime) || hasValue(execution.exit_time);
      if (!hasEntry && !hasExit) return null;
      if (hasEntry && hasExit) continue;
      net = addQuantity(net, hasEntry ? quantity : -quantity);
    } else if (/\b(buy|bot|cover)\b/.test(label)) {
      net = addQuantity(net, side === 'long' ? quantity : -quantity);
    } else if (/\b(sell|sold|sld)\b/.test(label)) {
      net = addQuantity(net, side === 'short' ? quantity : -quantity);
    } else {
      return null;
    }
  }
  return net > 0 ? net : null;
}

/**
 * Fill direction (buy/sell) of a fill from storedExecutionFills, or the raw
 * action/side when the record does not say which leg it is.
 * Entry/exit records label the opening fill with the position side
 * (long/short), so long opens with a buy and closes with a sell.
 */
function storedFillDirection(fill) {
  // A long/short label is the position side whether it sits in action or
  // side (openQuantityFromStoredExecutions and grouping read both the same).
  const action = String(fill.action || fill.side || '').toLowerCase();
  if (!fill.fill_leg || (action !== 'long' && action !== 'short')) return action;
  const opensWithBuy = action === 'long';
  return (fill.fill_leg === 'entry') === opensWithBuy ? 'buy' : 'sell';
}

/**
 * A fill that reversed a position is stored as two executions (the closing
 * leg on the old trade, the opening leg on the new one) at the same time and
 * price. On a re-import the raw fill matches neither leg on quantity, so it
 * looked new and grew or opened a phantom position. Treat it as a duplicate
 * when stored fills at that time/price and in its direction add up to it.
 */
function isReversalSplitDuplicate(execution, keys, context) {
  if (!execution || !execution.datetime || !context || !context.existingExecutions) return false;
  const newTime = importTimeMs(execution.datetime, context);
  if (isNaN(newTime)) return false;
  const newAction = execution.action ? String(execution.action).toLowerCase() : null;

  return keys.some(key => {
    const stored = context.existingExecutions[key];
    if (!Array.isArray(stored) || stored.length < 2) return false;

    const legs = stored.flatMap(storedExecutionFills).filter(existing => {
      const existingAction = storedFillDirection(existing);
      if (existingAction && newAction && existingAction !== newAction) return false;
      const existingTime = storedTimeMs(existing.datetime, context);
      return !isNaN(existingTime)
        && Math.abs(existingTime - newTime) <= 1000
        && fillPricesMatch(existing, execution);
    });
    if (legs.length < 2) return false;

    const legTotal = legs.reduce((sum, leg) => addQuantity(sum, leg.quantity), 0);
    return quantitiesMatch(legTotal, execution.quantity);
  });
}

/**
 * Check if an execution already exists in any existing trade
 * @param {Object} execution - The execution to check
 * @param {String} symbol - The symbol
 * @param {Object} context - Context object containing existingExecutions
 * @returns {boolean} - True if execution already exists
 */
function isExecutionDuplicate(execution, symbol, context) {
  // Safety checks
  if (!context || !context.existingExecutions || !context.existingExecutions[symbol]) {
    return false;
  }

  // Check if execution has required fields
  if (!execution || !execution.datetime) {
    return false;
  }

  const symbolExecutions = context.existingExecutions[symbol];
  const newTime = importTimeMs(execution.datetime, context);

  return symbolExecutions.some(existingExec => {
    // Skip if existingExec is invalid
    if (!existingExec) {
      return false;
    }

    // Lightspeed sequence numbers are execution-level identifiers and are more
    // reliable than trade numbers, which can span multiple fills.
    if (execution.sequenceNumber && existingExec.sequenceNumber) {
      return String(existingExec.sequenceNumber) === String(execution.sequenceNumber);
    }

    // Trade numbers alone are not unique enough for Lightspeed fills.
    // Only treat them as duplicates when the fill details also align.
    if (execution.tradeNumber && existingExec.tradeNumber) {
      if (String(existingExec.tradeNumber) !== String(execution.tradeNumber)) {
        return false;
      }

      return storedExecutionFills(existingExec).some(existingFill => {
        const existingTime = new Date(existingFill.datetime).getTime();
        return !isNaN(existingTime) &&
               !isNaN(newTime) &&
               Math.abs(existingTime - newTime) <= 1000 &&
               quantitiesMatch(existingFill.quantity, execution.quantity) &&
               fillPricesMatch(existingFill, execution);
      });
    }

    const executionId = execution.execution_id ?? execution.executionId ?? execution.ibExecID;
    const existingExecutionId = existingExec.execution_id ?? existingExec.executionId ?? existingExec.ibExecID;
    if (executionId && existingExecutionId) {
      return String(executionId) === String(existingExecutionId);
    }
    const tradeId = execution.trade_id ?? execution.tradeId ?? execution.tradeID;
    const existingTradeId = existingExec.trade_id ?? existingExec.tradeId ?? existingExec.tradeID;
    if (tradeId && existingTradeId) {
      return String(tradeId) === String(existingTradeId);
    }
    // Broker ids the checks above do not read (IBExecID, TradeID), on the
    // record itself: a stored record with no times yields no fills below.
    if (executionIdentityMatches(execution, existingExec)) {
      return true;
    }

    // No shared identifier: compare against every fill the stored record
    // holds (entry and/or exit) by timestamp + quantity + price.
    return storedExecutionFills(existingExec).some(existingFill => {
      if (executionIdentityMatches(execution, existingFill)) {
        return true;
      }

      const existingTime = new Date(existingFill.datetime).getTime();

      // Skip if dates are invalid
      if (isNaN(existingTime) || isNaN(newTime)) {
        return false;
      }

      // Allow up to 1 second difference in timestamps (some brokers round differently)
      return Math.abs(existingTime - newTime) <= 1000 &&
             quantitiesMatch(existingFill.quantity, execution.quantity) &&
             fillPricesMatch(existingFill, execution);
    });
  });
}

/**
 * Check if an execution already exists using multiple candidate lookup keys.
 * This handles cases where IBKR returns a conid-based key but the DB trade
 * was imported via CSV under a composite key (e.g., AMGN_392.5_2026-03-13_call).
 * @param {Object} execution - The execution to check
 * @param {Array<String>} keys - Array of candidate lookup keys to try
 * @param {Object} context - Context object containing existingExecutions
 * @returns {boolean} - True if execution already exists under any key
 */
function isExecutionDuplicateMultiKey(execution, keys, context) {
  return keys.some(key => isExecutionDuplicate(execution, key, context));
}

/**
 * Date-only exports get made-up seconds that only keep rows in order, so one
 * fill can sit on a different second in the next file. Match those by day,
 * direction, size and price instead: the nth copy in a file is already saved
 * when at least n copies are stored.
 */
function createDateOnlyFillMatcher(keys, context) {
  const records = new Set(keys.flatMap(key => context?.existingExecutions?.[key] || []));
  const unclaimed = [...records].flatMap(storedExecutionFills);
  return execution => {
    const minute = Math.floor(importTimeMs(execution.datetime, context) / 60000);
    const index = unclaimed.findIndex(stored => {
      const action = storedFillDirection(stored);
      return Math.floor(storedTimeMs(stored.datetime, context) / 60000) === minute
        && (!action || !execution.action || action === execution.action)
        && quantitiesMatch(stored.quantity, execution.quantity)
        && fillPricesMatch(stored, execution);
    });
    if (index === -1) return false;
    unclaimed.splice(index, 1);
    return true;
  };
}

/**
 * Which of these fills are already stored. Each stored fill accounts for one
 * fill of the file, so equal partial fills are counted, not merged.
 *
 * @param {Array} fills - { datetime, action (buy/sell), quantity, price }
 * @param {Array} stored - records from trades.executions
 * @returns {{ found: Set<number>, entries: Array }} positions in fills, and
 *   every stored fill as { record, time, claimed }
 */
function findStoredFills(fills, stored, context) {
  // One entry per stored fill. A split-adjusted fill has two versions, in the
  // units of then and of now. Indexed by second to stay fast on long histories.
  const bySecond = new Map();
  const entries = [];
  for (const record of stored) {
    const legs = storedExecutionFills(record).map(leg => {
      const action = storedFillDirection(leg);
      return {
        exit: leg.fill_leg === 'exit',
        leg,
        time: storedTimeMs(leg.datetime, context),
        direction: { long: 'buy', short: 'sell' }[action] || action
      };
    });
    for (const versions of [legs.filter(leg => !leg.exit), legs.filter(leg => leg.exit)]) {
      const time = versions[0]?.time;
      if (!Number.isFinite(time)) continue;
      const second = Math.floor(time / 1000);
      const entry = { record, time, versions, claimed: false };
      entries.push(entry);
      if (!bySecond.has(second)) bySecond.set(second, []);
      bySecond.get(second).push(entry);
    }
  }

  const candidates = fills.map(fill => {
    const time = importTimeMs(fill.datetime, context);
    const second = Math.floor(time / 1000);
    return [second - 1, second, second + 1].flatMap(key => bySecond.get(key) || []).flatMap(entry => {
      const versions = entry.versions.filter(({ leg, time: storedTime, direction }) =>
        Math.abs(storedTime - time) < 1000 && (!direction || direction === fill.action) && fillPricesMatch(leg, fill));
      return versions.length ? [{ entry, versions }] : [];
    });
  });

  const found = new Set();
  fills.forEach((fill, index) => {
    const match = candidates[index].find(({ entry, versions }) =>
      !entry.claimed && versions.some(({ leg }) => quantitiesMatch(leg.quantity, fill.quantity)));
    if (!match) return;
    match.entry.claimed = true;
    found.add(index);
  });
  // A fill that reversed a position is stored in two parts, one per trade.
  fills.forEach((fill, index) => {
    if (found.has(index)) return;
    const parts = candidates[index].filter(({ entry }) => !entry.claimed);
    const total = parts.reduce((sum, { versions }) => addQuantity(sum, versions[0].leg.quantity), 0);
    if (parts.length < 2 || !quantitiesMatch(total, fill.quantity)) return;
    parts.forEach(({ entry }) => { entry.claimed = true; });
    found.add(index);
  });
  return { found, entries };
}

module.exports = {
  findStoredFills,
  createDateOnlyFillMatcher,
  isExecutionDuplicate,
  isExecutionDuplicateMultiKey,
  executionIdentityMatches,
  storedExecutionFills,
  isReversalSplitDuplicate,
  openQuantityFromStoredExecutions
};
function executionIdentityMatches(left, right) {
  if (!left || !right) return false;
  if (left.split?.original) {
    const { split, ...restated } = left;
    return executionIdentityMatches(rawFill(left), right) || executionIdentityMatches(restated, right);
  }
  if (right.split?.original) return executionIdentityMatches(right, left);

  const leftExecutionId = left.execution_id ?? left.executionId ?? left.ibExecID ?? left.IBExecID;
  const rightExecutionId = right.execution_id ?? right.executionId ?? right.ibExecID ?? right.IBExecID;
  if (leftExecutionId && rightExecutionId) {
    return String(leftExecutionId) === String(rightExecutionId);
  }

  const leftTradeId = left.trade_id ?? left.tradeId ?? left.tradeID ?? left.TradeID;
  const rightTradeId = right.trade_id ?? right.tradeId ?? right.tradeID ?? right.TradeID;
  if (leftTradeId && rightTradeId) {
    return String(leftTradeId) === String(rightTradeId);
  }

  const leftTime = new Date(left.datetime || left.entryTime || left.entry_time).getTime();
  const rightTime = new Date(right.datetime || right.entryTime || right.entry_time).getTime();
  if (Number.isNaN(leftTime) || Number.isNaN(rightTime) || Math.abs(leftTime - rightTime) > 1000) {
    return false;
  }

  const leftOrderId = left.order_id ?? left.orderId;
  const rightOrderId = right.order_id ?? right.orderId;
  if (leftOrderId && rightOrderId && String(leftOrderId) !== String(rightOrderId)) {
    return false;
  }

  const leftQuantity = Number(left.quantity);
  const rightQuantity = Number(right.quantity);
  const leftPrice = Number(left.price ?? left.entryPrice ?? left.entry_price);
  const rightPrice = Number(right.price ?? right.entryPrice ?? right.entry_price);
  const sameQuantity = Number.isFinite(leftQuantity) && Number.isFinite(rightQuantity)
    ? quantitiesMatch(leftQuantity, rightQuantity)
    : true;
  const pricesMatch = Boolean(left.converted_to_usd) === Boolean(right.converted_to_usd) && Number.isFinite(leftPrice) && Number.isFinite(rightPrice)
    ? Math.abs(leftPrice - rightPrice) < 0.01
    : true;
  const actionsMatch = !left.action || !right.action || left.action === right.action;
  const leftConid = left.conid;
  const rightConid = right.conid;
  const conidsMatch = !leftConid || !rightConid || String(leftConid) === String(rightConid);

  return sameQuantity && pricesMatch && actionsMatch && conidsMatch;
}
