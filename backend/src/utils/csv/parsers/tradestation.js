const { brokerParsers } = require('../brokerParsers');
const { parseTimeOnly } = require('../shared');
const { localToUTC } = require('../../timezone');
const { getExecutionSignedQuantity, normalizeParsedTradeInstrumentData, rebuildTradeFromExecutions } = require('../grouping');

// Trade.update replaces the execution collection. Replay stored fills so
// earlier scale-ins and partial exits survive subsequent daily imports.
function positionFills(position) {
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
    entryTime: fill.entryTime instanceof Date ? fill.entryTime.toISOString() : fill.entryTime,
    tradeDate: position.tradeDate,
    // Stored source indices belong to a different file.
    sourceIndex: index - history.length
  }));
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
  for (const fills of groups.values()) {
    fills.sort((a, b) => Date.parse(a.entryTime) - Date.parse(b.entryTime));
    // Resolve the multiplier before grouping so a rejected instrument is
    // reported once per source row and valid futures use the correct P&L.
    const first = normalizeParsedTradeInstrumentData(fills[0]);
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
    const position = context.existingPositions?.[first.symbol];
    const account = position?.account_identifier ?? position?.accountIdentifier;
    const matches = position?.id && !continued.has(position.id) &&
      (!account || !first.accountIdentifier || String(account) === String(first.accountIdentifier));
    if (matches) {
      continued.add(position.id);
      first.accountIdentifier ||= account;
      // Compare new local timestamps with stored UTC timestamps on one clock.
      if (context.userTimezone) {
        for (const fill of fills) fill.entryTime = localToUTC(fill.entryTime, context.userTimezone);
      }
      fills.unshift(...positionFills(position));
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
