const { brokerParsers } = require('../brokerParsers');
const { parseTimeOnly } = require('../shared');
const { localToUTC } = require('../../timezone');
const { positionLookupKeys, findExistingPosition } = require('../../positionKeys');
const { findStoredFills } = require('../dedup');
const { addQuantity } = require('../../tradeQuantity');
const { getExecutionSignedQuantity, normalizeParsedTradeInstrumentData, rebuildTradeFromExecutions } = require('../grouping');

// Trade.update replaces the execution collection. Replay stored fills so
// earlier scale-ins and partial exits survive subsequent daily imports.
function positionFills(position, context) {
  const stored = Array.isArray(position.executions) ? position.executions : [];
  let history = stored.map(execution => ({
    original: execution,
    side: getExecutionSignedQuantity(execution) > 0 ? 'long' : 'short',
    quantity: Math.abs(getExecutionSignedQuantity(execution)),
    entryPrice: Number(execution.price ?? execution.entryPrice ?? execution.entry_price),
    entryTime: execution.datetime || execution.entryTime || execution.entry_time,
    commission: Number(execution.commission || 0),
    fees: Number(execution.fees || 0)
  }));
  // Legacy positions may have only aggregate entry data.
  if (!history.length || history.some(fill => !fill.quantity || !fill.entryPrice || !fill.entryTime)) {
    history = [{
      side: position.side,
      quantity: Number(position.quantity),
      entryPrice: Number(position.entryPrice),
      entryTime: position.entryTime,
      commission: Number(position.commission || 0),
      fees: Number(position.fees || 0)
    }];
  }
  return history.map((fill, index) => ({
    ...fill,
    // Stored times without a zone are UTC.
    entryTime: fill.entryTime instanceof Date ? fill.entryTime.toISOString()
      : context.userTimezone ? localToUTC(fill.entryTime, 'UTC') : fill.entryTime,
    tradeDate: position.tradeDate,
    // Stored source indices belong to a different file.
    sourceIndex: index - history.length
  }));
}

/** Trades stored for this instrument and account, apart from the open position. */
function otherStoredTrades(first, position, context) {
  const keys = positionLookupKeys(first.symbol, first);
  const account = context.accountMode === 'none' ? null : first.accountIdentifier;
  return (context.storedTrades || []).filter(trade => trade.id !== position?.id && keys.includes(trade.key)
    && (first.instrumentType === 'option' || trade.instrument_type !== 'option')
    && (!account || String(trade.account_identifier || '') === String(account))
  );
}

/**
 * True when the file and a closed trade share fills but tell another story: the
 * trade was closed without an exit fill, or has fills in the time of the file
 * that the file does not. What is left of the file is then no new trade.
 */
function disagreesWithClosedTrade(trades, entries, fileStart) {
  const byRecord = new Map();
  for (const entry of entries) {
    if (!byRecord.has(entry.record)) byRecord.set(entry.record, []);
    byRecord.get(entry.record).push(entry);
  }
  return trades.some(trade => {
    const stored = trade.executions.flatMap(record => byRecord.get(record) || []);
    if (!trade.closed || !stored.some(entry => entry.claimed)) return false;
    const net = trade.executions.reduce((sum, execution) => addQuantity(sum, getExecutionSignedQuantity(execution)), 0);
    return net !== 0 || stored.some(entry => !entry.claimed && entry.time >= fileStart);
  });
}

function parseTradeStationTransactions(records, context) {
  const { diagnostics, selectedAccountId } = context;
  const groups = new Map();
  records.forEach((record, sourceIndex) => {
    try {
      const fill = brokerParsers.tradestation(record);
      const missing = [
        !fill.symbol && 'Symbol',
        !fill.side && 'Side',
        !(fill.quantity > 0 && Number.isFinite(fill.quantity)) && 'Qty',
        !(fill.entryPrice > 0 && Number.isFinite(fill.entryPrice)) && 'Price',
        !fill.tradeDate && 'T/D',
        (!parseTimeOnly(record['Exec Time']) || !fill.entryTime || !Number.isFinite(Date.parse(fill.entryTime))) && 'Exec Time'
      ].filter(Boolean);
      if (missing.length) throw new Error(`Missing or invalid ${missing.join(', ')}`);

      fill.accountIdentifier = selectedAccountId || fill.accountIdentifier;
      const key = JSON.stringify([fill.accountIdentifier, fill.symbol]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...fill, sourceIndex });
    } catch (error) {
      diagnostics.invalidRows++;
      diagnostics.skippedReasons.push({ row: sourceIndex + 1, reason: error.message });
    }
  });

  const trades = [];
  const consumed = new Set();
  const continued = new Set();
  for (const group of groups.values()) {
    let fills = group;
    // Compare with stored UTC times, and in order, on one clock.
    if (context.userTimezone) {
      for (const fill of fills) fill.entryTime = localToUTC(fill.entryTime, context.userTimezone);
    }
    fills.sort((a, b) => Date.parse(a.entryTime) - Date.parse(b.entryTime));
    // Resolve the multiplier before grouping so a rejected instrument is
    // reported once per source row and valid futures use the correct P&L.
    let first = normalizeParsedTradeInstrumentData(fills[0]);
    if (first.instrumentType === 'future' && !(Number.isFinite(Number(first.pointValue)) && first.pointValue > 0)) {
      diagnostics.invalidRows += fills.length;
      for (const fill of fills) {
        diagnostics.skippedReasons.push({
          row: fill.sourceIndex + 1,
          reason: `Unknown futures point value for ${first.symbol}. Supply the contract multiplier or contact support before importing.`
        });
      }
      continue;
    }
    const position = findExistingPosition(context.existingPositions, first.symbol, first);
    const account = position?.account_identifier ?? position?.accountIdentifier;
    const matches = position?.id && !continued.has(position.id) &&
      (!account || !first.accountIdentifier || String(account) === String(first.accountIdentifier));
    const history = matches ? positionFills(position, context) : [];
    const asExecution = fill => ({
      datetime: fill.entryTime, action: fill.side === 'long' ? 'buy' : 'sell', quantity: fill.quantity, price: fill.entryPrice
    });
    // A file can repeat fills of earlier files. Adding them again would grow
    // the open position, or open a new one from an exit already stored.
    const others = otherStoredTrades(first, matches ? position : null, context);
    const { found: known, entries } = findStoredFills(fills.map(asExecution), [
      ...history.map(fill => ({ ...fill.original, ...asExecution(fill) })),
      ...others.flatMap(trade => trade.executions)
    ], context);
    // The import worker compares whole trades. Leave it the complete group when
    // the rest belongs to a closed trade: equal fills of one second with only
    // some stored, or a trade whose fills differ from the file.
    const same = fill => [fill.entryTime, fill.side, fill.entryPrice].join('|');
    const knownFills = new Set([...known].map(index => same(fills[index])));
    const partlyStored = !matches && known.size < fills.length && (
      fills.some((fill, index) => !known.has(index) && knownFills.has(same(fill)))
      || disagreesWithClosedTrade(others, entries, Date.parse(fills[0].entryTime)));
    if (known.size && !partlyStored) {
      for (const index of known) consumed.add(fills[index].sourceIndex);
      diagnostics.duplicateExecutions = (diagnostics.duplicateExecutions || 0) + known.size;
      fills = fills.filter((_, index) => !known.has(index));
      if (!fills.length) continue;
      first = normalizeParsedTradeInstrumentData(fills[0]);
    }
    if (matches) {
      continued.add(position.id);
      first.accountIdentifier ||= account;
      fills.unshift(...history);
    } else if (first.side === 'short' && records[first.sourceIndex].Side.toUpperCase() !== 'SS') {
      diagnostics.warnings.push(
        `TradeStation history for ${first.symbol} starts with a Sell while no prior open position was found. This may be a true short trade, or the CSV may be missing earlier opening buys.`
      );
    }

    // The shared rebuilder expects a single all-in cost per fill for P&L.
    // Retain the source index so split fills can recover both cost components.
    const executions = fills.map(fill => ({
      ...fill.original,
      commission: 0,
      sourceIndex: fill.sourceIndex,
      action: fill.side === 'long' ? 'buy' : 'sell',
      quantity: fill.quantity,
      datetime: fill.entryTime,
      price: fill.entryPrice,
      fees: fill.commission + fill.fees
    }));
    const sources = new Map(fills.map(fill => [fill.sourceIndex, fill]));
    for (const trade of rebuildTradeFromExecutions({ ...first, executions })) {
      const opening = sources.get(trade.executions[0].sourceIndex);
      if (opening.sourceIndex < 0) {
        trade.isUpdate = true;
        trade.existingTradeId = position.id;
      } else {
        // Currency is import metadata. Trade.update maps every key to a column.
        trade.currency = opening.currency || first.currency;
      }
      trade.tradeDate = opening.tradeDate || trade.entryTime.slice(0, 10);
      trade.notes = opening.notes || first.notes;
      trade.commission = trade.fees = trade.entryCommission = trade.exitCommission = 0;
      for (const execution of trade.executions) {
        const source = sources.get(execution.sourceIndex);
        if (execution.sourceIndex >= 0) consumed.add(execution.sourceIndex);
        else if (source.original?.sourceIndex != null) execution.sourceIndex = source.original.sourceIndex;
        else delete execution.sourceIndex;
        const fraction = execution.quantity / source.quantity;
        execution.commission = source.commission * fraction;
        execution.fees = source.fees * fraction;
        trade.commission += execution.commission;
        trade.fees += execution.fees;
        if (source.side === trade.side) trade.entryCommission += execution.commission;
        else trade.exitCommission += execution.commission;
      }
      trades.push(trade);
    }
  }
  diagnostics.consumedRows = consumed.size;
  return trades;
}

module.exports = { parseTradeStationTransactions };
