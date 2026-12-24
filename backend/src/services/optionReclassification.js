// Older imports saved spelled-out option contracts ("AAPL 03/20/2026 200.00 C")
// as shares of a stock with that name, so their P&L is missing the contract
// multiplier. Restore the contract from the symbol and restate the trade.
const db = require('../config/database');
const AnalyticsCache = require('./analyticsCache');
const OptionStrategyGroupingService = require('./optionStrategyGroupingService');
const { realTradeSql } = require('../utils/sampleDataSql');
const { parseInstrumentData } = require('../utils/csv/shared');
const { parseExecutions, asNumber } = require('../utils/tradeFills');
const Trade = require('../models/Trade');

// Loose on purpose; the import parser makes the decision.
const CANDIDATE_SQL = `COALESCE(t.instrument_type, 'stock') = 'stock' AND t.symbol ~ '\\d'
  AND (t.symbol ~* '\\d{6}[CP]\\d' OR t.symbol ~* '\\d_[CP]\\d' OR t.symbol ~* '\\s.*\\d.*(C|P|CALL|PUT)$')`;

// Some files were converted to share counts before import: every quantity is a
// multiple of 100 and costs come to a cent or less a unit. Those P&L figures
// are already right.
function countedInShares(trades) {
  return trades.length >= 3 && trades.every(trade => Number(trade.quantity) % 100 === 0) &&
    trades.some(trade => costs(trade) > 0) &&
    trades.every(trade => Math.abs(costs(trade)) / Number(trade.quantity) < 0.1);
}

const costs = trade => (Number(trade.commission) || 0) + (Number(trade.fees) || 0);

function restate(trade, contract, inShares) {
  const multiplier = Number(contract.contractSize);
  const quantity = Number(trade.quantity) / (inShares ? multiplier : 1);
  const entry_price = Number(trade.entry_price);
  // contract_size is a whole number, so options on half-dollar futures cannot be stored.
  if (!(Number.isInteger(multiplier) && multiplier > 0) || !(quantity > 0) || !(entry_price >= 0)) return null;

  let { pnl, pnl_percent } = trade;
  let r_value = null;
  if (trade.exit_time) {
    const move = (asNumber(trade.exit_price) - entry_price) * (trade.side === 'short' ? -1 : 1) * Number(trade.quantity);
    const stored = asNumber(trade.pnl);
    // Average prices are rounded, so take the exact gross from the stored P&L.
    const tolerance = 0.02 + Number(trade.quantity) * 0.00001;
    if (asNumber(trade.exit_price) === null || stored === null || !(Math.abs(stored + costs(trade) - move) < tolerance)) return null;
    pnl = (stored + costs(trade)) * (inShares ? 1 : multiplier) - costs(trade);
    pnl_percent = entry_price > 0 ? pnl / (entry_price * quantity * multiplier) * 100 : null;
    if (trade.stop_loss != null) {
      r_value = Trade.calculateRValue(entry_price, Number(trade.stop_loss), Number(trade.exit_price), trade.side, {
        quantity, commission: trade.commission, fees: trade.fees, instrumentType: 'option', contractSize: multiplier,
        symbol: contract.underlyingSymbol });
    }
  }

  // Realized amounts are rebuilt from the fills once their stamps are gone.
  const executions = parseExecutions(trade.executions).map(fill => {
    const { realized_pnl, gross_realized_pnl, exit_date, ...rest } = fill;
    return inShares && rest.quantity != null ? { ...rest, quantity: Number(rest.quantity) / multiplier } : rest;
  });
  return { id: trade.id, version: trade.version, symbol: contract.underlyingSymbol, underlying_symbol: contract.underlyingSymbol,
    strike_price: contract.strikePrice, expiration_date: contract.expirationDate, option_type: contract.optionType,
    contract_size: multiplier, quantity, pnl, pnl_percent, r_value, executions };
}

async function reclassify(user_id) {
  const { rows } = await db.query(`
    SELECT t.id, t.import_id, t.symbol, t.side, t.quantity, t.entry_price, t.exit_price, t.exit_time, t.pnl, t.pnl_percent,
           t.commission, t.fees, t.stop_loss, t.executions, t.xmin::text AS version
    FROM trades t WHERE t.user_id = $1 AND ${realTradeSql('t')} AND ${CANDIDATE_SQL}`, [user_id]);

  const imports = new Map();
  for (const trade of rows) {
    const contract = parseInstrumentData(trade.symbol);
    if (contract?.instrumentType !== 'option') continue;
    if (!imports.has(trade.import_id)) imports.set(trade.import_id, []);
    imports.get(trade.import_id).push({ ...trade, contract });
  }

  const updates = [];
  let skipped = 0;
  for (const trades of imports.values()) {
    const inShares = countedInShares(trades);
    for (const trade of trades) {
      const next = restate(trade, trade.contract, inShares);
      if (next) updates.push(next);
      else {
        skipped++;
        console.warn(`[OPTIONS] Trade ${trade.id} does not reconcile as an option; left unchanged`);
      }
    }
  }
  if (!updates.length) return { updated: 0, skipped };

  const { rowCount } = await db.query(`
    WITH restated AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, version text, symbol text, underlying_symbol text,
        strike_price numeric, expiration_date date, option_type text, contract_size numeric, quantity numeric,
        pnl numeric, pnl_percent numeric, r_value numeric, executions jsonb)
    ), logged AS (
      INSERT INTO trade_repair_log (user_id, trade_id, kept_trade_id, reason, original)
      SELECT t.user_id, t.id, t.id, 'option_contract', to_jsonb(t) FROM trades t JOIN restated x ON t.id = x.id
      WHERE t.user_id = $2 AND t.xmin::text = x.version
    ), updated AS (
      UPDATE trades t SET instrument_type = 'option', symbol = x.symbol, underlying_symbol = x.underlying_symbol,
        strike_price = x.strike_price, expiration_date = x.expiration_date, option_type = x.option_type,
        contract_size = x.contract_size, quantity = x.quantity, pnl = x.pnl, pnl_percent = x.pnl_percent,
        executions = CASE WHEN jsonb_array_length(x.executions) > 0 THEN x.executions ELSE t.executions END,
        r_value = x.r_value, mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
        quality_grade = NULL, quality_score = NULL, quality_metrics = NULL, updated_at = NOW()
      FROM restated x WHERE t.id = x.id AND t.user_id = $2 AND t.xmin::text = x.version
      RETURNING t.id
    ), queued AS (
      INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
      SELECT 'quality_backfill', jsonb_build_object('userId', $2::uuid), 4, $2::uuid, 'pending', NOW()
      WHERE EXISTS (SELECT 1 FROM updated) AND NOT EXISTS (
        SELECT 1 FROM job_queue q WHERE q.type = 'quality_backfill' AND q.user_id = $2::uuid AND q.status = 'pending')
    )
    SELECT id FROM updated`, [JSON.stringify(updates), user_id]);
  if (rowCount) {
    await AnalyticsCache.invalidate(user_id);
    await OptionStrategyGroupingService.rebuildUserGroupsSafe(user_id, 'option contracts restored');
  }
  return { updated: rowCount, skipped: skipped + updates.length - rowCount };
}

module.exports = { reclassify, restate, countedInShares };
