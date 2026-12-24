// Repairs positions that were stored twice or in pieces:
//   - overlapping broker syncs or uploads saved the same fills as separate trades
//   - an option closed as expired before its real closing fill was imported,
//     so the late fill became a second position on the other side
//   - an open lot stayed behind after a later sync saved its close
//   - a split listed in the file as "close" and "open" was read as two buys
//   - decimal commas were dropped from futures prices
//   - an expired option was valued without its earlier partial closes
//   - a profit does not follow from the trade's own fills (utils/profitRepair)
// Every row it changes or removes is copied to trade_repair_log first.
const db = require('../config/database');
const AnalyticsCache = require('./analyticsCache');
const { realTradeSql } = require('../utils/sampleDataSql');
const { computeTradePnl, hasGroupedShape, deriveAction, isBuyAction, isSellAction } = require('./pnlEngine');
const { parseExecutions, toEpochSeconds } = require('../utils/tradeFills');
const { fillExitEvents, fillPnlGap } = require('../utils/executionPnlByDate');
const { rawFill, rescaleFill, fillDate } = require('../utils/splitFills');
const { addQuantity, normalizePositionQuantity } = require('../utils/tradeQuantity');
const { getUserTimezone } = require('../utils/timezone');
const { planFromCash, planContract, planUnknownCost, planJoined, isUnbalanced } = require('../utils/profitRepair');

const AUTO_NOTE = 'Auto-closed: Option expired worthless';
const isExpiry = fill => /^option expired worthless/i.test(String(fill?.note || ''));
const realFills = trade => parseExecutions(trade.executions).filter(fill => fill && !isExpiry(fill));
const time = fill => toEpochSeconds(fill.datetime ?? fill.time);
const size = fill => Math.abs(normalizePositionQuantity(fill.quantity));
const priceOf = fill => fill.price ?? fill.exitPrice ?? fill.exit_price ?? fill.entryPrice ?? fill.entry_price;
const day = value => (value instanceof Date ? value.toISOString() : String(value || '')).slice(0, 10);
const near = (a, b, tolerance = 0.02) => Math.abs(Number(a) - Number(b)) < tolerance;

// Tables whose rows a person wrote. They follow the trade that is kept.
const MOVABLE = ['trade_attachments', 'trade_comments', 'trade_charts'];
// Rows computed from the trade, which can go with it.
const DERIVED = ['strategy_classification_history', 'trade_hold_patterns', 'trade_split_adjustments',
  'personality_trade_analysis', 'revenge_trade_tick_analysis'];

// A trade with rows in any other table that would be deleted with it, such as
// a playbook review, is never removed.
let pinned;
async function pinnedSql() {
  if (pinned) return pinned;
  const { rows } = await db.query(`SELECT c.conrelid::regclass::text AS name, a.attname AS field
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'trades'::regclass AND c.confdeltype = 'c'
      AND c.conrelid <> ALL($1::text[]::regclass[])`, [[...MOVABLE, ...DERIVED]]);
  pinned = rows.map(row => `EXISTS (SELECT 1 FROM ${row.name} x WHERE x.${row.field} = t.id)`).join(' OR ') || 'FALSE';
  return pinned;
}

// Buys count up and sells count down, whatever side the row was filed under.
function net(fills, side) {
  let total = 0;
  for (const fill of fills) {
    const action = deriveAction(fill, side);
    const quantity = size(fill);
    if (!quantity || time(fill) === null || !(isBuyAction(action) || isSellAction(action))) return null;
    total = addQuantity(total, isBuyAction(action) ? quantity : -quantity);
  }
  return total;
}

// Set where the host records manual edits to prices and sizes.
const edited = trade => Boolean(trade.economics_edited_at);
const ownNotes = notes => String(notes || '').split(' | ').filter(part => part.trim() && part.trim() !== AUTO_NOTE);

async function log(client, trades, kept, reason) {
  await client.query(`INSERT INTO trade_repair_log (user_id, trade_id, kept_trade_id, reason, original)
    SELECT user_id, id, $2, $3, to_jsonb(t) FROM trades t WHERE id = ANY($1::uuid[])`, [trades.map(trade => trade.id), kept, reason]);
}

// Remove rows that are part of `kept`, moving what the user added to them.
async function absorb(client, kept, removed, reason) {
  const ids = removed.map(trade => trade.id);
  await log(client, removed, kept.id, reason);
  for (const table of MOVABLE) {
    await client.query(`UPDATE ${table} SET trade_id = $1 WHERE trade_id = ANY($2::uuid[])`, [kept.id, ids]);
  }
  for (const id of ids) {
    await client.query(`UPDATE diary_entries SET linked_trades = CASE WHEN $1 = ANY(linked_trades)
      THEN array_remove(linked_trades, $2) ELSE array_replace(linked_trades, $2, $1) END
      WHERE user_id = $3 AND $2 = ANY(linked_trades)`, [kept.id, id, kept.user_id]);
  }
  const notes = [...new Set([kept, ...removed].flatMap(trade => ownNotes(trade.notes)))].join(' | ') || null;
  const tags = [...new Set([kept, ...removed].flatMap(trade => trade.tags || []))];
  await client.query('UPDATE trades SET notes = $2, tags = $3 WHERE id = $1', [kept.id, notes, tags.length ? tags : kept.tags]);
  const { rowCount } = await client.query(`DELETE FROM trades t USING unnest($1::uuid[], $2::text[]) AS x(id, version)
    WHERE t.id = x.id AND t.xmin::text = x.version`, [ids, removed.map(trade => trade.version)]);
  if (rowCount !== ids.length) throw new Error('Trades changed during the repair');
}

const FIELDS = ['side', 'quantity', 'entry_price', 'exit_price', 'entry_time', 'exit_time', 'commission', 'fees',
  'pnl', 'pnl_percent', 'r_value', 'executions', 'auto_closed', 'auto_close_reason', 'split_adjusted',
  'instrument_type', 'point_value', 'tick_size', 'underlying_asset', 'contract_month', 'contract_year'];

async function save(client, trade, values) {
  const next = Object.fromEntries(FIELDS.map(field => [field, field in values ? values[field] : trade[field]]));
  const { rows: [row] } = await client.query(`
    UPDATE trades t SET (${FIELDS.join(', ')}) = (SELECT ${FIELDS.map(field => `x.${field}`).join(', ')}
        FROM jsonb_populate_record(NULL::trades, $2::jsonb) x),
      mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL, management_r = NULL,
      quality_grade = NULL, quality_score = NULL, quality_metrics = NULL, updated_at = NOW()
    WHERE id = $1 AND xmin::text = $3 RETURNING id`, [trade.id, JSON.stringify(next), trade.version]);
  if (!row) throw new Error('Trade changed during the repair');
}

function rValue(trade, aggregate) {
  if (trade.stop_loss == null || aggregate.exit_price == null) return null;
  return require('../models/Trade').calculateRValue(aggregate.entry_price, Number(trade.stop_loss), aggregate.exit_price, trade.side, {
    quantity: aggregate.quantity, commission: aggregate.commission, fees: aggregate.fees, instrumentType: trade.instrument_type,
    contractSize: trade.contract_size, pointValue: trade.point_value, symbol: trade.symbol, underlyingAsset: trade.underlying_asset });
}

// The identity a broker gives a fill. Price times size survives a split, and
// spreadsheets turn long order numbers into 6.07E+11, which identifies nothing.
function fillKey(fill, side) {
  const id = fill.execution_id ?? fill.executionId ?? fill.trade_id ?? fill.orderId ?? fill.order_id;
  if (id == null || id === '' || /^\d(\.\d+)?e\+?\d+$/i.test(String(id))) return null;
  const { price, quantity } = rawFill(fill);
  const action = deriveAction(fill, side);
  return [id, time(fill), isBuyAction(action) ? 'buy' : 'sell', (Number(price) * Math.abs(Number(quantity))).toFixed(2)].join('|');
}

// Files often carry no fill ids. A time to the second identifies a fill between
// two uploads, but a bare date does not.
function timedKey(fill, side) {
  const stamp = String(fill.datetime ?? fill.entryTime ?? fill.exitTime ?? '');
  if (!/\d{2}:\d{2}:\d{2}/.test(stamp) || /T00:00:00/.test(stamp)) return null;
  const { price, quantity } = rawFill(fill);
  return [stamp, deriveAction(fill, side), price ?? fill.entryPrice ?? fill.exitPrice, quantity].join('|');
}

async function removeCopies(rows, identify) {
  const groups = new Map();
  for (const trade of rows) {
    const keys = realFills(trade).map(fill => identify(fill, trade.side));
    if (!keys.length || keys.includes(null)) continue;
    const key = JSON.stringify([trade.source, trade.account_identifier, trade.symbol, trade.side, keys.sort()]);
    groups.set(key, [...(groups.get(key) || []), trade]);
  }
  const worth = trade => (trade.pinned ? 8 : 0) + (edited(trade) ? 4 : 0) + (trade.files ? 2 : 0) +
    (ownNotes(trade.notes).length || trade.tags?.length || trade.stop_loss != null ? 1 : 0);
  let removed = 0;
  for (const trades of groups.values()) {
    if (trades.length < 2) continue;
    const [kept, ...rest] = [...trades].sort((a, b) => worth(b) - worth(a));
    const extra = rest.filter(trade => !trade.pinned && !edited(trade));
    if (!extra.length) continue;
    await db.withTransaction(client => absorb(client, kept, extra, 'duplicate'));
    removed += extra.length;
  }
  return removed;
}

/** The same fills saved as more than one trade by one broker connection. */
async function removeDuplicates(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, t.broker_connection_id AS source, (${await pinnedSql()}) AS pinned,
      (SELECT COUNT(*) FROM trade_attachments x WHERE x.trade_id = t.id)::int AS files
    FROM trades t JOIN broker_connections c ON c.id = t.broker_connection_id AND c.broker_type IN ('schwab', 'ibkr')
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND jsonb_typeof(t.executions) = 'array'
    ORDER BY t.created_at, t.id`, [user_id]);
  return removeCopies(rows, fillKey);
}

/**
 * Trades stored by two uploads of one file that ran at the same time. Each had read the
 * account before the other wrote to it, so the duplicate check missed them.
 */
async function removeRepeatedImports(user_id) {
  const { rows: pairs } = await db.query(`
    SELECT a.id AS first, b.id AS second FROM import_logs a JOIN import_logs b ON b.user_id = a.user_id AND b.id <> a.id AND b.file_name = a.file_name
      AND (a.created_at, a.id) < (b.created_at, b.id) AND b.created_at < a.completed_at
    WHERE a.user_id = $1 AND a.trades_imported > 0 AND b.trades_imported > 0`, [user_id]);
  let removed = 0;
  for (const { first, second } of pairs) {
    const { rows } = await db.query(`
      SELECT t.*, t.xmin::text AS version, t.broker AS source, (${await pinnedSql()}) AS pinned,
        (SELECT COUNT(*) FROM trade_attachments x WHERE x.trade_id = t.id)::int AS files
      FROM trades t WHERE t.user_id = $1 AND t.import_id = ANY($2::uuid[]) AND ${realTradeSql('t')}
        AND jsonb_typeof(t.executions) = 'array' ORDER BY t.created_at, t.id`, [user_id, [first, second]]);
    // Repeats inside one file are separate fills. Compare across the two only.
    const seen = new Map();
    const paired = rows.map(trade => {
      const fills = realFills(trade).map(fill => timedKey(fill, trade.side));
      const key = JSON.stringify([trade.import_id, trade.account_identifier, trade.symbol, trade.side, fills.sort()]);
      seen.set(key, (seen.get(key) || 0) + 1);
      return { ...trade, source: `${trade.source}|${seen.get(key)}` };
    });
    removed += await removeCopies(paired, timedKey);
  }
  return removed;
}

/**
 * Options closed as expired by an earlier version, which valued the whole
 * position at zero and ignored contracts already closed. The current rule adds
 * the expiry as a fill and matches it with the rest.
 */
async function revalueExpired(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, u.timezone, t.expiration_date::text AS expiration_date,
      (t.expiration_date + TIME '16:00') AT TIME ZONE 'America/New_York' AS expiry_time
    FROM trades t JOIN users u ON u.id = t.user_id
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND t.instrument_type = 'option' AND t.auto_closed
      -- Contracts closed before expiry raise the average exit above zero.
      AND (t.exit_price = 0 OR t.executions::text ILIKE '%"note": "Option expired worthless%')
      AND COALESCE(t.exchange_rate, 1) = 1 AND jsonb_typeof(t.executions) = 'array'`, [user_id]);
  const { calculate_expiration } = require('./expiredOptionService');
  let repaired = 0;
  for (const trade of rows) {
    const fills = parseExecutions(trade.executions).filter(Boolean);
    const past = realFills(trade);
    if (edited(trade) || !past.length || hasGroupedShape(past) || past.some(fill => priceOf(fill) == null)) continue;
    let next;
    try {
      next = calculate_expiration({ ...trade, executions: past });
    } catch {
      continue;
    }
    // An early run dated the exit on the day it ran, not the day of expiration.
    const misdated = trade.exit_time - Date.parse(next.exit_time) > 86400000 ||
      Math.abs(fillPnlGap(trade, fillExitEvents({ ...trade, executions: fills }, trade.timezone))) > 1;
    if (near(next.pnl, trade.pnl, 1) && !misdated) continue;
    const { id, version, ...values } = next;
    await db.withTransaction(async client => {
      await log(client, [trade], trade.id, 'expired_value');
      await save(client, trade, { ...values, r_value: rValue(trade, { ...values, entry_price: Number(trade.entry_price), quantity: Number(trade.quantity) }) });
    });
    repaired++;
  }
  return repaired;
}

/**
 * Open or expired lots whose close was later saved as its own trade. A close
 * made after the lot was stored must have come out of that lot.
 */
async function removeSuperseded(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, (${await pinnedSql()}) AS pinned
    FROM trades t JOIN broker_connections c ON c.id = t.broker_connection_id AND c.broker_type = 'schwab'
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND jsonb_typeof(t.executions) = 'array'`, [user_id]);
  const lots = trade => new Map(realFills(trade).filter(fill => fill.type === 'entry' && fill.orderId)
    .map(fill => [String(fill.orderId), size(rawFill(fill))]));
  const byOrder = new Map();
  for (const trade of rows) {
    if (trade.auto_closed || trade.exit_time == null) continue;
    for (const [order, quantity] of lots(trade)) {
      const key = `${trade.broker_connection_id}|${trade.account_identifier}|${trade.side}|${order}`;
      byOrder.set(key, [...(byOrder.get(key) || []), { trade, quantity }]);
    }
  }
  let removed = 0;
  for (const trade of rows) {
    if (!(trade.auto_closed || trade.exit_time == null) || trade.pinned || edited(trade)) continue;
    const fills = realFills(trade);
    const held = lots(trade);
    if (!held.size || held.size !== fills.length) continue;
    const closes = new Set();
    const covered = [...held].every(([order, quantity]) => {
      const later = (byOrder.get(`${trade.broker_connection_id}|${trade.account_identifier}|${trade.side}|${order}`) || [])
        .filter(item => item.trade.exit_time > trade.created_at);
      later.forEach(item => closes.add(item.trade));
      return later.reduce((sum, item) => sum + item.quantity, 0) >= quantity - 1e-6;
    });
    if (!covered) continue;
    const [kept] = [...closes].sort((a, b) => a.exit_time - b.exit_time);
    // The kept close may already carry changes from this run, so only the
    // removed row is checked for edits.
    await db.withTransaction(client => absorb(client, kept, [trade], 'superseded_lot'));
    const { rows: [fresh] } = await db.query('SELECT notes, tags FROM trades WHERE id = $1', [kept.id]);
    Object.assign(kept, fresh);
    removed++;
  }
  return removed;
}

const contract = trade => [trade.broker, trade.account_identifier, trade.underlying_symbol || trade.symbol, Number(trade.strike_price),
  String(trade.option_type).toLowerCase(), day(trade.expiration_date), Number(trade.contract_size) || 100].join('|');

/** One position from an expired leg and the fills that had really closed it. */
function joinLegs(legs, timezone) {
  const [first] = legs;
  const parts = legs.flatMap(leg => leg.fills.map(fill => ({ fill, leg })))
    .sort((a, b) => time(a.fill) - time(b.fill));
  const opened = deriveAction(parts[0].fill, parts[0].leg.side);
  const side = isBuyAction(opened) ? 'long' : 'short';
  // State each action outright: a leg filed under the wrong side implies it.
  const executions = parts.map(({ fill, leg }) => {
    const { type, ...rest } = fill;
    return { ...rest, action: isBuyAction(deriveAction(fill, leg.side)) ? 'buy' : 'sell' };
  });
  const rest = net(executions, side);
  const last = parts.at(-1);
  let exit_time = new Date(last.leg.entry_time.getTime() + (time(last.fill) - Math.min(...last.leg.fills.map(time))) * 1000);
  if (rest !== 0) {
    if ((rest > 0) !== (side === 'long')) return null;
    exit_time = require('./expiredOptionService').expires_at(first, executions);
    executions.push({ action: rest > 0 ? 'sell' : 'buy', price: 0, quantity: Math.abs(rest), fees: 0,
      datetime: exit_time, note: 'Option expired worthless' });
  }
  const sum = field => legs.reduce((total, leg) => total + Number(leg[field] || 0), 0);
  const { aggregate, annotatedExecutions } = computeTradePnl({
    side, executions, instrumentType: 'option', contractSize: first.contract_size,
    fallbackCommission: sum('commission'), fallbackFees: sum('fees'), timezone, tradeId: first.id
  });
  // Cash in minus cash out, independent of how the engine paired the fills.
  const cash = executions.reduce((total, fill) => total + (fill.action === 'sell' ? 1 : -1) * Number(fill.price) * size(fill), 0)
    * (Number(first.contract_size) || 100) - aggregate.commission - aggregate.fees;
  if (!aggregate.is_fully_closed || !near(aggregate.pnl, cash)) return null;
  // Expiry was booked at zero on both sides, so the total must not move by more
  // than costs that one of the legs had left out.
  if (legs.every(leg => leg.pnl != null) && !near(aggregate.pnl, sum('pnl'), 1 + Math.abs(aggregate.commission) + Math.abs(aggregate.fees))) return null;
  return { ...aggregate, side, exit_time, executions: annotatedExecutions, entry_time: parts[0].leg.entry_time,
    auto_closed: rest !== 0, auto_close_reason: rest !== 0 ? 'option expired worthless' : null };
}

/**
 * An option is closed as expired when no closing fill has arrived. If that fill
 * is imported later it finds nothing open and is stored as a new position in
 * the opposite direction. An account cannot hold both, so join them.
 */
async function mergeLateCloses(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, (${await pinnedSql()}) AS pinned,
      (t.expiration_date + TIME '16:00') AT TIME ZONE 'America/New_York' AS expiry_time FROM trades t
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND t.instrument_type = 'option' AND t.broker IS NOT NULL
      AND (t.exit_time IS NULL OR (t.auto_closed AND t.exit_price = 0))
      AND jsonb_typeof(t.executions) = 'array' AND COALESCE(t.exchange_rate, 1) = 1
      AND EXISTS (SELECT 1 FROM trades a WHERE a.user_id = t.user_id AND a.instrument_type = 'option' AND a.auto_closed
        AND a.id <> t.id AND a.strike_price = t.strike_price AND a.expiration_date = t.expiration_date
        AND a.option_type = t.option_type AND COALESCE(a.underlying_symbol, a.symbol) = COALESCE(t.underlying_symbol, t.symbol))`, [user_id]);
  if (rows.length < 2) return 0;
  const groups = new Map();
  for (const trade of rows) {
    if (edited(trade)) continue;
    const fills = realFills(trade);
    if (!fills.length || hasGroupedShape(fills)) continue;
    const quantity = net(fills, trade.side);
    if (!quantity) continue;
    const start = Math.min(...fills.map(time));
    if (new Date(start * 1000).toISOString().slice(0, 10) > day(trade.expiration_date)) continue;
    const key = contract(trade);
    groups.set(key, [...(groups.get(key) || []), { ...trade, fills, net: quantity, start }]);
  }

  const timezone = await getUserTimezone(user_id);
  let merged = 0;
  for (const legs of groups.values()) {
    const held = [];
    for (const leg of legs.sort((a, b) => a.start - b.start)) {
      const against = held.filter(item => Math.sign(item.net) !== Math.sign(leg.net) && item.legs.some(part => part.auto_closed));
      const need = Math.abs(leg.net);
      let match = against.filter(item => Math.abs(item.net) === need).slice(0, 1);
      if (!match.length) match = against.filter(item => Math.abs(item.net) > need).slice(0, 1);
      if (!match.length && against.reduce((sum, item) => addQuantity(sum, Math.abs(item.net)), 0) === need) match = against;
      if (!match.length) { held.push({ net: leg.net, legs: [leg] }); continue; }
      const [target, ...others] = match;
      target.legs.push(...others.flatMap(item => item.legs), leg);
      target.net = others.reduce((sum, item) => addQuantity(sum, item.net), addQuantity(target.net, leg.net));
      others.forEach(item => held.splice(held.indexOf(item), 1));
      target.joined = true;
      if (target.net === 0) { held.splice(held.indexOf(target), 1); merged += await join(target.legs, timezone); }
    }
    for (const item of held) if (item.joined) merged += await join(item.legs, timezone);
  }
  return merged;
}

async function join(legs, timezone) {
  const values = joinLegs(legs, timezone);
  if (!values) {
    console.warn(`[REPAIR] Option legs ${legs.map(leg => leg.id).join(', ')} do not add up; left unchanged`);
    return 0;
  }
  const kept = legs.find(leg => leg.pinned) || legs[0];
  const removed = legs.filter(leg => leg !== kept);
  if (removed.some(leg => leg.pinned)) return 0;
  await db.withTransaction(async client => {
    await log(client, [kept], kept.id, 'late_close');
    await save(client, kept, { ...values, r_value: rValue({ ...kept, side: values.side }, values) });
    await absorb(client, kept, removed, 'late_close');
  });
  return removed.length;
}

/** "Split close" and "split open" file rows that were stored as two buys. */
async function removeSplitRows(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, s.split_date::text AS split_date, s.to_factor / s.from_factor AS ratio
    FROM trades t JOIN stock_splits s ON s.symbol = UPPER(TRIM(t.symbol)) AND s.from_factor > 0 AND s.to_factor > 0
    WHERE t.user_id = $1 AND COALESCE(t.instrument_type, 'stock') = 'stock' AND t.import_id IS NOT NULL
      AND t.exit_time IS NULL AND jsonb_typeof(t.executions) = 'array' AND ${realTradeSql('t')}`, [user_id]);
  const timezone = await getUserTimezone(user_id);
  let repaired = 0;
  for (const trade of rows) {
    const ratio = Number(trade.ratio);
    const fills = realFills(trade);
    const value = fill => Number(fill.price) * size(fill);
    const pair = fills.flatMap(a => fills.filter(b => a !== b && time(a) !== null && time(a) === time(b) && a.action === b.action &&
      !a.split && !b.split && Math.abs(size(a) * ratio / size(b) - 1) < 1e-3 && Math.abs(value(a) / value(b) - 1) < 1e-3)
      .map(b => [a, b]))[0];
    if (!pair || Math.abs(Date.parse(fillDate(pair[0].datetime)) - Date.parse(trade.split_date)) > 4 * 86400000) continue;
    const event = { date: trade.split_date, ratio };
    const executions = fills.filter(fill => !pair.includes(fill)).map(fill => rescaleFill(fill, event));
    const { aggregate, annotatedExecutions } = computeTradePnl({ side: trade.side, instrumentType: 'stock', executions,
      fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone, tradeId: trade.id });
    if (!(aggregate.quantity > 0)) continue;
    const closed = aggregate.is_fully_closed;
    const exits = annotatedExecutions.filter(fill => isSellAction(deriveAction(fill, trade.side)) === (trade.side === 'long'));
    const exit_time = closed ? new Date(Math.max(...exits.map(time)) * 1000) : null;
    await db.withTransaction(async client => {
      await log(client, [trade], trade.id, 'split_rows');
      await save(client, trade, { ...aggregate, side: trade.side, entry_time: trade.entry_time, exit_time,
        exit_price: closed ? aggregate.exit_price : null, executions: annotatedExecutions, split_adjusted: true,
        r_value: closed ? rValue(trade, aggregate) : null });
      await client.query(`UPDATE trade_split_adjustments a SET fill_basis = 'restated' FROM stock_splits s
        WHERE a.trade_id = $1 AND s.id = a.split_id AND s.split_date = $2::date`, [trade.id, trade.split_date]);
    });
    repaired++;
  }
  return repaired;
}

/** Futures prices whose decimal comma was dropped: 29811,25 saved as 2981125. */
async function restoreDecimals(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version FROM trades t
    WHERE t.user_id = $1 AND t.instrument_type = 'future' AND ${realTradeSql('t')}
      AND t.exit_time IS NOT NULL AND jsonb_typeof(t.executions) = 'array' AND t.import_id IN (
        SELECT import_id FROM trades WHERE user_id = $1 AND instrument_type = 'future' AND entry_price > 0 AND exit_price > 0
          AND ABS(LN(exit_price / entry_price)) > LN(5))`, [user_id]);
  if (!rows.length) return 0;
  const yahoo = require('../utils/yahooFinance');
  const timezone = await getUserTimezone(user_id);
  const ranges = new Map();
  const range = async (root, date) => {
    const key = `${root}|${date}`;
    if (!ranges.has(key)) {
      const from = Date.parse(date) / 1000;
      const bars = await yahoo.fetchCandles(`${root}=F`, null, null, 'D', { window: { period1: from - 5 * 86400, period2: from + 2 * 86400 } })
        .catch(() => []);
      const bar = bars.filter(item => new Date(item.time * 1000).toISOString().slice(0, 10) <= date).at(-1);
      ranges.set(key, bar && [bar.low * 0.97, bar.high * 1.03]);
    }
    return ranges.get(key);
  };
  let repaired = 0;
  for (const trade of rows) {
    if (edited(trade)) continue;
    const executions = [];
    for (const fill of realFills(trade)) {
      const limits = trade.underlying_asset && fill.datetime ? await range(trade.underlying_asset, day(fill.datetime)) : null;
      const fits = limits ? [1, 10, 100].map(scale => Number(fill.price) / scale).filter(price => price >= limits[0] && price <= limits[1]) : [];
      if (fits.length !== 1) { executions.length = 0; break; }
      executions.push({ ...fill, price: fits[0] });
    }
    if (!executions.length || executions.every((fill, i) => fill.price === Number(realFills(trade)[i].price))) continue;
    const { aggregate, annotatedExecutions } = computeTradePnl({ side: trade.side, instrumentType: 'future', executions,
      pointValue: trade.point_value, fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone, tradeId: trade.id });
    if (!aggregate.is_fully_closed) continue;
    await db.withTransaction(async client => {
      await log(client, [trade], trade.id, 'decimal_comma');
      await save(client, trade, { ...aggregate, side: trade.side, entry_time: trade.entry_time, exit_time: trade.exit_time,
        executions: annotatedExecutions, r_value: rValue(trade, aggregate) });
    });
    repaired++;
  }
  return repaired;
}

// These errors came from imports made before the release that fixed them. What
// is imported after it is read correctly and is left to the owner.
const before = migration => `t.created_at < COALESCE((SELECT applied_at FROM migrations WHERE filename = '${migration}'), NOW())`;
const beforeProfitFix = before('964_profit_repairs.sql');

/** Option contracts saved as shares of a stock with that name. */
const restoreOptions = async user_id => (await require('./optionReclassification').reclassify(user_id)).updated;

/** Closed trades, and contracts saved as shares, whose own fills show another result. */
const correctProfits = user_id => saveProven(user_id, `${beforeProfitFix} AND COALESCE(t.instrument_type, 'stock') = 'stock'
  AND (t.symbol ~ '\\d' OR (t.exit_price IS NOT NULL AND t.entry_price IS NOT NULL AND t.pnl IS NOT NULL))`,
(trade, timezone) => [['contract_value', planContract(trade, timezone)], ['fill_value', planFromCash(trade, timezone)]]);

/** Imported futures, index CFDs and shares saved at the old default of $50 a point. */
const correctPointValues = user_id => saveProven(user_id, `${before('969_index_cfds_and_point_values.sql')}
  AND t.instrument_type = 'future' AND t.point_value = 50 AND t.import_id IS NOT NULL`,
(trade, timezone) => [['point_value', planContract(trade, timezone)]]);

async function saveProven(user_id, where, plans) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version FROM trades t
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND jsonb_typeof(t.executions) = 'array' AND ${where}`, [user_id]);
  const timezone = await getUserTimezone(user_id);
  let repaired = 0;
  for (const trade of rows) {
    if (edited(trade)) continue;
    const [reason, values] = plans(trade, timezone).find(([, plan]) => plan) || [];
    if (!values) continue;
    const next = { ...trade, ...values };
    await db.withTransaction(async client => {
      await log(client, [trade], trade.id, reason);
      await save(client, trade, { ...values, r_value: next.exit_price == null ? null : rValue(next, next) });
    });
    repaired++;
  }
  return repaired;
}

/**
 * Early Schwab syncs saved a sale whose purchase was in another trade on its
 * own and counted all of it as profit. Join them when the fills left over in
 * that symbol cancel out exactly. Otherwise the profit is unknown, which is how
 * such a sale is stored today.
 */
async function settleSales(user_id) {
  const { rows } = await db.query(`
    SELECT t.*, t.xmin::text AS version, (${await pinnedSql()}) AS pinned FROM trades t
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND ${beforeProfitFix} AND t.broker = 'schwab'
      AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL AND jsonb_typeof(t.executions) = 'array'
    ORDER BY (t.entry_price IS NULL), t.entry_time, t.id`, [user_id]);
  const groups = new Map();
  for (const trade of rows) {
    const cleared = planUnknownCost(trade);
    if (edited(trade) || (!cleared && !isUnbalanced(trade))) continue;
    const key = JSON.stringify([trade.broker_connection_id, trade.account_identifier, trade.instrument_type, trade.symbol, trade.expiration_date, trade.strike_price, trade.option_type]);
    groups.set(key, [...(groups.get(key) || []), { trade, cleared }]);
  }
  const timezone = await getUserTimezone(user_id);
  let repaired = 0;
  for (const items of groups.values()) {
    const sales = items.filter(item => item.cleared);
    if (!sales.length) continue;
    const [kept, ...others] = items.map(item => item.trade);
    const joined = sales.length < items.length && !others.some(trade => trade.pinned) ? planJoined([kept, ...others], timezone) : null;
    if (joined) {
      await db.withTransaction(async client => {
        await log(client, [kept], kept.id, 'matched_sale');
        await save(client, kept, { ...joined, r_value: rValue(kept, joined) });
        await absorb(client, kept, others, 'matched_sale');
      });
      repaired += items.length;
      continue;
    }
    for (const { trade, cleared } of sales) {
      await db.withTransaction(async client => {
        await log(client, [trade], trade.id, 'unknown_cost');
        await save(client, trade, cleared);
      });
      repaired++;
    }
  }
  return repaired;
}

/** Rows left by rounding dust: no size, no cost and no profit. */
async function removeEmpty(user_id) {
  return db.withTransaction(async client => {
    const { rows } = await client.query(`SELECT id FROM trades t WHERE user_id = $1 AND quantity < 0.000001
      AND import_id IS NOT NULL AND COALESCE(pnl, 0) = 0 AND jsonb_typeof(executions) = 'array' AND jsonb_array_length(executions) > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(executions) e WHERE COALESCE((e->>'quantity')::numeric, 1) >= 0.000001)
      AND ${realTradeSql('t')} AND COALESCE(cardinality(tags), 0) = 0 FOR UPDATE`, [user_id]);
    if (!rows.length) return 0;
    await log(client, rows, null, 'empty_trade');
    await client.query('DELETE FROM trades WHERE id = ANY($1::uuid[])', [rows.map(row => row.id)]);
    return rows.length;
  });
}

async function refresh(user_id) {
  await db.query(`INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
    SELECT kind, jsonb_build_object('userId', $1::uuid), 4, $1::uuid, 'pending', NOW()
    FROM unnest(ARRAY['mae_recalc', 'quality_backfill']) AS kind
    WHERE NOT EXISTS (SELECT 1 FROM job_queue q WHERE q.type = kind AND q.user_id = $1::uuid AND q.status = 'pending')`, [user_id]);
  await require('./optionStrategyGroupingService').rebuildUserGroupsSafe(user_id, 'position repair');
  await AnalyticsCache.invalidate(user_id);
}

/** Join late option closes after an import or sync. Never throws. */
async function afterImport(user_id) {
  try {
    const merged = await mergeLateCloses(user_id);
    if (merged) await refresh(user_id);
    return merged;
  } catch (error) {
    console.error(`[REPAIR] Could not join late option closes: ${error.message}`);
    return 0;
  }
}

async function repair(user_id) {
  const result = {};
  const steps = { removeDuplicates, removeRepeatedImports, removeSuperseded, revalueExpired, mergeLateCloses, removeSplitRows, restoreDecimals, restoreOptions, correctProfits, correctPointValues, settleSales, removeEmpty };
  const failures = [];
  // Joining a late close can show that the whole position is stored twice, so
  // go round again until nothing changes.
  for (let round = 0, changed = true; changed && !failures.length && round < 3; round++) {
    changed = false;
    for (const [name, step] of Object.entries(steps)) {
      try {
        const count = await step(user_id);
        result[name] = (result[name] || 0) + count;
        if (count) changed = true;
      } catch (error) {
        failures.push(`${name}: ${error.message}`);
      }
    }
  }
  if (Object.values(result).some(Boolean)) await refresh(user_id);
  if (failures.length) throw new Error(failures.join('; '));
  return result;
}

module.exports = { beforeProfitFix, edited, repair, afterImport, mergeLateCloses, removeDuplicates, removeRepeatedImports, removeSuperseded,
  revalueExpired, removeSplitRows, restoreDecimals, restoreOptions, correctProfits, correctPointValues, settleSales, removeEmpty };
