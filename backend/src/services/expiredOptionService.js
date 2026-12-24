const db = require('../config/database');
const { realTradeSql } = require('../utils/sampleDataSql');
const { computeTradePnl, hasGroupedShape, deriveAction, isOpeningFill, isBuyAction, isSellAction } = require('./pnlEngine');
const AnalyticsCache = require('./analyticsCache');
const OptionStrategyGroupingService = require('./optionStrategyGroupingService');
const { expirationOutcome } = require('./optionSettlement');

const reasons = {
  api: 'option expired worthless',
  broker: 'Option expired worthless (broker sync)',
  scheduler: 'Option expired worthless (scheduler)'
};

// Some options trade until 16:15, and files without a time zone can put a fill
// hours late. A fill within a day of expiration still came before it.
function expires_at(trade, fills) {
  const expiry = trade.expiry_time.getTime();
  // Read times as the P&L engine does, so the expiry sorts after the fills.
  const last = Math.max(...fills.flatMap(fill => [fill.datetime, fill.entry_time ?? fill.entryTime, fill.exit_time ?? fill.exitTime])
    .map(value => Date.parse(value) || 0));
  return new Date(last > expiry && last < expiry + 86400000 ? last : expiry).toISOString();
}

// Close only unexited contracts. Let the same engine used by imports and
// manual fills allocate costs, match FIFO and stamp each realized exit.
function calculate_expiration(trade) {
  const quantity = Number(trade.quantity);
  const side = trade.side;
  let executions = trade.executions ?? [];
  if (typeof executions === 'string') executions = JSON.parse(executions);
  if (!Array.isArray(executions) || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new Error('Invalid option quantity or execution history');
  }
  if (!executions.length) {
    if (trade.entry_price == null) throw new Error('Missing option entry price');
    executions = [{ entry_price: Number(trade.entry_price), entry_time: trade.entry_time, quantity }];
  }

  const expiry = expires_at(trade, executions);
  if (hasGroupedShape(executions)) {
    executions = executions.map(leg => {
      if ((leg.exit_price ?? leg.exitPrice) != null) return leg;
      return { ...leg, exit_price: 0, exit_time: expiry };
    });
  } else {
    let remaining = 0;
    for (const fill of executions) {
      const action = deriveAction(fill, side);
      const size = Math.abs(Number(fill.quantity));
      if ((!isBuyAction(action) && !isSellAction(action)) || !Number.isSafeInteger(size) || !size) {
        throw new Error('Invalid option fill');
      }
      remaining += isOpeningFill(action, side) ? size : -size;
    }
    if (remaining <= 0) throw new Error('No open contracts in execution history');
    executions = [...executions, {
      action: side === 'long' ? 'sell' : 'buy', price: 0, quantity: remaining,
      datetime: expiry, note: 'Option expired worthless'
    }];
  }

  const { aggregate, annotatedExecutions } = computeTradePnl({
    side, executions, instrumentType: 'option', contractSize: trade.contract_size,
    fallbackCommission: trade.commission, fallbackFees: trade.fees,
    timezone: trade.timezone, tradeId: trade.id
  });
  if (!aggregate.is_fully_closed || aggregate.quantity !== quantity ||
      Date.parse(aggregate.exit_time) !== Date.parse(expiry)) {
    throw new Error('Option execution history does not reconcile with open position');
  }
  return {
    id: trade.id, version: trade.version, executions: annotatedExecutions,
    exit_time: expiry, exit_price: aggregate.exit_price, pnl: aggregate.pnl,
    pnl_percent: aggregate.pnl_percent, fees: aggregate.fees, commission: aggregate.commission
  };
}

// Closes the options that expired worthless. Ones that finished in the money, or
// whose underlying price cannot be found, stay open and are returned for review:
// they were exercised, assigned or cash settled at a price only the user knows.
async function close_expired_options(source, user_id, dry_run = false) {
  const scheduled = source === 'scheduler';
  if (!Object.hasOwn(reasons, source) || (!scheduled && !user_id)) throw new Error('Invalid option expiry scope');
  const { rows } = await db.query(`
    SELECT t.id, t.symbol, t.underlying_symbol, t.strike_price, t.option_type, t.expiration_date::text, t.quantity, t.side, t.entry_price, t.entry_time,
           t.contract_size, t.executions, t.commission, t.fees, t.xmin::text AS version, u.timezone,
           (t.expiration_date + TIME '16:00') AT TIME ZONE 'America/New_York' AS expiry_time
    FROM trades t JOIN users u ON u.id = t.user_id
    WHERE ${realTradeSql('t')} AND t.instrument_type = 'option'
      AND t.exit_time IS NULL AND t.exit_price IS NULL
      AND t.expiration_date < (CURRENT_TIMESTAMP AT TIME ZONE 'America/New_York')::date
      AND ${scheduled
        ? 'EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = t.user_id AND s.auto_close_expired_options)'
        : `t.user_id = $1 AND NOT EXISTS (SELECT 1 FROM user_settings s
            WHERE s.user_id = t.user_id AND s.auto_close_expired_options IS FALSE)`}
    ORDER BY t.expiration_date DESC
  `, scheduled ? [] : [user_id]);

  const updates = [];
  const preview = [];
  const needs_review = [];
  const outcomes = new Map();
  for (const row of rows) {
    // Legs of one expiry share a price, so ask once per contract.
    const contract = [row.underlying_symbol || row.symbol, row.expiration_date, row.option_type, row.strike_price, row.contract_size, row.entry_time?.toISOString().slice(0, 10)].join('|');
    if (!outcomes.has(contract)) outcomes.set(contract, await expirationOutcome(row));
    const reason = outcomes.get(contract);
    if (reason !== 'worthless') {
      const { id, symbol, expiration_date } = row;
      needs_review.push({ id, symbol, expiration_date, reason });
      continue;
    }
    try {
      updates.push(calculate_expiration(row));
      if (dry_run) preview.push(row);
    } catch (error) {
      console.warn(`[OPTIONS] Skipping trade ${row.id}: ${error.message}`);
    }
  }
  if (dry_run) return { closed: preview, needs_review };
  if (!updates.length) return { closed: [], needs_review };

  // One write per batch. A concurrent edit or another expiry worker changes
  // xmin, so stale calculations cannot overwrite a newer trade.
  const result = await db.query(`
    UPDATE trades t SET exit_time = x.exit_time, exit_price = x.exit_price,
      pnl = x.pnl, pnl_percent = x.pnl_percent, commission = x.commission, fees = x.fees,
      executions = x.executions, auto_closed = true, auto_close_reason = $2,
      notes = CASE WHEN $3 THEN concat_ws(' | ', NULLIF(t.notes, ''), 'Auto-closed: Option expired worthless')
                   ELSE t.notes END,
      r_value = ROUND(x.pnl / NULLIF(GREATEST(0, CASE WHEN t.side = 'long' THEN t.entry_price - t.stop_loss
        ELSE t.stop_loss - t.entry_price END) * t.quantity * COALESCE(NULLIF(t.contract_size, 0), 100), 0), 2),
      updated_at = NOW()
    FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, version text, executions jsonb,
      exit_time timestamptz, exit_price numeric, pnl numeric, pnl_percent numeric, commission numeric, fees numeric)
    WHERE t.id = x.id AND t.xmin::text = x.version AND t.exit_time IS NULL
    RETURNING t.id, t.user_id, t.symbol, t.expiration_date, t.side
  `, [JSON.stringify(updates), reasons[source], scheduled]);
  for (const id of new Set(result.rows.map(row => row.user_id))) {
    await AnalyticsCache.invalidate(id);
    await OptionStrategyGroupingService.rebuildUserGroupsSafe(id, reasons[source]);
  }
  return { closed: result.rows.map(({ user_id, ...trade }) => trade), needs_review };
}

module.exports = { close_expired_options, calculate_expiration, expires_at };
