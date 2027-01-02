const { brokerParsers } = require('../brokerParsers');
const { isExecutionDuplicateMultiKey, isReversalSplitDuplicate, createDateOnlyFillMatcher, openQuantityFromStoredExecutions } = require('../dedup');
const { findExistingPosition, positionLookupKeys } = require('../../positionKeys');
const { readRecordCurrency } = require('../tradeCurrency');
const { extractAccountFromRecord } = require('../detect');
const { buildGenericValidationReason } = require('../diagnostics');
const { rescaleFill } = require('../../splitFills');
const { createCostReader, markAsListedSecurity, normalizePositionQuantity, addQuantity, parseQuantity, parseDate, parseDateTime, getExecutionTimeBounds, parseSide, parseInstrumentData, parseNumeric } = require('../shared');


const ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

// Brokers such as Trading 212 list an ISIN for every security. A ticker like
// "HNX3" looks like a futures contract (HN, November, 2023), but a row with an
// ISIN is a listed security, so an unrecognized "future" there is really a stock.
function recordHasIsin(record) {
  for (const [key, value] of Object.entries(record || {})) {
    if (String(key).trim().toLowerCase() === 'isin' && ISIN_PATTERN.test(String(value || '').trim().toUpperCase())) {
      return true;
    }
  }
  return false;
}

function resolveGenericInstrumentData(symbol, securitySymbols) {
  const instrumentData = parseInstrumentData(symbol);
  if (
    instrumentData.instrumentType === 'future' &&
    !(instrumentData.pointValue > 0) &&
    securitySymbols.has(String(symbol || '').toUpperCase())
  ) {
    return { instrumentType: 'stock' };
  }
  return instrumentData;
}

const UNFILLED_ORDER_STATUSES = new Set(['CANCELLED', 'CANCELED', 'REJECTED', 'EXPIRED', 'WORKING', 'PENDING', 'OPEN', 'FAILED']);

function getUnfilledOrderStatus(record) {
  for (const [key, value] of Object.entries(record || {})) {
    if (!/^(order\s*)?status$/i.test(String(key).trim())) continue;
    const status = String(value || '').trim().toUpperCase();
    if (UNFILLED_ORDER_STATUSES.has(status)) return status;
  }
  return null;
}

function hasClockTime(value) {
  return /(?:^|[^\d])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[^\d]|$)/.test(String(value || ''));
}

function parseCustomMappingDateTime(record, mapping, context) {
  const rawEntryDate = mapping.entry_date_column
    ? record[mapping.entry_date_column]
    : null;
  const dateParseOptions = context.generic_date_order
    ? { date_order: context.generic_date_order }
    : {};
  const tradeDate = rawEntryDate
    ? parseDate(rawEntryDate, dateParseOptions)
    : null;
  let entryTime = rawEntryDate
    ? parseDateTime(rawEntryDate, dateParseOptions)
    : null;

  // Custom mappings only expose an entry-date field. Execution exports often
  // split the calendar date and fill time into separate columns, so use the
  // generic parser's recognized time column when the mapped value is date-only.
  // This is especially important for newest-first exports: assigning every fill
  // the same fallback time preserves reverse CSV order and flips entries/exits.
  if (tradeDate && !hasClockTime(rawEntryDate)) {
    const genericTrade = brokerParsers.generic(record, context);
    if (
      genericTrade.entryTime &&
      hasClockTime(genericTrade.entryTime) &&
      String(genericTrade.entryTime).startsWith(`${tradeDate}T`)
    ) {
      entryTime = genericTrade.entryTime;
    }
  }

  return {
    tradeDate: tradeDate || new Date(),
    entryTime: entryTime || tradeDate || new Date()
  };
}


const splitRow = record => /^stock split (close|open)$/i.exec(String(record?.Action || record?.action || '').trim())?.[1].toLowerCase();

// Trading 212 lists a split as two rows at one time: "Stock split close" takes
// out the old shares and "Stock split open" brings in the new ones. Neither is a
// trade. Together they give the ratio for the rows before them.
function applySplitRows(transactions, splits) {
  const same = (a, b) => a.symbol === b.symbol && a.accountIdentifier === b.accountIdentifier;
  for (const closed of splits.filter(row => row.split === 'close')) {
    const opened = splits.find(row => row.split === 'open' && same(row, closed) && row.datetime === closed.datetime);
    if (!opened || !(closed.quantity > 0) || !(opened.quantity > 0)) continue;
    const event = { date: String(closed.datetime).slice(0, 10), ratio: opened.quantity / closed.quantity };
    for (const row of transactions) {
      if (!same(row, closed) || new Date(row.datetime) >= new Date(closed.datetime)) continue;
      const { price, quantity, split } = rescaleFill({ price: row.price, quantity: row.quantity, split: row.split,
        datetime: row.datetime }, event);
      Object.assign(row, { price, quantity: normalizePositionQuantity(quantity), split });
    }
  }
}

/**
 * Parse generic CSV transactions with position tracking
 * This function properly matches opening and closing trades across imports
 * @param {Array} records - CSV records to parse
 * @param {Object} existingPositions - Map of existing open positions by symbol
 * @returns {Array} - Array of completed and open trades
 */
async function parseGenericTransactions(records, existingPositions = {}, customMapping = null, context = {}) {
  console.log(`Processing ${records.length} generic CSV records with position tracking`);
  if (customMapping) {
    console.log(`[CUSTOM MAPPING] Using custom mapping in position tracking mode: ${customMapping.mapping_name}`);
  }

  const transactions = [];
  const splits = [];
  const completedTrades = [];
  const lastTradeEndTime = {}; // Track last trade end time for each symbol
  const diagnostics = context.diagnostics;
  const securitySymbols = new Set();

  const readCommission = createCostReader(records, customMapping?.commission_column);
  const readFees = createCostReader(records, customMapping?.fees_column);

  // First, parse all records into transactions
  let rowIndex = 0;
  for (const record of records) {
    rowIndex++;
    try {
      // Use custom mapping parser if provided, otherwise use generic parser
      let parser;
      if (customMapping) {
        const mapping = customMapping;
        parser = (row) => {
          // Parse quantity preserving sign (don't use parseInteger as it returns absolute value).
          // parseQuantity already tells a decimal comma (0,5) from thousands
          // grouping (1,000), so pass the cell through unchanged.
          const rawQuantity = parseQuantity(row[mapping.quantity_column]);
          const rawPrice = parseNumeric(row[mapping.entry_price_column]);

          // Infer side from quantity sign if no side column specified
          // Positive quantity = buy, Negative quantity = sell
          let side;
          if (mapping.side_column && row[mapping.side_column]) {
            side = parseSide(row[mapping.side_column]);
          } else {
            // Infer from quantity sign: negative quantity = sell, positive = buy
            side = rawQuantity < 0 ? 'short' : 'long';
          }

          const { tradeDate, entryTime } = parseCustomMappingDateTime(row, mapping, context);

          return {
            symbol: row[mapping.symbol_column] || '',
            tradeDate,
            entryTime,
            entryPrice: Math.abs(rawPrice), // Use absolute value for price
            quantity: Math.abs(rawQuantity), // Use absolute value for quantity
            side: side,
            commission: readCommission(row),
            fees: readFees(row),
            stopLoss: mapping.stop_loss_column ? parseNumeric(row[mapping.stop_loss_column], null) : null,
            takeProfit: mapping.take_profit_column ? parseNumeric(row[mapping.take_profit_column], null) : null,
            broker: 'custom'
          };
        };
      } else {
        parser = brokerParsers.generic;
      }

      const trade = parser(record, context);
      const allowZeroPrice = record._allow_zero_price === true;
      const transactionPriceCandidates = [
        trade.entryPrice,
        trade.exitPrice,
        trade.price
      ].map(value => parseNumeric(value, 0));
      const transactionPrice = transactionPriceCandidates.find(value => value > 0) || 0;
      const hasGenericTransactionFields = Boolean(
        trade.symbol &&
        trade.tradeDate &&
        trade.entryTime &&
        (transactionPrice > 0 || allowZeroPrice) &&
        normalizePositionQuantity(trade.quantity) > 0
      );

      // Order exports list cancelled and working orders next to fills. An
      // unfilled order is expected noise, not a broken row.
      const orderStatus = getUnfilledOrderStatus(record);
      if (!hasGenericTransactionFields && orderStatus) {
        if (diagnostics) {
          diagnostics.skippedRows++;
          diagnostics.expected_skipped_rows = (diagnostics.expected_skipped_rows || 0) + 1;
          diagnostics.skippedReasons.push({ row: rowIndex, reason: `Order not filled (status: ${orderStatus})` });
        }
        continue;
      }

      if (!hasGenericTransactionFields) {
        if (diagnostics) {
          diagnostics.invalidRows++;
          diagnostics.skippedReasons.push({
            row: rowIndex,
            reason: buildGenericValidationReason(trade, record, context)
          });
        }
        continue;
      }

      // Determine transaction type based on the parsed side
      // The generic parser returns 'long' or 'short' as the side
      // We need to convert this to buy/sell transactions
      let transactionSide;

      // If custom mapping was used with a side column, check that first
      if (customMapping && customMapping.side_column && record[customMapping.side_column]) {
        const sideValue = record[customMapping.side_column].toString().toLowerCase();
        if (sideValue.includes('buy') || sideValue.includes('purchase') || sideValue.includes('bot') || sideValue.includes('long')) {
          transactionSide = 'buy';
        } else if (sideValue.includes('sell') || sideValue.includes('sold') || sideValue.includes('sld') || sideValue.includes('short')) {
          transactionSide = 'sell';
        } else {
          // Fallback based on parsed side
          transactionSide = trade.side === 'short' ? 'sell' : 'buy';
        }
      } else {
        // Check if there's an explicit action/type field in the CSV
        const action = (
          record.Action || record.action ||
          record.Type || record.type ||
          record.trade_type || record['trade_type'] ||
          record.Side || record.side ||
          record.TransactionType || record['Transaction Type'] ||
          ''
        ).toLowerCase();

        if (action.includes('buy') || action.includes('purchase') || action.includes('bot')) {
          transactionSide = 'buy';
        } else if (action.includes('sell') || action.includes('sold') || action.includes('sld')) {
          transactionSide = 'sell';
        } else {
          // Fallback: use the parsed side from generic parser
          // If side is 'long', assume it's a buy; if 'short', assume it's a sell
          transactionSide = trade.side === 'short' ? 'sell' : 'buy';
        }
      }

      // Determine account identifier - user selection takes priority over CSV column
      const accountIdentifier = context.selectedAccountId
        ? context.selectedAccountId
        : context.accountColumnName
          ? extractAccountFromRecord(record, context.accountColumnName)
          : null;

      if (recordHasIsin(record)) securitySymbols.add(trade.symbol.toUpperCase());
      const instrumentData = resolveGenericInstrumentData(trade.symbol, securitySymbols);
      if (instrumentData.instrumentType === 'future' && !(instrumentData.pointValue > 0)) {
        throw new Error(`Unknown futures point value for ${trade.symbol}. Supply the contract multiplier or contact support before importing.`);
      }

      const split = splitRow(record);
      if (split && diagnostics) {
        diagnostics.skippedRows++;
        diagnostics.expected_skipped_rows = (diagnostics.expected_skipped_rows || 0) + 1;
        diagnostics.skippedReasons.push({ row: rowIndex, reason: 'Stock split, applied to the rows before it' });
      }
      (split ? splits : transactions).push({
        ...(split && { split }),
        symbol: trade.symbol.toUpperCase(),
        datetime: trade.entryTime,
        tradeDate: trade.tradeDate,
        side: transactionSide,
        quantity: Math.abs(normalizePositionQuantity(trade.quantity)),
        price: transactionPrice,
        commission: trade.commission || 0,
        fees: trade.fees || 0,
        broker: context.brokerTag || trade.broker || 'generic',
        orderId: trade.orderId || null,
        originalRecord: record,
        accountIdentifier,
        // Only read when the import converts to USD.
        currency: context.hasCurrencyColumn ? readRecordCurrency(record) : null
      });
    } catch (error) {
      console.error('Error parsing generic transaction:', error, record);
      if (diagnostics) {
        diagnostics.invalidRows++;
        diagnostics.skippedReasons.push({ row: rowIndex, reason: `Parse error: ${error.message}` });
      }
    }
  }

  applySplitRows(transactions, splits);

  // Sort transactions by datetime
  transactions.sort((a, b) => new Date(a.datetime) - new Date(b.datetime));

  console.log(`Parsed ${transactions.length} valid transactions from ${records.length} records`);

  // One position per account, currency and symbol
  const symbolGroups = {};
  for (const transaction of transactions) {
    const groupKey = JSON.stringify([transaction.accountIdentifier, transaction.currency, transaction.symbol]);
    if (!symbolGroups[groupKey]) {
      symbolGroups[groupKey] = [];
    }
    symbolGroups[groupKey].push(transaction);
  }

  console.log(`Processing ${Object.keys(symbolGroups).length} symbols`);

  // Process each symbol's transactions
  for (const symbolTransactions of Object.values(symbolGroups)) {
    const { symbol, currency, accountIdentifier } = symbolTransactions[0];
    console.log(`\nProcessing ${symbol}: ${symbolTransactions.length} transactions`);

    // Apply contract values to gross P&L while prices stay quoted per unit.
    // Futures use their point value and options normally represent 100 shares.
    const symbolInstrumentData = resolveGenericInstrumentData(symbol, securitySymbols);
    const contractMultiplier = symbolInstrumentData.instrumentType === 'future'
      ? (symbolInstrumentData.pointValue || 1)
      : symbolInstrumentData.instrumentType === 'option'
        ? (symbolInstrumentData.contractSize || 100)
        : 1;
    // Set instrument metadata before grouping can recalculate P&L.
    const instrumentTradeFields = ['future', 'option'].includes(symbolInstrumentData.instrumentType)
      ? symbolInstrumentData
      : null;

    // Initialize position tracking
    const lookupKeys = positionLookupKeys(symbol, symbolInstrumentData);
    const robinhood = symbolTransactions[0].broker === 'robinhood';
    const matches_saved_fill = robinhood ? createDateOnlyFillMatcher(lookupKeys, context) : null;
    let existingPosition = findExistingPosition(existingPositions, symbol, symbolInstrumentData);
    if (accountIdentifier && existingPosition?.account_identifier &&
        String(existingPosition.account_identifier) !== String(accountIdentifier)) {
      existingPosition = null; // the same symbol held in another account
    }
    const remaining = robinhood && existingPosition
      ? openQuantityFromStoredExecutions(existingPosition.executions, existingPosition.side) : null;
    const initialQuantity = remaining ?? normalizePositionQuantity(existingPosition?.quantity);
    let currentPosition = existingPosition?.side === 'short' ? -initialQuantity : initialQuantity;

    let currentTrade = existingPosition ? {
      symbol: symbol,
      entryTime: existingPosition.entryTime,
      tradeDate: existingPosition.tradeDate,
      side: existingPosition.side,
      ...(currency && { currency }),
      executions: Array.isArray(existingPosition.executions)
        ? existingPosition.executions
        : (existingPosition.executions ? JSON.parse(existingPosition.executions) : []),
      totalQuantity: initialQuantity,
      totalCommission: Number(existingPosition.commission || 0),
      totalFees: Number(existingPosition.fees || 0),
      entryValue: initialQuantity * existingPosition.entryPrice,
      exitValue: 0,
      broker: existingPosition.broker || 'generic',
      isExistingPosition: true,
      existingTradeId: existingPosition.id,
      newExecutionsAdded: 0
    } : null;

    if (existingPosition) {
      console.log(`  → Starting with existing ${existingPosition.side} position: ${existingPosition.quantity} shares @ $${existingPosition.entryPrice}`);
      console.log(`  → Initial position: ${currentPosition}`);
    }

    // Process each transaction chronologically
    for (const transaction of symbolTransactions) {
      let qty = transaction.quantity;
      const prevPosition = currentPosition;

      console.log(`\n  ${transaction.side.toUpperCase()} ${qty} @ $${transaction.price} | Position: ${currentPosition}`);

      const { _close_only, _allow_zero_price } = transaction.originalRecord;
      const newExecution = {
        action: transaction.side,
        quantity: qty,
        price: transaction.price,
        datetime: transaction.datetime,
        commission: transaction.commission,
        fees: transaction.fees,
        orderId: transaction.orderId,
        ...(transaction.split && { split: transaction.split })
      };

      // Check the original fill before allocating a close to available lots.
      const existsGlobally = robinhood
        ? matches_saved_fill(newExecution) || (_close_only && isReversalSplitDuplicate(newExecution, lookupKeys, context))
        : isExecutionDuplicateMultiKey(newExecution, lookupKeys, context);
      if (existsGlobally) {
        if (robinhood && diagnostics) diagnostics.duplicateExecutions = (diagnostics.duplicateExecutions || 0) + 1;
        continue;
      }

      if (_close_only === true || _allow_zero_price === true) {
        const available = Math.max(0, transaction.side === 'sell' ? currentPosition : -currentPosition);
        if (qty > available) {
          const unmatched = addQuantity(qty, -available);
          if (_allow_zero_price) {
            diagnostics?.warnings?.push(`Ignored ${unmatched} unmatched ${symbol} contract${unmatched === 1 ? '' : 's'} at expiration, assignment or exercise.`);
          } else {
            // A priced close outside the import window has no known basis.
            // Keep the exit and its share of the fees without inventing a fill.
            const side = transaction.side === 'sell' ? 'long' : 'short';
            const fees = Math.round(transaction.fees * 100 * unmatched / qty) / 100;
            newExecution.fees = Math.round((transaction.fees - fees) * 100) / 100;
            const executions = [{
              side, quantity: unmatched, entry_price: null, exit_price: transaction.price,
              exit_time: transaction.datetime, fees
            }];
            completedTrades.push({
              ...instrumentTradeFields, symbol, side, quantity: unmatched, broker: transaction.broker,
              accountIdentifier, tradeDate: transaction.tradeDate, entryTime: null, entryPrice: null,
              exitTime: transaction.datetime, exitPrice: transaction.price, pnl: null, pnlPercent: null,
              fees, commission: 0, executions, executionData: executions
            });
          }
          if (!available) continue;
          qty = available;
          newExecution.quantity = available;
        }
      }

      // Start new trade if going from flat to position
      if (currentPosition === 0) {
        currentTrade = {
          symbol: symbol,
          entryTime: transaction.datetime,
          tradeDate: transaction.tradeDate,
          side: transaction.side === 'buy' ? 'long' : 'short',
          executions: [],
          totalQuantity: 0,
          totalCommission: 0,
          totalFees: 0,
          entryValue: 0,
          exitValue: 0,
          broker: transaction.broker,
          accountIdentifier: transaction.accountIdentifier,
          ...(currency && { currency })
        };
        console.log(`  → Started new ${currentTrade.side} trade`);
      }

      // Add execution to current trade
      if (currentTrade) {
        // Check for duplicate executions in the current trade.
        // For fresh imports, we trust each CSV row is a unique execution
        // Only deduplicate if we have unique identifiers
        const executionExists = currentTrade.executions.some(exec => {
          // If both have order IDs, use that for comparison
          if (exec.orderId && newExecution.orderId) {
            return exec.orderId === newExecution.orderId;
          }
          // Without unique identifiers, don't deduplicate within the current import
          return false;
        });

        if (!executionExists) {
          currentTrade.executions.push(newExecution);
          if (currentTrade.isExistingPosition) {
            currentTrade.newExecutionsAdded++;
          }
        } else {
          console.log(`  [SKIP] Duplicate execution: ${newExecution.orderId || 'matching fill data'}`);
          continue;
        }

        currentTrade.totalCommission += transaction.commission;
        currentTrade.totalFees += newExecution.fees;
      }

      // Process the transaction and update position
      if (transaction.side === 'buy') {
        currentPosition = addQuantity(currentPosition, qty);

        if (currentTrade) {
          if (currentTrade.side === 'long') {
            // Adding to long position
            currentTrade.entryValue += qty * transaction.price;
            currentTrade.totalQuantity = addQuantity(currentTrade.totalQuantity, qty);
          } else if (currentTrade.side === 'short') {
            // Covering short position
            currentTrade.exitValue += qty * transaction.price;

            // Check if this is a partial close (position will still be negative after this buy)
            if (currentPosition < 0 && currentTrade.totalQuantity > 0) {
              const avgEntryPrice = currentTrade.entryValue / currentTrade.totalQuantity;
              // Update the last execution with exit info and P&L
              const lastExec = currentTrade.executions[currentTrade.executions.length - 1];
              if (lastExec && lastExec.action === 'buy') {
                lastExec.entryTime = currentTrade.entryTime;
                lastExec.exitTime = transaction.datetime;
                lastExec.exitPrice = transaction.price;
                lastExec.entryPrice = avgEntryPrice;
              }
            }
          }
        }
      } else if (transaction.side === 'sell') {
        currentPosition = addQuantity(currentPosition, -qty);

        if (currentTrade) {
          if (currentTrade.side === 'short') {
            // Adding to short position
            currentTrade.entryValue += qty * transaction.price;
            currentTrade.totalQuantity = addQuantity(currentTrade.totalQuantity, qty);
          } else if (currentTrade.side === 'long') {
            // Selling long position
            currentTrade.exitValue += qty * transaction.price;

            // Check if this is a partial close (position will still be positive after this sell)
            if (currentPosition > 0 && currentTrade.totalQuantity > 0) {
              const avgEntryPrice = currentTrade.entryValue / currentTrade.totalQuantity;
              // Update the last execution with exit info and P&L
              const lastExec = currentTrade.executions[currentTrade.executions.length - 1];
              if (lastExec && lastExec.action === 'sell') {
                lastExec.entryTime = currentTrade.entryTime;
                lastExec.exitTime = transaction.datetime;
                lastExec.exitPrice = transaction.price;
                lastExec.entryPrice = avgEntryPrice;
              }
            }
          }
        }
      }

      console.log(`  Position: ${prevPosition} → ${currentPosition}`);

      // Close trade if position goes to zero
      if (currentPosition === 0 && currentTrade && currentTrade.totalQuantity > 0) {
        // Calculate final values
        currentTrade.entryPrice = currentTrade.entryValue / currentTrade.totalQuantity;
        currentTrade.exitPrice = currentTrade.exitValue / currentTrade.totalQuantity;

        // Calculate P&L. entryValue/exitValue are raw price*qty (so entryPrice/
        // exitPrice stay per-contract); the contract multiplier is applied to the
        // gross gain/loss so futures are valued per point (e.g. ES = $50/pt).
        const totalCosts = currentTrade.totalCommission + currentTrade.totalFees;
        if (currentTrade.side === 'long') {
          currentTrade.pnl = (currentTrade.exitValue - currentTrade.entryValue) * contractMultiplier - totalCosts;
        } else {
          currentTrade.pnl = (currentTrade.entryValue - currentTrade.exitValue) * contractMultiplier - totalCosts;
        }

        const grossEntryValue = currentTrade.entryValue * contractMultiplier;
        currentTrade.pnlPercent = grossEntryValue > 0 ? (currentTrade.pnl / grossEntryValue) * 100 : 0;
        currentTrade.quantity = currentTrade.totalQuantity;
        currentTrade.commission = currentTrade.totalCommission;
        currentTrade.fees = currentTrade.totalFees;

        // Set proper entry and exit times
        const { entryTime, exitTime } = getExecutionTimeBounds(currentTrade.executions);
        if (entryTime && exitTime) {
          currentTrade.entryTime = entryTime;
          currentTrade.exitTime = exitTime;
        }

        // Mark as update if this was an existing position
        if (currentTrade.isExistingPosition) {
          currentTrade.isUpdate = currentTrade.newExecutionsAdded > 0;
          currentTrade.notes = `Closed position via generic import: ${currentTrade.executions.length} executions`;
          console.log(`  [CHECK] CLOSED existing ${currentTrade.side} position: P/L: $${currentTrade.pnl.toFixed(2)}`);
        } else {
          currentTrade.notes = `Round trip trade: ${currentTrade.executions.length} executions`;
          console.log(`  [CHECK] Completed ${currentTrade.side} trade: P/L: $${currentTrade.pnl.toFixed(2)}`);
        }

        if (instrumentTradeFields) {
          Object.assign(currentTrade, instrumentTradeFields);
        }

        currentTrade.executionData = currentTrade.executions;
        completedTrades.push(currentTrade);

        // Record the end time for time-gap-based grouping
        lastTradeEndTime[symbol] = transaction.datetime;

        currentTrade = null;
      }
    }

    if (robinhood && currentTrade?.isExistingPosition && !currentTrade.newExecutionsAdded) continue;

    // Handle remaining open position
    if (currentTrade && Math.abs(currentPosition) > 0) {
      const netQuantity = Math.abs(currentPosition);

      // For open positions
      currentTrade.entryPrice = currentTrade.totalQuantity > 0 ?
        currentTrade.entryValue / currentTrade.totalQuantity : 0;
      currentTrade.exitPrice = null;
      currentTrade.exitTime = null;
      currentTrade.quantity = netQuantity;
      currentTrade.totalQuantity = netQuantity;
      currentTrade.commission = currentTrade.totalCommission;
      currentTrade.fees = currentTrade.totalFees;
      currentTrade.pnl = 0;
      currentTrade.pnlPercent = 0;

      // Update side based on final position
      currentTrade.side = currentPosition > 0 ? 'long' : 'short';

      if (currentTrade.isExistingPosition) {
        currentTrade.isUpdate = true;
        currentTrade.notes = `Updated position via generic import: ${currentTrade.executions.length} executions`;
        console.log(`  [CHECK] UPDATED ${currentTrade.side} position: ${netQuantity} shares`);
      } else {
        currentTrade.notes = `Open position: ${currentTrade.executions.length} executions`;
        console.log(`  [CHECK] Created open ${currentTrade.side} position: ${netQuantity} shares`);
      }

      if (instrumentTradeFields) {
        Object.assign(currentTrade, instrumentTradeFields);
      }

      currentTrade.executionData = currentTrade.executions;
      completedTrades.push(currentTrade);
    }
  }

  console.log(`\n[SUCCESS] Created ${completedTrades.length} trades from ${transactions.length} transactions`);
  // Tell later instrument normalization not to promote ISIN-identified
  // securities to futures.
  for (const trade of completedTrades) {
    if (trade?.symbol && securitySymbols.has(String(trade.symbol).toUpperCase())) {
      markAsListedSecurity(trade);
    }
  }

  return completedTrades;
}

module.exports = {
  parseGenericTransactions
};
