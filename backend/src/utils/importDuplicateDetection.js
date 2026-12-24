const { quantitiesMatch } = require('./tradeQuantity');
const { optionContractKey } = require('./positionKeys');
const { settledInstrumentType } = require('./csv/tradingviewMarkets');
/**
 * Duplicate detection for CSV trade imports.
 *
 * Extracted from the inline predicate in trade.controller.js so that:
 * 1. It can be unit tested against the original O(new x existing) logic.
 * 2. Existing trades are pre-processed ONCE into an index (executions parsed
 *    a single time per row) instead of per (new, existing) comparison pair.
 *
 * Candidate selection preserves the original matching order:
 * - A (new, existing) pair is only ever considered when
 *   (symbols match strictly AND it is the same instrument) OR conids match.
 *   Time buckets narrow the search before these conditions are checked.
 * - Candidates are evaluated in the original row order of the existing-trades
 *   query result, preserving `.some()` first-match/last-mutation behavior.
 */

function parseExecutions(raw) {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (e) {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

function execTimestampMs(exec, mirrored = false) {
  const timestamp = exec?.datetime || exec?.entry_time || exec?.entryTime;
  if (!timestamp) return null;
  const time = new Date(timestamp).getTime();
  if (isNaN(time)) return null;
  return mirrored && isMirroredExecution(exec) ? new Date(exec.exit_time ?? exec.exitTime).getTime() : time;
}

/**
 * TradingView performance shorts used to be saved as longs that exit before
 * they enter. Their earlier time is the real entry, which is what a new import
 * of the same file reports.
 */
function isMirroredExecution(exec) {
  if (!exec || exec.datetime) return false;
  const entry = new Date(exec.entry_time ?? exec.entryTime ?? NaN).getTime();
  const exit = new Date(exec.exit_time ?? exec.exitTime ?? NaN).getTime();
  return exit < entry;
}

function newTradeInstrumentType(tradeData) {
  return tradeData.instrumentType || tradeData.instrument_type || 'stock';
}

/**
 * Same type, or a type an older import got wrong: MetaTrader rows were all
 * saved as stocks, listed shares shaped like a contract (PAH3) as futures, and
 * crypto, currency pairs and CFDs as stocks or futures. A symbol that settles
 * its own type (BINANCE:BTCUSDT) is one instrument whatever it was saved as.
 */
function isSameInstrument(row, type) {
  const stored_type = row.instrument_type || 'stock';
  return stored_type === type
    || row.broker === 'metatrader5'
    || (stored_type !== 'option' && type !== 'option' && settledInstrumentType(row.symbol) !== null)
    || (row.broker === 'tradingview' && stored_type === 'stock' && ['crypto', 'forex', 'cfd'].includes(type))
    || (stored_type === 'future' && type === 'stock' && /^[A-Z0-9]+[FGHJKMNQUVXZ]\d{1,2}$/.test(row.symbol));
}

function normalizeAccount(value) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  return str === '' ? null : str;
}

/**
 * Pre-process the existing-trades query rows into a lookup index.
 * Executions are parsed exactly once per row.
 *
 * @param {Array} rows - rows from the existing-trades SELECT (must include
 *   id, symbol, entry_time, entry_price, exit_price, pnl, quantity, side,
 *   executions, instrument_type, conid, broker and the option contract columns)
 * @returns {object} index for classifyImportTrade
 */
function buildExistingTradeIndex(rows) {
  const by_second = new Map();
  rows.forEach((row, rowIndex) => {
    const executions = parseExecutions(row.executions);
    const mirrored = row.broker === 'tradingview' && row.side === 'long' && executions.some(isMirroredExecution);
    const execTimes = [];
    for (const exec of executions) {
      const time = execTimestampMs(exec, mirrored);
      if (time !== null) execTimes.push(time);
    }

    const entry = {
      row,
      row_index: rowIndex,
      executions,
      exec_times: execTimes,
      mirrored,
      contract: optionContractKey(row),
      account: normalizeAccount(row.account_identifier ?? row.accountIdentifier)
    };

    // All matches require either a shared execution timestamp or entry
    // times less than a second apart. Index each row once per second.
    const seconds = new Set(execTimes.map(time => Math.floor(time / 1000)));
    const entry_time = new Date(row.entry_time).getTime();
    if (Number.isFinite(entry_time)) seconds.add(Math.floor(entry_time / 1000));
    for (const second of seconds) {
      if (!by_second.has(second)) by_second.set(second, []);
      by_second.get(second).push(entry);
    }
  });

  return { by_second, size: rows.length };
}

function getCandidates(index, tradeData, ctx = buildNewTradeContext(tradeData)) {
  const type = newTradeInstrumentType(tradeData);
  const account = normalizeAccount(tradeData.account_identifier ?? tradeData.accountIdentifier);
  const seconds = new Set();
  for (const timestamp of ctx.timestamps) seconds.add(Math.floor(timestamp / 1000));
  const start = Math.floor(new Date(tradeData.entry_time ?? tradeData.entryTime).getTime() / 1000);
  if (Number.isFinite(start)) {
    seconds.add(start - 1);
    seconds.add(start);
    seconds.add(start + 1);
  }
  const contract = optionContractKey(tradeData);
  const candidates = new Set();
  for (const second of seconds) {
    for (const entry of index.by_second.get(second) || []) {
      if (account !== null && account !== entry.account) continue;
      const { row } = entry;
      // Two contracts on one ticker are different trades even at the same
      // second. The same contract still matches when an older import saved it
      // under the broker's full symbol and typed it as a stock.
      if (contract && entry.contract) {
        if (contract === entry.contract) candidates.add(entry);
        continue;
      }
      if ((row.symbol === tradeData.symbol && isSameInstrument(row, type)) ||
          (tradeData.conid && tradeData.conid === row.conid)) candidates.add(entry);
    }
  }
  return [...candidates].sort((a, b) => a.row_index - b.row_index);
}

/**
 * Build the per-new-trade context (execution list + timestamp set) once,
 * instead of once per comparison pair as the old inline code did.
 */
function buildNewTradeContext(tradeData) {
  // For trades without an executionData array (e.g. non-grouped single
  // trades), create a temporary execution from the trade's entry/exit fields.
  let executionsToCheck = parseExecutions(tradeData.execution_data ?? tradeData.executionData ?? tradeData.executions);
  if (!executionsToCheck || executionsToCheck.length === 0) {
    executionsToCheck = [{
      datetime: tradeData.datetime,
      entry_time: tradeData.entry_time ?? tradeData.entryTime,
      exitTime: tradeData.exitTime,
      entryPrice: tradeData.entryPrice,
      quantity: tradeData.quantity,
      side: tradeData.side
    }];
  }

  const timestamps = new Set();
  for (const exec of executionsToCheck) {
    const time = execTimestampMs(exec);
    if (time !== null) timestamps.add(time);
  }

  return { executions_to_check: executionsToCheck, timestamps };
}

/**
 * Evaluate one (new trade, existing entry) pair. The caller guarantees the
 * symbol/instrument-type (or conid) gate already passed via the index.
 *
 * @returns {'duplicate'|'update'|'none'}
 */
function evaluateCandidate(tradeData, ctx, candidate, logger) {
  const existing = candidate.row;
  const existingExecutions = candidate.executions;
  const instrumentType = newTradeInstrumentType(tradeData);

  // Execution timestamp matching: the most precise duplicate detection.
  if (ctx.executions_to_check.length > 0 && existingExecutions.length > 0) {
    if (ctx.timestamps.size === 0) {
      if (logger) logger.logImport(`[DEBUG] No valid timestamps in new trade's executions, falling back to price/PnL matching`);
    } else {
      let matchingExecutionCount = 0;
      for (const time of candidate.exec_times) {
        if (ctx.timestamps.has(time)) matchingExecutionCount++;
      }

      if (matchingExecutionCount > 0) {
        const newTradeExecCount = ctx.executions_to_check.length;
        const existingExecCount = existingExecutions.length;

        if (newTradeExecCount <= existingExecCount) {
          // New trade has same or fewer executions - it's a duplicate.
          if (logger) logger.logImport(`Found duplicate based on execution timestamp match for ${tradeData.symbol} ${instrumentType} (${matchingExecutionCount} matching, new: ${newTradeExecCount}, existing: ${existingExecCount})`);
          return 'duplicate';
        }

        // New trade has MORE executions - this is an UPDATE, not a duplicate.
        if (logger) logger.logImport(`[PARTIAL CLOSE] Trade ${tradeData.symbol} has ${newTradeExecCount} executions vs ${existingExecCount} existing - NOT marking as duplicate (has additional data)`);
        return 'update';
      }
    }
  }

  // Fallback logic for trades without matching execution data.
  // For closed trades, check entry, exit, and P/L (with entry time within 1s).
  const exit_price = tradeData.exit_price ?? tradeData.exitPrice;
  const entry_price = tradeData.entry_price ?? tradeData.entryPrice;
  const entry_time = tradeData.entry_time ?? tradeData.entryTime;
  const closed = exit_price != null && exit_price !== '';
  const existing_closed = existing.exit_price != null && existing.exit_price !== '';
  if (closed && existing_closed) {
    const entryMatch = Math.abs(parseFloat(existing.entry_price) - parseFloat(entry_price)) < 0.01;
    const exitMatch = Math.abs(parseFloat(existing.exit_price) - parseFloat(exit_price)) < 0.01;
    const pnlMatch = Math.abs(parseFloat(existing.pnl || 0) - parseFloat(tradeData.pnl || 0)) < 0.01;
    const entryTimeMatch = Math.abs(new Date(existing.entry_time) - new Date(entry_time)) < 1000;

    return (entryMatch && exitMatch && pnlMatch && entryTimeMatch) ? 'duplicate' : 'none';
  }

  // For open trades, check entry price, quantity, side, and exact entry time.
  if (!closed && !existing_closed) {
    const isMatch = (
      Math.abs(parseFloat(existing.entry_price) - parseFloat(entry_price)) < 0.01 &&
      quantitiesMatch(existing.quantity, tradeData.quantity) &&
      existing.side === tradeData.side &&
      Math.abs(new Date(existing.entry_time) - new Date(entry_time)) < 1000
    );
    return isMatch ? 'duplicate' : 'none';
  }

  return 'none';
}

/**
 * Classify a parsed import trade against the pre-built index of existing
 * trades.
 *
 * Semantics match the original `existingTrades.rows.some(...)` predicate:
 * - Returns is_duplicate=true when any candidate matches as a duplicate
 *   (first match in row order wins, iteration stops).
 * - update_target carries the id/executions of the LAST candidate (in row
 *   order, before any duplicate match) that matched the partial-close branch
 *   (new trade has more executions than the existing one). The caller should
 *   set tradeData.isUpdate/existingTradeId/existingExecutions from it when
 *   the trade is not a duplicate.
 *
 * @returns {{ is_duplicate: boolean, update_target: null|{ id: any, executions: Array } }}
 */
function classifyImportTrade(tradeData, index, logger) {
  const ctx = buildNewTradeContext(tradeData);
  const candidates = getCandidates(index, tradeData, ctx);

  // Mirrored shorts were grouped with longs, so their fills can be spread over
  // other trades than the new import builds. All of them being stored is enough.
  if (ctx.timestamps.size > 0 && candidates.some(candidate => candidate.mirrored)) {
    const stored = new Set(candidates.flatMap(candidate => candidate.exec_times));
    if ([...ctx.timestamps].every(time => stored.has(time))) {
      return { is_duplicate: true, update_target: null };
    }
  }

  let updateTarget = null;
  for (const candidate of candidates) {
    const verdict = evaluateCandidate(tradeData, ctx, candidate, logger);
    if (verdict === 'duplicate') {
      return { is_duplicate: true, update_target: updateTarget };
    }
    if (verdict === 'update') {
      updateTarget = { id: candidate.row.id, executions: candidate.executions };
    }
  }

  return { is_duplicate: false, update_target: updateTarget };
}

module.exports = {
  buildExistingTradeIndex,
  classifyImportTrade,
  // Exported for unit tests
  getCandidates,
  buildNewTradeContext,
  evaluateCandidate
};
