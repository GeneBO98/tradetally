/**
 * Position-cycle sync machinery shared by the broker services that import
 * from raw fills: the crypto exchanges (cryptoExchangeBase.js) and the generic
 * OAuth/API-key brokers (oauthBrokerBase.js: Trading 212, Alpaca,
 * TradeStation, Webull).
 *
 * Trade shape: one trade per position cycle (flat -> flat) per market, the
 * same model the CSV importers use. Every broker fill appears exactly once as
 * an execution with its own costs and a unique execution_id, and P&L is
 * computed by services/pnlEngine.js from those executions (Trade.create /
 * Trade.update), not here. Each cycle carries a stable broker_trade_id taken
 * from its first fill plus a fingerprint of its fills, so a later sync skips
 * an unchanged cycle, grows a stored open cycle in place, and never stores a
 * fill that another synced trade already owns.
 *
 * Why not per-lot pairing (OAuthBrokerBase.pairFillsToTrades): it stores the
 * whole entry fill on every lot the fill is split across (doubling quantity
 * and fees once the engine recomputes from executions), its order-id
 * duplicate rule drops the second scale-out of the same entry, and an open
 * lot that closes on a later sync is never updated.
 *
 * This module requires neither base class; broker specifics (symbols,
 * currencies, execution shape, legacy duplicate rules) come in as hooks.
 */
const { normalizePositionQuantity, addQuantity } = require('../../utils/tradeQuantity');
const { realTradeSql } = require('../../utils/sampleDataSql');
const crypto = require('crypto');
const Trade = require('../../models/Trade');
const AnalyticsCache = require('../analyticsCache');
const cache = require('../../utils/cache');
const db = require('../../config/database');
const { dateInTimezone } = require('../pnlEngine');

const CONTRACT_FIELDS = [
  'instrumentType', 'underlyingSymbol', 'strikePrice', 'expirationDate', 'optionType', 'contractSize',
  'underlyingAsset', 'contractMonth', 'contractYear', 'pointValue'
];

const sigfig = value => Number(Number(value).toPrecision(12));

function isNearZero(value) {
  return normalizePositionQuantity(value) === 0;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** 'YYYY-MM-DD' from a date string or a Date (String(date) is not ISO). */
function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/** Part of a fill, with its costs pro-rated and a derived execution id. */
function portion(fill, quantity, tag) {
  const share = fill.quantity > 0 ? quantity / fill.quantity : 0;
  const part = {
    ...fill,
    quantity: normalizePositionQuantity(quantity),
    fees: fill.fees * share,
    executionId: `${fill.executionId}:${tag}`,
    closedPnl: tag === 'close' ? fill.closedPnl : (fill.closedPnl == null ? null : 0)
  };
  // Crypto fills carry no commission field; keep it absent rather than NaN.
  if (fill.commission != null) part.commission = fill.commission * share;
  return part;
}

/**
 * Group normalized fills into position cycles.
 *
 * fill: { marketKey, symbol, currency, action: 'buy'|'sell', quantity > 0,
 *         price > 0, time (ISO), fees, commission?, executionId, orderId,
 *         allowShort (margin/perps), startPosition? (signed size before the
 *         fill, authoritative when the broker reports it), closedPnl?,
 *         sequence? (API order for same-millisecond ties), extra? }
 *
 * Markets that cannot short (allowShort false) never open shorts: a sell with
 * nothing tracked to close (deposited/transferred in, or bought before the
 * synced history) is dropped and counted. Fills that cross zero are split
 * into a closing and an opening portion with costs pro-rated.
 */
function buildPositionCycles(fills) {
  const sorted = [...fills].sort((a, b) =>
    (Date.parse(a.time) - Date.parse(b.time)) || ((a.sequence ?? 0) - (b.sequence ?? 0)));
  const markets = new Map();
  const cycles = [];
  const stats = { unmatchedSellFills: 0, unmatchedSellQuantity: 0, orphanFills: 0, positionMismatches: 0 };

  const closeCycle = (state, time) => {
    state.cycle.closedAt = time;
    cycles.push(state.cycle);
    state.cycle = null;
    state.position = 0;
  };
  const openCycle = (state, fill, signedQuantity) => {
    state.cycle = {
      marketKey: fill.marketKey,
      symbol: fill.symbol,
      currency: fill.currency,
      side: signedQuantity > 0 ? 'long' : 'short',
      allowShort: fill.allowShort,
      fills: [fill],
      openedAt: fill.time,
      closedAt: null
    };
    state.position = signedQuantity;
  };

  for (const original of sorted) {
    const quantity = normalizePositionQuantity(original.quantity);
    if (quantity <= 0) continue;
    let fill = { ...original, quantity };
    let delta = fill.action === 'buy' ? fill.quantity : -fill.quantity;
    let state = markets.get(fill.marketKey);
    if (!state) {
      state = { position: 0, cycle: null, orphan: false };
      markets.set(fill.marketKey, state);
      // A perp whose first visible fill starts from a non-zero position was
      // opened before the available history; its entries are unknown.
      if (fill.startPosition != null && !isNearZero(fill.startPosition)) {
        state.orphan = true;
        state.position = normalizePositionQuantity(fill.startPosition);
      }
    } else if (fill.startPosition != null && !state.orphan
      && state.position !== normalizePositionQuantity(fill.startPosition)) {
      stats.positionMismatches++;
    }

    if (state.orphan) {
      const next = addQuantity(state.position, delta);
      const crossed = next === 0 || Math.sign(next) !== Math.sign(state.position);
      stats.orphanFills++;
      if (!crossed) {
        state.position = next;
        continue;
      }
      state.orphan = false;
      state.position = 0;
      if (next === 0) continue;
      fill = portion(fill, Math.abs(next), 'open');
      delta = Math.sign(next) * fill.quantity;
    }

    if (!state.cycle) {
      if (delta < 0 && !fill.allowShort) {
        stats.unmatchedSellFills++;
        stats.unmatchedSellQuantity = addQuantity(stats.unmatchedSellQuantity, fill.quantity);
        continue;
      }
      openCycle(state, fill, delta);
      continue;
    }

    if (Math.sign(delta) === Math.sign(state.position)) {
      state.cycle.fills.push(fill);
      state.position = addQuantity(state.position, delta);
      continue;
    }

    const open = Math.abs(state.position);
    if (fill.quantity <= open) {
      state.cycle.fills.push(fill);
      const next = addQuantity(state.position, delta);
      if (next === 0) closeCycle(state, fill.time);
      else state.position = next;
      continue;
    }

    state.cycle.fills.push(portion(fill, open, 'close'));
    closeCycle(state, fill.time);
    const rest = addQuantity(fill.quantity, -open);
    if (fill.allowShort) {
      openCycle(state, portion(fill, rest, 'open'), Math.sign(delta) * rest);
    } else {
      stats.unmatchedSellFills++;
      stats.unmatchedSellQuantity = addQuantity(stats.unmatchedSellQuantity, rest);
    }
  }

  for (const state of markets.values()) {
    if (state.cycle) cycles.push(state.cycle);
  }
  cycles.sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  return { cycles, stats };
}

function baseFillId(executionId) {
  return String(executionId).replace(/:(open|close)$/, '');
}

function cycleFingerprint(cycle) {
  const ids = cycle.fills.map(fill => `${fill.executionId}@${fill.quantity}`).sort();
  return crypto.createHash('sha256').update(JSON.stringify([ids, cycle.closedAt ? 'closed' : 'open'])).digest('hex');
}

/** Stamp the sync identity onto a cycle's first execution. */
function stampSyncIdentity(executions, cycle) {
  executions[0].sync_fingerprint = cycleFingerprint(cycle);
  // Every broker fill in the cycle (perp legs omit opening fills), so a later
  // sync can tell a grown cycle from a truncated or re-cut one.
  executions[0].sync_fill_ids = [...new Set(cycle.fills.map(fill => baseFillId(fill.executionId)))];
  // The same with the half of a reversing fill kept (id:close / id:open):
  // the cycle a reversal opens shares that fill with the one it closed.
  executions[0].sync_fill_legs = [...new Set(cycle.fills.map(fill => String(fill.executionId)))];
  return executions;
}

function weightedAverage(fills) {
  const quantity = fills.reduce((sum, fill) => addQuantity(sum, fill.quantity), 0);
  if (!quantity) return null;
  return fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0) / quantity;
}

async function finishImport(userId, result, { logPrefix = 'BROKER-SYNC' } = {}) {
  if (result.imported > 0) {
    await AnalyticsCache.invalidate(userId);
    Object.keys(cache.data || {})
      .filter(key => key.startsWith(`analytics:user_${userId}:`))
      .forEach(key => cache.del(key));
    const AchievementService = require('../achievementService');
    Promise.resolve()
      .then(() => AchievementService.checkAndAwardAchievements(userId))
      .catch(error => console.warn(`[${logPrefix}] Achievement check after sync failed:`, error.message));
  }
  return result;
}

/**
 * Trades this user stored without a broker_trade_id (CSV imports, manual
 * entries, rows from per-lot pairing) in the date range the incoming trades
 * cover. padDays widens the range for rows dated in another timezone or by
 * their exit day.
 */
async function getUnsyncedTrades(userId, trades, { padDays = 0 } = {}) {
  // Old rows can be dated by any fill of the position (the per-lot pairing
  // dated a partial close by its exit day), so cover the last fill too.
  const day = value => {
    if (!value) return null;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    return toIso(value)?.slice(0, 10) || null;
  };
  const dates = trades.flatMap(trade => [day(trade.tradeDate), day(trade.exitTime), day(trade.lastFillTime)])
    .filter(Boolean).sort();
  const shift = (date, days) => {
    if (!days) return date;
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
  };
  const result = await db.query(
    `SELECT id, broker, symbol, side, quantity, entry_price, exit_price, entry_time, exit_time,
            executions, trade_date, pnl, instrument_type, account_identifier
       FROM trades
      WHERE ${realTradeSql()} AND user_id = $1 AND broker_trade_id IS NULL AND trade_date >= $2 AND trade_date <= $3`,
    [userId, shift(dates[0], -padDays), shift(dates[dates.length - 1], padDays)]
  );
  return result.rows;
}

/**
 * Create, extend or skip cycle trades.
 *
 * trades: cycle trades with executionData[0] stamped (stampSyncIdentity),
 *   broker_trade_id, tradeDate, exitTime and lastFillTime. A trade may carry
 *   adoptTradeId: an existing row without a broker_trade_id that this cycle
 *   takes over in place (oauthBrokerBase legacy open trades), or
 *   legacyBlocked: the cycle includes older rows it cannot take over, so it
 *   is skipped and reported.
 *
 * options.legacyCheck(trade, legacyRows) -> null | { duplicate: true } |
 *   { skip: 'symbol' }: compares a new cycle with rows stored without a
 *   broker_trade_id. 'skip' leaves the cycle alone and reports it.
 */
async function importCycleTrades(connection, trades, {
  brokerType,
  logPrefix,
  startDate,
  endDate,
  importLimit = null,
  timezone = 'UTC',
  warnings = [],
  legacyCheck,
  legacyPadDays = 0,
  finish = result => finishImport(connection.userId, result, { logPrefix })
} = {}) {
  const result = {
    imported: 0, updated: 0, skipped: 0, failed: 0, duplicates: 0, warnings: [...warnings],
    importLimit, importLimitReached: false, importLimitSkipped: 0
  };
  const start = startDate ? dateOnly(startDate) : null;
  const end = endDate ? dateOnly(endDate) : null;
  let extendsPastEnd = 0;
  const inWindow = trades.filter(trade => {
    const closeDate = trade.exitTime ? dateInTimezone(trade.exitTime, timezone) : null;
    if (start && closeDate && closeDate < start) return false;
    if (end && trade.tradeDate > end) return false;
    // History is always fetched up to now, so a cycle is never cut short
    // at the end date; one that continues past it is left for a later sync.
    if (end && trade.lastFillTime && dateInTimezone(trade.lastFillTime, timezone) > end) {
      extendsPastEnd++;
      return false;
    }
    return true;
  });
  result.skipped = trades.length - inWindow.length;
  if (extendsPastEnd) {
    result.warnings.push(`${extendsPastEnd} trade(s) have fills after the selected end date and were not imported; sync without an end date to include them.`);
  }
  if (!inWindow.length) return finish(result);

  // This connection's synced rows for the broker: identity by
  // broker_trade_id, plus every fill id already stored, so a cycle re-cut by
  // a different sync start (a new first fill) is never created twice. Fill
  // ids are only unique per account (both sides of a self-match between two
  // of the user's accounts can share one), so another live connection's rows
  // are out of scope. Rows whose connection was deleted (ON DELETE SET NULL)
  // stay in scope so reconnecting the same account does not re-import them.
  const stored = await db.query(
    `SELECT id, broker_trade_id,
            executions->0->>'sync_fingerprint' AS fingerprint,
            executions->0->'sync_fill_ids' AS fill_ids,
            executions->0->'sync_fill_legs' AS fill_legs
       FROM trades
      WHERE user_id = $1 AND broker = $2 AND broker_trade_id IS NOT NULL
        AND (broker_connection_id = $3 OR broker_connection_id IS NULL)`,
    [connection.userId, brokerType, connection.id]
  );
  const existing = new Map();
  // Fill halves each stored row holds. A row without the leg list counts as
  // holding both halves of every fill.
  const storedLegOwner = new Map();
  for (const row of stored.rows) {
    const fillIds = Array.isArray(row.fill_ids) ? row.fill_ids.map(String) : [];
    const entry = { ...row, fillIds };
    existing.set(String(row.broker_trade_id), entry);
    const legs = Array.isArray(row.fill_legs)
      ? row.fill_legs.map(String)
      : fillIds.flatMap(id => [id, `${id}:open`, `${id}:close`]);
    for (const leg of legs) storedLegOwner.set(leg, entry);
  }
  // Rows holding any of these fill halves. The unsplit fill clashes with
  // either half; one half clashes only with itself and the unsplit fill.
  const ownersOf = legIds => {
    const owners = new Set();
    for (const leg of legIds) {
      const base = baseFillId(leg);
      const candidates = leg === base ? [leg, `${leg}:open`, `${leg}:close`] : [leg, base];
      for (const candidate of candidates) {
        if (storedLegOwner.has(candidate)) owners.add(storedLegOwner.get(candidate));
      }
    }
    return owners;
  };
  const legacyRows = await getUnsyncedTrades(connection.userId, inWindow, { padDays: legacyPadDays });

  let created = 0;
  let conflicts = 0;
  const legacyOverlaps = new Set();
  try {
    for (const { lastFillTime, adoptTradeId, legacyBlocked, ...trade } of inWindow) {
      if (legacyBlocked) {
        result.skipped++;
        legacyOverlaps.add(trade.symbol);
        continue;
      }
      const head = trade.executionData[0];
      const fillIds = head.sync_fill_ids || [];
      const legIds = head.sync_fill_legs || fillIds;
      let prior = existing.get(trade.broker_trade_id);
      if (!prior) {
        // The cycle's first fill can change while its fills do not: an order
        // timed by submission while it filled is timed by its fill once done,
        // and may then sort after another order. A cycle holding every fill
        // of exactly one stored row (and no other row's) is that row grown.
        const owners = ownersOf(legIds);
        if (owners.size === 1) {
          const [owner] = owners;
          const incoming = new Set(fillIds);
          if (owner.fillIds.length && owner.fillIds.every(id => incoming.has(id))) prior = owner;
        }
      }
      if (prior && prior.fingerprint === head.sync_fingerprint) {
        result.duplicates++;
        continue;
      }
      if (prior) {
        // Only grow a stored trade; never drop fills it already holds.
        const incoming = new Set(fillIds);
        if (!prior.fillIds.length || !prior.fillIds.every(id => incoming.has(id))) {
          conflicts++;
          continue;
        }
      } else {
        if (ownersOf(legIds).size > 0) {
          conflicts++;
          continue;
        }
        if (adoptTradeId) {
          // The adopted row must be the only older row holding these fills.
          const others = legacyRows.filter(row => String(row.id) !== String(adoptTradeId));
          if (legacyCheck && legacyCheck(trade, others)) {
            result.skipped++;
            legacyOverlaps.add(trade.symbol);
            continue;
          }
        } else {
          const legacy = legacyCheck ? legacyCheck(trade, legacyRows) : null;
          if (legacy?.duplicate) {
            result.duplicates++;
            continue;
          }
          if (legacy?.skip) {
            result.skipped++;
            legacyOverlaps.add(legacy.skip);
            continue;
          }
          if (importLimit != null && created >= importLimit) {
            result.importLimitReached = true;
            result.importLimitSkipped++;
            continue;
          }
        }
      }
      try {
        const writeOptions = { skipApiCalls: true, skipAchievements: true, skipOptionGrouping: true, skipEconomicsEditTracking: true };
        if (prior || adoptTradeId) {
          const targetId = prior ? prior.id : adoptTradeId;
          // Contract fields correct rows an earlier sync saved as a stock.
          const contract = ['option', 'future'].includes(trade.instrumentType)
            ? Object.fromEntries(CONTRACT_FIELDS.filter(field => trade[field] != null).map(field => [field, trade[field]]))
            : {};
          await Trade.update(targetId, connection.userId, { executions: trade.executionData, ...contract }, writeOptions);
          if (!prior) {
            // Trade.update has no broker_trade_id field; claim the row only
            // if nothing else has.
            await db.query(
              `UPDATE trades SET broker_trade_id = $1
                WHERE id = $2 AND user_id = $3 AND broker_trade_id IS NULL`,
              [trade.broker_trade_id, targetId, connection.userId]
            );
          }
          result.imported++;
          result.updated++;
        } else {
          await Trade.create(connection.userId, { ...trade, brokerConnectionId: connection.id }, writeOptions);
          result.imported++;
          created++;
        }
      } catch (error) {
        if (error.transient) throw error;
        result.failed++;
        console.error(`[${logPrefix}] Failed to import ${trade.symbol} trade:`, error.message);
        result.warnings.push(`A ${trade.symbol} trade opened ${trade.entryTime} was not imported: ${error.message}`);
      }
    }
  } finally {
    await finish(result);
  }
  if (conflicts) {
    result.skipped += conflicts;
    result.warnings.push(`${conflicts} trade(s) overlap fills already imported under a different trade (usually after changing the sync start date) and were left unchanged.`);
  }
  if (legacyOverlaps.size) {
    result.warnings.push(`Some ${[...legacyOverlaps].sort().join(', ')} positions overlap trades imported by an earlier version of the sync and were left unchanged. Delete those older trades and sync again from before the position opened to re-import each position as one trade.`);
  }
  if (result.failed) result.outcome = 'warning';
  return result;
}

module.exports = {
  buildPositionCycles,
  cycleFingerprint,
  stampSyncIdentity,
  baseFillId,
  weightedAverage,
  importCycleTrades,
  getUnsyncedTrades,
  finishImport,
  portion,
  sigfig,
  isNearZero,
  toIso
};
