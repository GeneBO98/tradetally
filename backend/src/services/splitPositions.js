const db = require('../config/database');
const { realTradeSql } = require('../utils/sampleDataSql');
const { computeTradePnl } = require('./pnlEngine');
const { parseExecutions } = require('../utils/tradeFills');
const { fillDate, rescaleFill, scaleTargets, spans, isBefore, hasEvent } = require('../utils/splitFills');
const { getUserTimezone } = require('../utils/timezone');

// Splits from the open-position check and from the historical reference table.
// stock_splits.ratio is rounded to four places, so use its factors.
const EVENTS_SQL = `
  SELECT DISTINCT ON (symbol, split_date) symbol, split_date, ratio FROM (
    SELECT UPPER(TRIM(symbol)) AS symbol, split_date, to_factor / from_factor AS ratio, 0 AS source
    FROM stock_splits WHERE from_factor > 0 AND to_factor > 0
    UNION ALL
    SELECT h.symbol, (e->>'date')::date, (e->>'ratio')::numeric, 1
    FROM stock_split_history h CROSS JOIN LATERAL jsonb_array_elements(h.events) e
    WHERE (e->>'ratio')::numeric > 0
  ) known
  WHERE split_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/New_York')::date
  ORDER BY symbol, split_date, source`;

// Below about 1.8:1 an ordinary price move can look like the split itself.
const DECISIVE = Math.log(1.8);
const TOLERANCE = Math.log(1.25);
const close = (a, b) => Math.abs(Number(a) - Number(b)) <= Math.max(1e-4, Math.abs(Number(b)) * 1e-4);
const nearer = (value, a, b) => Math.abs(Math.log(value / a)) < Math.abs(Math.log(value / b));

// A price saved before the first session on the new basis is on the old one.
// Alpha Vantage daily bars are as traded, however late they are fetched.
const stale = (row, date) => `(${row}.data_source = 'alphavantage' AND ${row}.price_date < ${date}
  OR ${row}.updated_at AT TIME ZONE current_setting('TimeZone') < (${date} + TIME '09:30') AT TIME ZONE 'America/New_York')`;

/** Put cached daily prices on one scale. Later splits repeat this once each. */
async function repairCachedPrices() {
  const { rowCount } = await db.query(`
    WITH events AS (${EVENTS_SQL}), confirmed AS (
      SELECT e.symbol, e.split_date, e.ratio FROM events e
      JOIN LATERAL (SELECT close, price_date FROM historical_prices h
        WHERE h.symbol = e.symbol AND h.price_date <= e.split_date AND h.close > 0 AND ${stale('h', 'e.split_date')}
        ORDER BY h.price_date DESC LIMIT 1) before ON TRUE
      JOIN LATERAL (SELECT COALESCE(NULLIF(open, 0), close) AS price, price_date FROM historical_prices h
        WHERE h.symbol = e.symbol AND h.price_date >= e.split_date AND h.close > 0 AND NOT ${stale('h', 'e.split_date')}
        ORDER BY h.price_date LIMIT 1) after ON TRUE
      WHERE before.price_date > e.split_date - 10 AND after.price_date < e.split_date + 10
        -- The step must look like the split, not like ordinary movement.
        AND ABS(LN(before.close / after.price / e.ratio)) < ABS(LN(before.close / after.price))
    ), factors AS (
      SELECT h.symbol, h.price_date, EXP(SUM(LN(c.ratio))) AS ratio
      FROM historical_prices h JOIN confirmed c ON c.symbol = h.symbol AND h.price_date <= c.split_date AND ${stale('h', 'c.split_date')}
      GROUP BY h.symbol, h.price_date
    )
    UPDATE historical_prices h SET open = h.open / f.ratio, high = h.high / f.ratio,
      low = h.low / f.ratio, close = h.close / f.ratio, volume = ROUND(h.volume * f.ratio),
      data_source = CASE WHEN h.data_source = 'alphavantage' THEN 'alphavantage_adjusted' ELSE h.data_source END,
      updated_at = CURRENT_TIMESTAMP
    FROM factors f WHERE h.symbol = f.symbol AND h.price_date = f.price_date`);
  if (rowCount) console.log(`[SPLITS] Restated ${rowCount} cached daily prices`);
  return rowCount;
}

// Symbols without a usable reference price are retried weekly, not daily.
const unavailable = new Map();

// Split-adjusted close on a past date, used to tell raw broker prices from
// prices the broker has already restated. Rows saved before the latest split
// are not evidence.
async function adjustedClose(symbol, date, since, fetch) {
  const start = new Date(Date.parse(date) - 5 * 86400000).toISOString().slice(0, 10);
  const { rows: [cached] } = await db.query(`SELECT close FROM historical_prices WHERE symbol = $1
    AND price_date BETWEEN $2 AND $3 AND close > 0 AND data_source IS DISTINCT FROM 'alphavantage'
    AND updated_at::date > $4::date ORDER BY price_date DESC LIMIT 1`, [symbol, start, date, since]);
  if (cached) return Number(cached.close);
  if (!fetch || unavailable.get(symbol) > Date.now()) return null;
  const feed = require('../utils/finnhub');
  if (!feed.isConfigured()) return null;
  try {
    const candles = await feed.getStockCandles(symbol, 'D', Date.parse(start) / 1000, Date.parse(date) / 1000 + 86399,
      { background: true, source: 'split_positions' });
    const bars = Array.isArray(candles) ? candles : (candles?.c || []).map((close, i) => ({ close, time: candles.t[i] }));
    const price = Number(bars.filter(bar => bar.time * 1000 < Date.parse(date) + 86400000).at(-1)?.close);
    if (price > 0) return price;
  } catch (error) {
    console.warn(`[SPLITS] No reference price for ${symbol}: ${error.message}`);
  }
  unavailable.set(symbol, Date.now() + 7 * 86400000);
  return null;
}

const product = events => events.reduce((ratio, event) => ratio * event.ratio, 1);

/**
 * Which splits the recorded price predates. A row saved before a split is raw
 * for that split. Otherwise the broker may already have restated it, so compare
 * with the adjusted close. Null means the evidence is not good enough.
 */
async function rawEvents({ symbol, price, date, saved, events, fetch }) {
  const later = events.filter(event => event.date > date);
  const certain = later.filter(event => saved && saved < event.date);
  const doubtful = later.filter(event => !certain.includes(event));
  if (!doubtful.length) return certain;
  const size = Math.log(product(doubtful));
  if (Math.abs(size) < DECISIVE || !(price > 0)) return null;
  const reference = await adjustedClose(symbol, date, later.at(-1).date, fetch);
  if (!(reference > 0)) return null;
  const move = Math.log(price / reference / product(certain));
  if (Math.abs(move - size) < TOLERANCE) return later;
  return Math.abs(move) < TOLERANCE ? certain : null;
}

const total = (fills, side) => fills.reduce((sum, fill) => {
  const label = String(fill.action || fill.type || fill.side || '').toLowerCase();
  const opens = side === 'short' ? /^(sell|short|entry)/ : /^(buy|long|entry)/;
  const entry = fill.entry_price ?? fill.entryPrice;
  return entry != null || opens.test(label) ? sum + Math.abs(Number(fill.quantity) || 0) : sum;
}, 0);

/** The splits whose effect is missing from this position's fills. */
async function missingSplits(trade, events, fetch) {
  const fills = parseExecutions(trade.executions);
  const first = fills.find(fill => fillDate(fill.datetime ?? fill.entryTime ?? fill.entry_time));
  const date = fillDate(first ? first.datetime ?? first.entryTime ?? first.entry_time : trade.entry_time);
  const price = Number(first ? first.price ?? first.entryPrice ?? first.entry_price : trade.entry_price);
  const logged = events.filter(event => event.logged);
  if (logged.length) {
    // The old adjuster changed the position's columns but not its fills.
    if (!fills.length) return events;
    const before = Number(logged[0].original_quantity);
    const after = before * product(logged);
    if (close(total(fills, trade.side), after) && !close(before, after)) return [];
  }
  return rawEvents({ symbol: events[0].symbol, price, date, saved: fillDate(trade.created_at), events, fetch });
}

// Levels may have been set before or after the split: move the ones that sit
// nearer the old entry. A small split is too close to call, so follow the fills.
function scaleLevels(trade, ratio, entry, restated) {
  const old = value => value > 0 && (Math.abs(Math.log(ratio)) < DECISIVE ? restated : nearer(value, entry * ratio, entry));
  const level = value => value != null && old(Number(value)) ? Number(value) / ratio : value;
  const list = value => typeof value === 'string' ? JSON.parse(value) : value;
  const targets = list(trade.take_profit_targets);
  const history = list(trade.risk_level_history);
  return {
    stop_loss: level(trade.stop_loss),
    take_profit: level(trade.take_profit),
    take_profit_targets: Array.isArray(targets)
      ? targets.map(target => old(Number(target?.price)) ? scaleTargets([target], ratio)[0] : target) : targets,
    risk_level_history: Array.isArray(history) ? history.map(item => ({
      ...item, old_value: level(item.old_value), new_value: level(item.new_value),
      ...(old(Number(item.old_value)) && item.remaining_shares != null
        ? { remaining_shares: Number(item.remaining_shares) * ratio } : {})
    })) : history
  };
}

async function record(client, trade, event, basis, ratio) {
  const { rows: [split] } = await client.query(`
    INSERT INTO stock_splits (symbol, split_date, from_factor, to_factor, ratio, processed)
    VALUES ($1, $2, $3, $4, $5, TRUE)
    ON CONFLICT (symbol, split_date) DO UPDATE SET processed = TRUE RETURNING id`,
  [event.symbol, event.date, event.ratio < 1 ? 1 / event.ratio : 1, event.ratio < 1 ? 1 : event.ratio, event.ratio]);
  await client.query(`
    INSERT INTO trade_split_adjustments (trade_id, split_id, original_quantity, adjusted_quantity,
      original_price, adjusted_price, adjustment_ratio, fill_basis)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (trade_id, split_id) DO UPDATE SET fill_basis = EXCLUDED.fill_basis`,
  [trade.id, split.id, trade.quantity, Number(trade.quantity) * ratio, trade.entry_price,
    Number(trade.entry_price) / ratio, ratio, basis]);
}

async function adjustTrade(client, trade, events, missing) {
  const fills = parseExecutions(trade.executions);
  const restate = missing.filter(event => !fills.length || fills.some(fill => isBefore(fill, event.date) && !hasEvent(fill, event.date)));
  // A round trip across the split, or a fill with no date, cannot be placed.
  const undated = fill => !fillDate(fill?.datetime ?? fill?.entryTime ?? fill?.entry_time ?? fill?.exitTime ?? fill?.exit_time);
  const review = missing.length > 0 && fills.some(fill => undated(fill) || restate.some(event => spans(fill, event.date)));

  if (!review && (restate.length || events.some(event => event.logged))) {
    const unlogged = product(restate.filter(event => !event.logged));
    const next = {
      quantity: Number(trade.quantity) * unlogged,
      entry_price: Number(trade.entry_price) / unlogged,
      exit_price: null, exit_time: null, pnl: trade.pnl, pnl_percent: trade.pnl_percent,
      commission: trade.commission, fees: trade.fees, executions: fills
    };
    let closed = false;
    if (fills.length) {
      const result = computeTradePnl({
        side: trade.side, instrumentType: 'stock',
        executions: restate.reduce((list, event) => list.map(fill => rescaleFill(fill, event)), fills),
        fallbackCommission: trade.commission, fallbackFees: trade.fees,
        timezone: await getUserTimezone(trade.user_id), tradeId: trade.id
      });
      const { aggregate } = result;
      if (!(aggregate.quantity > 0) || !(aggregate.entry_price > 0)) throw new Error('Fills do not reconcile after the split');
      closed = aggregate.is_fully_closed;
      Object.assign(next, { quantity: aggregate.quantity, entry_price: aggregate.entry_price,
        pnl: aggregate.pnl, pnl_percent: aggregate.pnl_percent, commission: aggregate.commission, fees: aggregate.fees,
        executions: result.annotatedExecutions,
        exit_price: closed ? aggregate.exit_price : null, exit_time: closed ? aggregate.exit_time : null });
    }
    const levels = scaleLevels(trade, product(events), next.entry_price, restate.length > 0);
    const adjusted = restate.length > 0 || fills.some(fill => fill?.split);
    const rate = Number(trade.exchange_rate) || 1;
    const Trade = require('../models/Trade');
    const r_value = closed && levels.stop_loss != null ? Trade.calculateRValue(next.entry_price, Number(levels.stop_loss),
      next.exit_price, trade.side, { quantity: next.quantity, commission: next.commission, fees: next.fees, instrumentType: 'stock', symbol: trade.symbol }) : null;
    await client.query(`
      UPDATE trades SET quantity = $2, entry_price = $3, exit_price = $4, exit_time = $5, pnl = $6, pnl_percent = $7,
        commission = $8, fees = $9, executions = $10::jsonb, stop_loss = $11, take_profit = $12,
        take_profit_targets = $13::jsonb, risk_level_history = $14::jsonb, r_value = $15,
        original_entry_price_currency = CASE WHEN original_entry_price_currency IS NOT NULL THEN $16::numeric END,
        split_adjusted = $17,
        original_quantity = CASE WHEN $17 THEN COALESCE(original_quantity, quantity) END,
        original_entry_price = CASE WHEN $17 THEN COALESCE(original_entry_price, entry_price) END,
        mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
        quality_grade = NULL, quality_score = NULL, quality_metrics = NULL, updated_at = NOW()
      WHERE id = $1`,
    [trade.id, next.quantity, next.entry_price, next.exit_price, next.exit_time, next.pnl, next.pnl_percent,
      next.commission, next.fees, fills.length ? JSON.stringify(next.executions) : trade.executions == null ? null : JSON.stringify(trade.executions),
      levels.stop_loss, levels.take_profit,
      levels.take_profit_targets == null ? null : JSON.stringify(levels.take_profit_targets),
      levels.risk_level_history == null ? null : JSON.stringify(levels.risk_level_history),
      r_value, next.entry_price / rate, adjusted]);
    for (const kind of ['quality_backfill', ...(closed ? ['mae_recalc'] : [])]) {
      await client.query(`INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
        SELECT $1::varchar, jsonb_build_object('userId', $2::uuid), 4, $2::uuid, 'pending', NOW()
        WHERE NOT EXISTS (SELECT 1 FROM job_queue WHERE type = $1::varchar AND user_id = $2::uuid AND status = 'pending'
          AND data->>'importId' IS NULL AND data->>'cursorId' IS NULL)`, [kind, trade.user_id]);
    }
  }
  for (const event of events) {
    await record(client, trade, event, review ? 'review' : restate.includes(event) ? 'restated' : 'broker', event.ratio);
  }
}

/**
 * Apply recorded splits to open stock positions, once per position and split.
 * Covers positions imported after the split was first seen, and repairs those
 * whose columns were adjusted while their fills were not. `fetch` permits
 * market-data calls; imports and syncs pass false and leave doubtful rows to
 * the daily job.
 */
async function applyToTrades({ user_id = null, fetch = true } = {}) {
  const { rows } = await db.query(`
    WITH events AS (${EVENTS_SQL})
    SELECT t.id, jsonb_agg(jsonb_build_object('symbol', e.symbol, 'date', e.split_date::text, 'ratio', e.ratio,
      'logged', a.id IS NOT NULL, 'original_quantity', a.original_quantity, 'original_price', a.original_price)
      ORDER BY e.split_date) AS events
    FROM trades t JOIN events e ON e.symbol = UPPER(TRIM(t.symbol)) AND t.entry_time::date <= e.split_date
    LEFT JOIN stock_splits s ON UPPER(TRIM(s.symbol)) = e.symbol AND s.split_date = e.split_date
    LEFT JOIN trade_split_adjustments a ON a.trade_id = t.id AND a.split_id = s.id
    WHERE ${realTradeSql('t')} AND ($1::uuid IS NULL OR t.user_id = $1)
      AND t.exit_price IS NULL AND t.exit_time IS NULL AND COALESCE(t.instrument_type, 'stock') = 'stock'
      AND a.fill_basis IS NULL
    GROUP BY t.id`, [user_id]);

  const users = new Set();
  const outcome = { adjusted: 0, unresolved: 0 };
  for (const { id, events: found } of rows) {
    let client;
    try {
      const { rows: [trade] } = await db.query('SELECT *, xmin::text AS version FROM trades WHERE id = $1', [id]);
      const entered = trade && fillDate(trade.entry_time);
      const events = found.map(event => ({ ...event, ratio: Number(event.ratio) })).filter(event => entered < event.date);
      if (!events.length) continue;
      const missing = await missingSplits(trade, events, fetch);
      if (!missing) { outcome.unresolved++; continue; }

      client = await db.pool.connect();
      await client.query('BEGIN');
      // An edit made meanwhile is picked up by the next run.
      const { rowCount } = await client.query(`SELECT 1 FROM trades WHERE id = $1 AND xmin::text = $2
        AND exit_price IS NULL AND exit_time IS NULL FOR UPDATE`, [id, trade.version]);
      if (!rowCount) { await client.query('ROLLBACK'); continue; }
      await adjustTrade(client, trade, events, missing);
      await client.query('COMMIT');
      users.add(trade.user_id);
      outcome.adjusted++;
    } catch (error) {
      if (client) await client.query('ROLLBACK');
      outcome.unresolved++;
      console.error(`[SPLITS] Could not adjust trade ${id}: ${error.message}`);
    } finally {
      client?.release();
    }
  }
  const AnalyticsCache = require('./analyticsCache');
  for (const id of users) await AnalyticsCache.invalidate(id);
  if (rows.length) console.log(`[SPLITS] Open positions: ${outcome.adjusted} resolved, ${outcome.unresolved} left for review`);
  return outcome;
}

/** Manually entered investment lots. Linked accounts report current shares. */
async function applyToLots({ fetch = true } = {}) {
  const { rows } = await db.query(`
    WITH events AS (${EVENTS_SQL})
    SELECT l.id, l.user_id, l.holding_id, h.symbol, l.shares, l.cost_per_share, l.purchase_date::text AS purchase_date, l.created_at,
      jsonb_agg(jsonb_build_object('date', e.split_date::text, 'ratio', e.ratio) ORDER BY e.split_date) AS events
    FROM investment_lots l JOIN investment_holdings h ON h.id = l.holding_id
    JOIN events e ON e.symbol = UPPER(TRIM(h.symbol)) AND l.purchase_date < e.split_date
    WHERE l.source IS DISTINCT FROM 'plaid' AND l.shares > 0
      AND NOT l.applied_splits @> jsonb_build_array(jsonb_build_object('date', e.split_date::text))
    GROUP BY l.id, h.symbol`);
  const HoldingsService = require('./holdingsService');
  let adjusted = 0;
  for (const lot of rows) {
    const events = lot.events.map(event => ({ ...event, ratio: Number(event.ratio) }));
    const missing = await rawEvents({ symbol: lot.symbol.trim().toUpperCase(), price: Number(lot.cost_per_share), date: lot.purchase_date,
      saved: fillDate(lot.created_at), events, fetch });
    if (!missing) continue;
    const ratio = product(missing);
    const { rowCount } = await db.query(`UPDATE investment_lots SET shares = shares * $2::numeric, cost_per_share = cost_per_share / $2::numeric,
      applied_splits = applied_splits || $3::jsonb WHERE id = $1 AND shares = $4`,
    [lot.id, ratio, JSON.stringify(events.map(event => ({ ...event, fill_basis: missing.includes(event) ? 'restated' : 'broker' }))), lot.shares]);
    if (!rowCount) continue;
    if (ratio !== 1) await HoldingsService.recalculateHolding(lot.user_id, lot.holding_id, { refreshPrice: false });
    adjusted++;
  }
  return adjusted;
}

async function applyAll(options = {}) {
  // Cached rows older than a split are never used as evidence, so a failure
  // here must not hold up the positions.
  await repairCachedPrices().catch(error =>
    console.error(`[SPLITS] Could not restate cached prices: ${error.message}`));
  const outcome = await applyToTrades(options);
  outcome.lots = await applyToLots(options);
  return outcome;
}

module.exports = { applyAll, applyToTrades, applyToLots, repairCachedPrices };
