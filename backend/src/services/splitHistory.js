// Separate reference history from the ledger of applied corporate actions.
const pending = new Map();
const day = value => new Date(value).toISOString().slice(0, 10);

function validate(symbol, events, start, finish) {
  if (!Array.isArray(events)) throw Error('Malformed split response');
  const unique = new Map();
  for (const event of events) {
    const { date, fromFactor, toFactor } = event;
    if ((event.symbol && event.symbol.toUpperCase() !== symbol) || day(date) !== date ||
        !(fromFactor > 0 && toFactor > 0 && Number.isFinite(toFactor / fromFactor))) {
      throw Error('Invalid stock split');
    }
    if (date < start || date > finish) continue;
    const ratio = toFactor / fromFactor;
    if (unique.has(date) && unique.get(date).ratio !== ratio) throw Error('Conflicting split factors');
    if (ratio !== 1) unique.set(date, { date, ratio });
  }
  return [...unique.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function persist(db, { symbol, start, finish, splits }) {
  const events = validate(symbol, splits, start, finish);
  // A concurrent shorter request must never erase earlier history.
  await db.query(`INSERT INTO stock_split_history(symbol,covered_from,covered_through,events)
    VALUES ($1,$2,$3,$4::jsonb)
    ON CONFLICT(symbol) DO UPDATE SET covered_from=excluded.covered_from,
      covered_through=excluded.covered_through, events=excluded.events
    WHERE excluded.covered_from<=stock_split_history.covered_from
      AND excluded.covered_through>=stock_split_history.covered_through`,
  [symbol, start, finish, JSON.stringify(events)]);
  return events;
}

async function lookup(symbol, start, finish, feed, complete) {
  const db = require('../config/database');
  const { rows: [saved] } = await db.query(`SELECT covered_from::text AS start,
    covered_through::text AS finish, events FROM stock_split_history WHERE symbol=$1`, [symbol]);
  if (saved && saved.start <= start && saved.finish >= finish) return saved.events;
  // The daily refresh keeps every symbol within a week.
  const current = complete && saved && saved.start <= start && saved.finish >= day(Date.now() - 7 * 86400000);
  if (saved && saved.start < start) start = saved.start;
  let retry = false;
  if (!current && feed.apiKey && feed.getStockSplits) {
    try {
      const splits = await feed.getStockSplits(symbol, start, finish,
        { strict: true, source: 'historical_splits', maxQueueWaitMs: 10000 });
      const events = validate(symbol, splits, start, finish);
      if (saved?.events.some(old => !events.some(e => e.date === old.date))) {
        throw Error('Incomplete split history');
      }
      return await persist(db, { symbol, start, finish, splits });
    } catch (error) {
      console.warn('[SPLITS] History refresh deferred for', symbol, error.code || 'invalid response');
      // A plan without split data will not answer later either.
      retry = !/API error: (400|401|403|404)\b/.test(error.message);
    }
  }
  if (complete && !current) throw Object.assign(Error(`Split history of ${symbol} is incomplete`), { retry });
  const { rows } = await db.query(`SELECT split_date::text AS date, to_factor/from_factor AS ratio
    FROM stock_splits WHERE symbol=$1 AND split_date BETWEEN $2 AND $3 AND from_factor>0 AND to_factor>0`,
  [symbol, start, finish]);
  const fallback = new Map(rows.map(r => [r.date, { date: r.date, ratio: Number(r.ratio) }]));
  for (const e of saved?.events || []) fallback.set(e.date, e);
  return [...fallback.values()].sort((a,b) => a.date.localeCompare(b.date));
}

/**
 * Splits since the trade was entered. With `complete` an answer that may miss
 * some is an error, and `retry` on it says whether a later call may succeed.
 */
async function history(trade, firstBar, { complete = false } = {}) {
  if (!trade?.symbol || (trade.instrument_type || trade.instrumentType || 'stock') !== 'stock') return [];
  const feed = require('../utils/finnhub');
  if (typeof feed.getStockSplits !== 'function') {
    if (complete) throw Object.assign(Error('No source of stock splits'), { retry: false });
    return [];
  }
  const entry = new Date(trade.entry_time || trade.trade_date).getTime();
  if (!Number.isFinite(entry)) return [];
  const start = day(Math.max(0, Math.min(entry, firstBar * 1000 || entry)));
  const finish = day(Date.now());
  if (start >= finish) return [];
  const symbol = trade.symbol.trim().toUpperCase();
  const key = [symbol, start, finish, complete].join('/');
  if (!pending.has(key)) {
    pending.set(key, lookup(symbol, start, finish, feed, complete).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

// Discover older imports and symbols with closed positions even when nobody
// opens a chart. Ordinary reads refresh stale coverage on demand.
async function backfill() {
  const feed = require('../utils/finnhub');
  if (!feed.apiKey) return;
  const db = require('../config/database');
  const { rows } = await db.query(`WITH held AS (
      SELECT upper(trim(CASE WHEN instrument_type='option' THEN underlying_symbol ELSE symbol END)) AS symbol,
        greatest(min(entry_time)::date,date '1970-01-01') AS start
      FROM trades WHERE coalesce(instrument_type,'stock') IN ('stock','option')
        AND trim(CASE WHEN instrument_type='option' THEN underlying_symbol ELSE symbol END)<>'' AND entry_time < current_date GROUP BY 1
    )
    SELECT symbol,start::text FROM held LEFT JOIN stock_split_history h USING(symbol)
    WHERE h.symbol IS NULL OR h.covered_from > start OR h.covered_through < current_date - 7
    ORDER BY h.covered_through NULLS FIRST, symbol`);
  for (const row of rows) {
    await history({ symbol: row.symbol, entry_time: row.start });
  }
}
module.exports = { history, persist, validate, backfill };
