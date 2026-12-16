const { brokerParsers } = require('../brokerParsers');
const { parseTimeOnly } = require('../shared');
const { normalizeParsedTradeInstrumentData, rebuildTradeFromExecutions } = require('../grouping');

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
    // The controller's symbol-only positions cannot identify the CSV account.
    if (context.existingPositions?.[first.symbol]) {
      diagnostics.warnings.push(`TradeStation found an existing position for ${first.symbol}. Review these fills separately because the prior account could not be verified.`);
    } else if (first.side === 'short' && records[first.sourceIndex].Side.toUpperCase() !== 'SS') {
      diagnostics.warnings.push(
        `TradeStation history for ${first.symbol} starts with a Sell while no prior open position was found. This may be a true short trade, or the CSV may be missing earlier opening buys.`
      );
    }

    // The shared rebuilder expects a single all-in cost per fill for P&L.
    // Retain the source index so split fills can recover both cost components.
    const executions = fills.map(fill => ({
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
      trade.tradeDate = opening.tradeDate;
      trade.notes = opening.notes;
      trade.currency = opening.currency;
      trade.commission = trade.fees = trade.entryCommission = trade.exitCommission = 0;
      for (const execution of trade.executions) {
        consumed.add(execution.sourceIndex);
        const source = sources.get(execution.sourceIndex);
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
