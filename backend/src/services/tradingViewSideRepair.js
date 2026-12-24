// TradingView performance exports list a buy and a sell time. Older imports
// always read the buy as the entry, so shorts were saved as longs that closed
// before they opened, and were merged with real longs of the same day. The P&L
// is right either way; the side, prices, times and trade count are not.
const db = require('../config/database');
const AnalyticsCache = require('./analyticsCache');
const { realTradeSql } = require('../utils/sampleDataSql');
const { computeTradePnl } = require('./pnlEngine');
const { getUserTimezone } = require('../utils/timezone');
const { toEpochSeconds } = require('../utils/tradeFills');
const Trade = require('../models/Trade');

const times = leg => [toEpochSeconds(leg.entryTime ?? leg.entry_time), toEpochSeconds(leg.exitTime ?? leg.exit_time)];
const reversed = leg => {
  const [entry, exit] = times(leg);
  return entry !== null && exit !== null && exit < entry;
};

function swap(leg) {
  const next = { ...leg, side: 'short' };
  for (const [a, b] of [['entryTime', 'exitTime'], ['entryPrice', 'exitPrice'], ['entry_time', 'exit_time'], ['entry_price', 'exit_price']]) {
    delete next[a];
    delete next[b];
    if (leg[b] !== undefined) next[a] = leg[b];
    if (leg[a] !== undefined) next[b] = leg[a];
  }
  return next;
}

// The trade as one or two one-sided trades, or null when it does not add up.
function separateSides(trade, timezone) {
  const legs = Array.isArray(trade.executions) ? trade.executions : [];
  if (trade.side !== 'long' || !legs.some(reversed) || legs.some(leg => times(leg).includes(null))) return null;
  const parts = [
    { side: 'long', legs: legs.filter(leg => !reversed(leg)) },
    { side: 'short', legs: legs.filter(reversed).map(swap) }
  ].filter(part => part.legs.length).map(({ side, legs: executions }) => {
    const { aggregate, annotatedExecutions } = computeTradePnl({
      side, executions, instrumentType: trade.instrument_type, contractSize: trade.contract_size,
      pointValue: trade.point_value, timezone, tradeId: trade.id
    });
    // Fill times are UTC but carry no offset, which PostgreSQL would read as local.
    const utc = value => new Date(toEpochSeconds(value) * 1000).toISOString();
    // A stop belongs to one side only; on the other side it cannot define risk.
    const r_value = trade.stop_loss == null || aggregate.exit_price == null ? null
      : Trade.calculateRValue(aggregate.entry_price, Number(trade.stop_loss), aggregate.exit_price, side, {
        quantity: aggregate.quantity, commission: aggregate.commission, fees: aggregate.fees, instrumentType: trade.instrument_type,
        contractSize: trade.contract_size, pointValue: trade.point_value, symbol: trade.symbol, underlyingAsset: trade.underlying_asset });
    return { side, ...aggregate, r_value, entry_time: utc(aggregate.entry_time), exit_time: aggregate.exit_time && utc(aggregate.exit_time),
      trade_date: String(aggregate.entry_time).slice(0, 10), executions: annotatedExecutions };
  });
  const total = key => parts.reduce((sum, part) => sum + Number(part[key]), 0);
  const costs = Number(trade.commission || 0) + Number(trade.fees || 0);
  if (!parts.every(part => part.is_fully_closed) ||
      !(Math.abs(total('pnl') - Number(trade.pnl)) < 0.02) ||
      !(Math.abs(total('commission') + total('fees') - costs) < 0.02) ||
      !(Math.abs(total('quantity') - Number(trade.quantity)) < 1e-6)) return null;
  return parts;
}

const FIELDS = ['side', 'quantity', 'entry_price', 'exit_price', 'entry_time', 'exit_time', 'trade_date',
  'commission', 'fees', 'pnl', 'pnl_percent', 'r_value', 'executions'];
const DERIVED = { mae: null, mfe: null, post_exit_mae: null, post_exit_mfe: null, management_r: null,
  quality_grade: null, quality_score: null, quality_metrics: null };

async function repair(user_id) {
  const timezone = await getUserTimezone(user_id);
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version FROM trades t
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND t.broker = 'tradingview' AND t.side = 'long'
      AND t.exit_time IS NOT NULL AND jsonb_typeof(t.executions) = 'array'`, [user_id]);

  const result = { flipped: 0, separated: 0, skipped: 0 };
  const ids = [];
  for (const trade of rows) {
    if (!trade.executions.some(reversed)) continue;
    const parts = separateSides(trade, timezone);
    if (!parts) {
      result.skipped++;
      console.warn(`[TRADINGVIEW] Trade ${trade.id} does not reconcile by side; left unchanged`);
      continue;
    }
    await db.withTransaction(async client => {
      // The row keeps its id, notes and attachments. When it held both sides
      // the shorts become a second trade copied from it, including when it was
      // imported, so later repairs of old imports still find it.
      const [first, second] = parts;
      const values = part => Object.fromEntries(FIELDS.map(field => [field, part[field]]));
      const updated = await client.query(`
        UPDATE trades t SET (${FIELDS.join(', ')}) = (SELECT ${FIELDS.map(field => `x.${field}`).join(', ')}
            FROM jsonb_populate_record(NULL::trades, $2::jsonb) x),
          ${Object.keys(DERIVED).map(field => `${field} = NULL`).join(', ')}, updated_at = NOW()
        WHERE id = $1 AND xmin::text = $3 RETURNING id`,
      [trade.id, JSON.stringify(values(first)), trade.version]);
      if (!updated.rowCount) return;
      ids.push(trade.id);
      if (!second) {
        result.flipped++;
        return;
      }
      const copy = await client.query(`
        INSERT INTO trades SELECT (jsonb_populate_record(NULL::trades, to_jsonb(t) || $2::jsonb
          || jsonb_build_object('id', gen_random_uuid(), 'updated_at', NOW()))).*
        FROM trades t WHERE id = $1 RETURNING id`,
      [trade.id, JSON.stringify({ ...DERIVED, ...values(second) })]);
      ids.push(copy.rows[0].id);
      result.separated++;
    });
  }
  if (ids.length) {
    await db.query(`INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
      SELECT kind, data, 4, $1::uuid, 'pending', NOW() FROM (VALUES
        ('mae_recalc', jsonb_build_object('userId', $1::uuid, 'tradeIds', $2::jsonb, 'includePostExit', true)),
        ('quality_backfill', jsonb_build_object('userId', $1::uuid))) AS jobs(kind, data)
      WHERE kind = 'mae_recalc' OR NOT EXISTS (SELECT 1 FROM job_queue q
        WHERE q.type = kind AND q.user_id = $1::uuid AND q.status = 'pending')`, [user_id, JSON.stringify(ids)]);
    await AnalyticsCache.invalidate(user_id);
  }
  return result;
}

module.exports = { repair, separateSides };
