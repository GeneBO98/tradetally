const { realTradeSql } = require('../../utils/sampleDataSql');
/**
 * Applies validated trade-intake items to the user's journal.
 *
 * Executions are grouped into round-trip trades across requests, one trade
 * per flat-to-flat position (the same shape CSV imports produce for
 * scale-ins/outs): a fill with no open intake trade opens one, a same-side
 * fill adds to it, an opposite fill reduces/closes it, and any excess beyond
 * the open size opens a new trade on the other side (a reversal). The open
 * size is taken from the trade's executions, not trades.quantity.
 *
 * Only trades the intake created (linked through trade_intake_receipts) are
 * ever extended or closed; CSV, broker-sync and manual trades are never
 * touched. Every write goes through the existing app controllers
 * (tradeController.createTrade / addFill), so P&L comes from the pnlEngine
 * and the usual side effects run: analytics cache invalidation, trade.created
 * / trade.updated domain events (outbound webhooks), symbol metadata,
 * MAE/MFE, option strategy grouping and trial activation.
 *
 * One delivery at a time per user: a session advisory lock on a dedicated
 * client serializes concurrent deliveries across processes. The key differs
 * from the "rest-trade:" lock Trade.create takes internally.
 */
const db = require('../../config/database');
const tradeController = require('../../controllers/trade.controller');
const { captureControllerResult } = require('../../utils/legacyControllerAdapter');
const { validatePayload, schemas } = require('../../middleware/validation');

const QTY_EPSILON = 1e-9;

class IntakeItemError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntakeItemError';
  }
}

function round8(value) {
  return Math.round(Number(value) * 1e8) / 1e8;
}

function parseExecutions(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function nextFloat(value, direction) {
  const buffer = new Float64Array([value]);
  const bits = new BigInt64Array(buffer.buffer);
  if (value === 0) return direction > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
  bits[0] += (value > 0) === (direction > 0) ? 1n : -1n;
  return buffer[0];
}

/**
 * Entry and exit totals summed exactly the way Trade.addFill sums them, so a
 * closing fill sized from them passes its "exit cannot exceed entry" check.
 */
function positionTotals(trade) {
  const executions = parseExecutions(trade.executions);
  const entryAction = trade.side === 'long' ? 'buy' : 'sell';
  const exitAction = trade.side === 'long' ? 'sell' : 'buy';
  const sum = action => executions
    .filter(execution => execution.action === action)
    .reduce((total, execution) => total + parseFloat(execution.quantity), 0);
  return { entry: sum(entryAction), exit: sum(exitAction) };
}

/**
 * Largest quantity q with exit + q <= entry in floating point, preferring
 * exit + q === entry so fractional (crypto) positions close fully instead of
 * leaving dust that keeps the trade open.
 */
function remainingQuantity({ entry, exit }) {
  const base = entry - exit;
  if (!(base > 0)) return 0;
  const candidates = [base];
  let up = base;
  let down = base;
  for (let i = 0; i < 3; i += 1) {
    up = nextFloat(up, 1);
    down = nextFloat(down, -1);
    candidates.push(up, down);
  }
  const exact = candidates.filter(q => exit + q === entry).sort((a, b) => a - b)[0];
  if (exact !== undefined) return exact;
  const fitting = candidates.filter(q => q > 0 && exit + q <= entry).sort((a, b) => b - a)[0];
  return fitting ?? 0;
}

function describeValidation(fields) {
  return fields.map(field => `${field.field}: ${field.message}`).join(', ');
}

/** Turn a thrown create/addFill error into item-level text without leaking internals. */
function itemErrorMessage(error) {
  if (error instanceof IntakeItemError) return error.message;
  const status = error?.statusCode || error?.status;
  if (status && status < 500) return error.message;
  if (/point value/i.test(error?.message || '')) {
    return 'Futures point value is unknown for this symbol. Send pointValue (the contract multiplier).';
  }
  console.error('[TRADE-INTAKE] Item failed:', error?.message);
  return 'The trade could not be saved';
}

function buildRequest(userId, context, overrides) {
  return {
    user: { id: userId },
    headers: {},
    params: {},
    query: {},
    requestId: context.requestId || null,
    ...overrides
  };
}

function instrumentFields(item) {
  const fields = { instrumentType: item.instrumentType };
  if (item.strikePrice !== null) fields.strikePrice = item.strikePrice;
  if (item.expirationDate) fields.expirationDate = item.expirationDate;
  if (item.optionType) fields.optionType = item.optionType;
  if (item.underlyingSymbol) fields.underlyingSymbol = item.underlyingSymbol;
  if (item.contractSize !== null) fields.contractSize = item.contractSize;
  if (item.pointValue !== null) fields.pointValue = item.pointValue;
  if (item.tickSize !== null) fields.tickSize = item.tickSize;
  return fields;
}

function journalFields(item) {
  const fields = { broker: item.broker };
  if (item.account) fields.account_identifier = item.account;
  if (item.tags.length) fields.tags = item.tags;
  if (item.notes) fields.notes = item.notes;
  if (item.strategy) fields.strategy = item.strategy;
  if (item.setup) fields.setup = item.setup;
  if (item.stopLoss !== null) fields.stopLoss = item.stopLoss;
  if (item.takeProfit !== null) fields.takeProfit = item.takeProfit;
  return fields;
}

/** Create a trade through the app's create path (validation, P&L, side effects). */
async function createViaController(userId, body, context) {
  const { value, fields } = validatePayload(schemas.trade, body);
  if (fields) throw new IntakeItemError(describeValidation(fields));
  const result = await captureControllerResult(
    tradeController.createTrade,
    buildRequest(userId, context, { body: value })
  );
  if (result.statusCode >= 400) {
    throw new IntakeItemError(result.body?.message || result.body?.error || 'Trade creation failed');
  }
  return { trade: result.body?.trade || null, duplicate: Boolean(result.body?.duplicate) };
}

/** Add one fill to an existing trade through the app's add-fill path. */
async function addFillViaController(userId, tradeId, fill, context) {
  const { value, fields } = validatePayload(schemas.addFill, fill);
  if (fields) throw new IntakeItemError(describeValidation(fields));
  const result = await captureControllerResult(
    tradeController.addFill,
    buildRequest(userId, context, { params: { id: tradeId }, body: value })
  );
  if (result.statusCode >= 400) {
    throw new IntakeItemError(result.body?.error || result.body?.message || 'Could not add the fill');
  }
  return result.body?.trade || null;
}

/** The newest open trade created by the intake for this position key. */
async function findOpenIntakeTrade(userId, item) {
  const params = [userId, item.symbol, item.instrumentType, item.account || ''];
  let optionClause = '';
  if (item.instrumentType === 'option') {
    // OCC symbols already identify the contract; field-described contracts
    // must also match strike/expiration/type.
    if (item.strikePrice !== null) {
      params.push(item.strikePrice);
      optionClause += ` AND t.strike_price = $${params.length}::numeric`;
    }
    if (item.expirationDate) {
      params.push(item.expirationDate);
      optionClause += ` AND t.expiration_date = $${params.length}::date`;
    }
    if (item.optionType) {
      params.push(item.optionType);
      optionClause += ` AND t.option_type = $${params.length}`;
    }
  }
  const result = await db.query(
    `SELECT t.* FROM trades t
     WHERE ${realTradeSql('t')} AND t.user_id = $1
       AND UPPER(t.symbol) = $2
       AND COALESCE(t.instrument_type, 'stock') = $3
       AND COALESCE(t.account_identifier, '') = $4
       AND t.exit_time IS NULL
       ${optionClause}
       AND EXISTS (
         SELECT 1 FROM trade_intake_receipts r
         WHERE r.user_id = t.user_id AND r.trade_id = t.id
       )
     ORDER BY t.entry_time DESC, t.created_at DESC
     LIMIT 1`,
    params
  );
  return result.rows[0] || null;
}

function fillFor(item, quantity) {
  // Split fills carry a proportional share of the costs, never more than all of them.
  const share = item.quantity > 0 ? Math.min(1, quantity / item.quantity) : 1;
  return {
    action: item.action,
    quantity,
    price: item.price,
    datetime: item.time,
    commission: round8(item.commission * share),
    fees: round8(item.fees * share)
  };
}

async function openTradeFromFill(userId, item, quantity, context) {
  const fill = fillFor(item, quantity);
  const execution = { ...fill };
  if (item.orderId) execution.orderId = item.orderId;
  if (item.externalId) execution.externalId = item.externalId;
  return createViaController(userId, {
    symbol: item.symbol,
    side: item.action === 'buy' ? 'long' : 'short',
    quantity: fill.quantity,
    entryPrice: item.price,
    entryTime: item.time,
    executions: [execution],
    ...instrumentFields(item),
    ...journalFields(item)
  }, context);
}

function closesPosition(action, position) {
  return (position === 'long' && action === 'sell') || (position === 'short' && action === 'buy');
}

async function applyExecution(userId, item, context) {
  const open = await findOpenIntakeTrade(userId, item);

  if (!open) {
    if (item.prevMarketPosition && closesPosition(item.action, item.prevMarketPosition)) {
      throw new IntakeItemError(
        `No open ${item.prevMarketPosition} ${item.symbol} position from this intake URL to close. The entry alert may have been missed; add the entry, or send this exit together with it.`
      );
    }
    const { trade, duplicate } = await openTradeFromFill(userId, item, item.quantity, context);
    return duplicate
      ? { status: 'duplicate', trade_id: null }
      : { status: 'created', trade_id: trade?.id || null };
  }

  const opening = (open.side === 'long' && item.action === 'buy') || (open.side === 'short' && item.action === 'sell');
  if (opening) {
    await addFillViaController(userId, open.id, fillFor(item, item.quantity), context);
    return { status: 'updated', trade_id: open.id };
  }

  const openSize = remainingQuantity(positionTotals(open));
  // A fill within float rounding of the open size closes it exactly. The
  // tolerance scales with the position so dust-sized (e.g. 1-satoshi) partial
  // closes are not rounded up into full closes.
  const tolerance = Math.min(1e-8, openSize * 1e-6);
  const closesAll = item.quantity >= openSize - tolerance;
  const closeQty = closesAll ? openSize : item.quantity;
  const remainder = closesAll ? round8(item.quantity - openSize) : 0;

  if (closeQty > QTY_EPSILON) {
    await addFillViaController(userId, open.id, fillFor(item, closeQty), context);
  }

  if (remainder > QTY_EPSILON) {
    // Reversal: the excess opens a new trade on the other side.
    const closed = closeQty > QTY_EPSILON;
    let opened;
    try {
      opened = await openTradeFromFill(userId, item, remainder, context);
    } catch (error) {
      if (!closed) throw error;
      // The close is already saved. Keep the receipt so a retry cannot
      // re-apply this fill at full size; report the unopened remainder.
      return {
        status: 'updated',
        trade_id: open.id,
        error: `Closed the open position, but the reversed ${remainder} could not be opened: ${itemErrorMessage(error)}`
      };
    }
    if (opened.duplicate) {
      // Never link a trade the create path matched but the intake did not create.
      return closed
        ? { status: 'updated', trade_id: open.id }
        : { status: 'duplicate', trade_id: null };
    }
    return {
      status: closed ? 'reversed' : 'created',
      trade_id: opened.trade?.id || null,
      closed_trade_id: closed ? open.id : null
    };
  }
  return { status: 'updated', trade_id: open.id };
}

async function applyTrade(userId, item, context) {
  const body = {
    symbol: item.symbol,
    side: item.side,
    quantity: item.quantity,
    entryPrice: item.entryPrice,
    entryTime: item.entryTime,
    commission: item.commission,
    fees: item.fees,
    ...instrumentFields(item),
    ...journalFields(item)
  };
  if (item.exitTime) {
    body.exitPrice = item.exitPrice;
    body.exitTime = item.exitTime;
  }
  const { trade, duplicate } = await createViaController(userId, body, context);
  return duplicate
    ? { status: 'duplicate', trade_id: null }
    : { status: 'created', trade_id: trade?.id || null };
}

async function claimReceipt(userId, keyHash) {
  const result = await db.query(
    `INSERT INTO trade_intake_receipts (user_id, key_hash) VALUES ($1, $2)
     ON CONFLICT (user_id, key_hash) DO NOTHING
     RETURNING key_hash`,
    [userId, keyHash]
  );
  return result.rowCount > 0;
}

async function completeReceipt(userId, keyHash, tradeId) {
  await db.query(
    'UPDATE trade_intake_receipts SET trade_id = $3 WHERE user_id = $1 AND key_hash = $2',
    [userId, keyHash, tradeId || null]
  );
}

/**
 * Link the receipt to the trade after the write committed. Never throws: the
 * receipt must survive (deleting it would let a retry apply the item twice),
 * so a failure is retried once and then only logged. An unlinked receipt
 * means later fills cannot find this trade as an open intake trade.
 */
async function linkReceipt(userId, keyHash, tradeId) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await completeReceipt(userId, keyHash, tradeId);
      return;
    } catch (error) {
      if (attempt === 2) {
        console.error('[TRADE-INTAKE] Saved the item but could not link its receipt:', error.message);
      }
    }
  }
}

async function releaseReceipt(userId, keyHash) {
  try {
    await db.query('DELETE FROM trade_intake_receipts WHERE user_id = $1 AND key_hash = $2', [userId, keyHash]);
  } catch (error) {
    console.error('[TRADE-INTAKE] Failed to release receipt:', error.message);
  }
}

async function processItem(userId, item, context) {
  const base = { index: item.index, symbol: item.symbol };
  if (!(await claimReceipt(userId, item.key))) {
    return { ...base, status: 'duplicate', trade_id: null };
  }
  let outcome;
  try {
    outcome = item.type === 'trade'
      ? await applyTrade(userId, item, context)
      : await applyExecution(userId, item, context);
  } catch (error) {
    // A failed item must stay retryable.
    await releaseReceipt(userId, item.key);
    return { ...base, status: 'failed', trade_id: null, error: itemErrorMessage(error) };
  }
  // The write is saved; from here on the item must not be reported as failed.
  await linkReceipt(userId, item.key, outcome.trade_id);
  return { ...base, ...outcome };
}

function itemTime(item) {
  return Date.parse(item.type === 'trade' ? item.entryTime : item.time);
}

// Each running delivery holds one pooled client for its lock while the trade
// writes use others; cap concurrent deliveries per process so a burst cannot
// starve the pool.
const MAX_CONCURRENT_DELIVERIES = 8;
const SLOT_WAIT_MS = 15000;
let activeDeliveries = 0;
const slotWaiters = [];

function acquireSlot() {
  if (activeDeliveries < MAX_CONCURRENT_DELIVERIES) {
    activeDeliveries += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve };
    waiter.timer = setTimeout(() => {
      const position = slotWaiters.indexOf(waiter);
      if (position >= 0) slotWaiters.splice(position, 1);
      reject(new Error('lock timeout waiting for a delivery slot'));
    }, SLOT_WAIT_MS);
    slotWaiters.push(waiter);
  });
}

function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  } else {
    activeDeliveries -= 1;
  }
}

async function withUserLock(userId, fn) {
  await acquireSlot();
  let client;
  try {
    client = await db.connect();
  } catch (error) {
    releaseSlot();
    throw error;
  }
  const lockKey = `trade-intake:${userId}`;
  let locked = false;
  let destroy = false;
  try {
    await client.query("SET lock_timeout = '15s'");
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    locked = true;
    return await fn();
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      await client.query('RESET lock_timeout');
    } catch (error) {
      // Never return a connection that may still hold the session lock.
      destroy = true;
      console.error('[TRADE-INTAKE] Failed to release lock:', error.message);
    }
    client.release(destroy);
    releaseSlot();
  }
}

/**
 * Apply a validated delivery. Items are processed in time order (stable for
 * equal times) so a batch of fills groups exactly as it would one by one.
 * @returns {{ results: Array, created: number, updated: number, duplicates: number, failed: number }}
 */
async function processDelivery(userId, items, context = {}) {
  const seen = new Set();
  const ordered = items
    .map((item, position) => ({ item, position }))
    .sort((a, b) => (itemTime(a.item) - itemTime(b.item)) || (a.position - b.position))
    .map(entry => entry.item);

  const results = await withUserLock(userId, async () => {
    const out = [];
    for (const item of ordered) {
      if (seen.has(item.key)) {
        out.push({ index: item.index, symbol: item.symbol, status: 'duplicate', trade_id: null });
        continue;
      }
      seen.add(item.key);
      out.push(await processItem(userId, item, context));
    }
    return out;
  });

  results.sort((a, b) => a.index - b.index);
  const count = statuses => results.filter(result => statuses.includes(result.status)).length;
  return {
    results,
    created: count(['created', 'reversed']),
    updated: count(['updated']),
    duplicates: count(['duplicate']),
    failed: count(['failed'])
  };
}

module.exports = {
  IntakeItemError,
  processDelivery,
  // Exported for tests
  applyExecution,
  findOpenIntakeTrade,
  fillFor,
  positionTotals,
  remainingQuantity
};
