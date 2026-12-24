// Finds positions whose stored data is wrong in a way only the owner can
// settle, marks each trade with what to check, and sends the owner one notice.
// Runs after positionRepair and splitPositions have fixed what they can.
const db = require('../config/database');
const inAppEvents = require('./inAppEvents');
const { realTradeSql } = require('../utils/sampleDataSql');
const { settlementPrices, settlesInCash } = require('./optionSettlement');
const { deriveAction, isBuyAction } = require('./pnlEngine');
const { parseExecutions } = require('../utils/tradeFills');
const { notCovered } = require('./splitPositions');
const { rawFill, fillDate } = require('../utils/splitFills');
const { createImportWarning } = require('../utils/csv/importWarnings');
const { unprovenProfit } = require('../utils/profitRepair');
const { beforeProfitFix, edited } = require('./positionRepair');
const { getUserTimezone } = require('../utils/timezone');

const KIND = 'trade_review';
const UPDATED = 'trades_updated';
const CODES = ['split_unclear', 'expired_in_the_money', 'import_misread', 'profit_unclear'];

const DAY = 86400000;
const showDate = value => new Date(`${value}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const showNumber = value => Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 });
const showPrice = value => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
const plural = (count, one, many = `${one}s`) => `${showNumber(count)} ${count === 1 ? one : many}`;
const list = names => {
  const unique = [...new Set(names)];
  const shown = unique.slice(0, 3);
  const rest = unique.length - shown.length;
  if (rest) return `${shown.join(', ')} and ${showNumber(rest)} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
};

/** Positions held through a split that no price could place. */
async function unclearSplits(user_id, unresolved) {
  const { rows } = await db.query(`
    SELECT t.id, t.symbol, t.quantity, t.entry_price, t.executions, t.entry_time,
      (SELECT MAX(s.split_date)::text FROM trade_split_adjustments a JOIN stock_splits s ON s.id = a.split_id
        WHERE a.trade_id = t.id) AS split_date
    FROM trades t WHERE t.user_id = $1 AND ${realTradeSql('t')} AND t.exit_time IS NULL AND t.exit_price IS NULL AND (t.id = ANY($2::uuid[])
      OR EXISTS (SELECT 1 FROM trade_split_adjustments a WHERE a.trade_id = t.id AND a.fill_basis = 'review'))`,
  [user_id, unresolved.map(item => item.id)]);
  return rows.map(trade => {
    const open = unresolved.find(item => item.id === trade.id);
    const split_date = open?.events.at(-1).date || trade.split_date;
    const fill = parseExecutions(trade.executions)[0];
    const reported = fill ? rawFill(fill) : trade;
    const quantity = reported.quantity ?? trade.quantity;
    const price = reported.price ?? reported.entryPrice ?? reported.entry_price ?? trade.entry_price;
    const entered = fillDate(trade.entry_time);
    const known = entered && entered > '1990-01-01';
    if (open?.too_small) {
      return { id: trade.id, name: trade.symbol, problem: 'too_small', warning: createImportWarning({
        code: 'split_unclear',
        message: `Check whether you still hold ${trade.symbol}: its reverse splits leave almost nothing of this position.`,
        detail: `You entered ${showNumber(quantity)} at ${showPrice(price)}. After ${plural(open.events.length, 'split')} that is too small a fraction of a share to store. Brokers pay out fractions in cash, so edit the trade and record the exit, or delete it.`
      }) };
    }
    return {
      id: trade.id, name: trade.symbol, problem: known ? 'price' : 'undated',
      warning: createImportWarning({
        code: 'split_unclear',
        message: `Check the share count and entry price: ${trade.symbol} split on ${showDate(split_date)}.`,
        detail: known
          ? `This trade starts with ${showNumber(quantity)} at ${showPrice(price)} on ${showDate(entered)}. That price does not match the market on that date, before or after adjusting for the split, so the trade was left as it is. Compare the date, quantity and price with your broker and edit the trade. If they are already right, dismiss this note.`
          : `This trade has no entry date, so the split could not be applied. Edit the trade and add the date, quantity and price your broker shows.`
      })
    };
  });
}

const contractName = trade => `${trade.underlying_symbol || trade.symbol} ${showPrice(trade.strike_price).replace(/\.00$/, '')} ${trade.option_type}`;

/** Expired options booked at $0 although they finished in the money. */
async function inTheMoney(user_id) {
  const { rows } = await db.query(`
    SELECT t.id, t.symbol, t.underlying_symbol, t.strike_price, t.option_type, t.side, t.quantity, t.contract_size, t.entry_time, t.executions,
      t.expiration_date::text AS expiration_date
    FROM trades t LEFT JOIN LATERAL (SELECT close FROM historical_prices p WHERE p.symbol = UPPER(t.underlying_symbol)
      AND p.price_date BETWEEN t.expiration_date - 4 AND t.expiration_date AND p.close > 0 ORDER BY p.price_date DESC LIMIT 1) p ON TRUE
    WHERE t.user_id = $1 AND ${realTradeSql('t')} AND t.instrument_type = 'option' AND t.auto_closed
      AND t.strike_price > 0 AND LOWER(t.option_type) IN ('call', 'put')
      -- An out-of-the-money price saves a lookup, but only for a symbol known to
      -- have no splits: cached prices are adjusted and strikes are not.
      AND (p.close IS NULL OR NOT EXISTS (SELECT 1 FROM stock_split_history h WHERE h.symbol = UPPER(t.underlying_symbol)
          AND h.events = '[]' AND h.covered_from <= t.entry_time::date)
        OR CASE WHEN LOWER(t.option_type) = 'call' THEN p.close > t.strike_price ELSE p.close < t.strike_price END)
      -- Contracts closed before expiry raise the average exit above zero.
      AND (t.exit_price = 0 OR t.executions::text ILIKE '%"note": "Option expired worthless%')
    ORDER BY t.expiration_date DESC`, [user_id]);
  if (!rows.length) return { found: [], waiting: 0 };

  // Shares that changed hands at the strike show the option was exercised or
  // assigned. The option then closes at zero and the shares carry the result.
  const { rows: stocks } = await db.query(`SELECT UPPER(symbol) AS symbol, side, executions FROM trades t
    WHERE user_id = $1 AND COALESCE(instrument_type, 'stock') = 'stock' AND ${realTradeSql('t')} AND UPPER(symbol) = ANY($2::text[])`,
  [user_id, [...new Set(rows.map(row => String(row.underlying_symbol || row.symbol).toUpperCase()))]]);
  const fills = stocks.flatMap(stock => parseExecutions(stock.executions).filter(Boolean).flatMap(fill => {
    const raw = rawFill(fill);
    if (raw.price != null) return [{ symbol: stock.symbol, buy: isBuyAction(deriveAction(fill, stock.side)), price: raw.price, date: fillDate(raw.datetime) }];
    const long = stock.side === 'long';
    return [
      { symbol: stock.symbol, buy: long, price: raw.entryPrice ?? raw.entry_price, date: fillDate(raw.entryTime ?? raw.entry_time) },
      { symbol: stock.symbol, buy: !long, price: raw.exitPrice ?? raw.exit_price, date: fillDate(raw.exitTime ?? raw.exit_time) }
    ];
  }));

  const prices = new Map();
  const found = [];
  let waiting = 0;
  for (const trade of rows) {
    const symbol = String(trade.underlying_symbol || trade.symbol).toUpperCase();
    const strike = Number(trade.strike_price);
    const call = String(trade.option_type).toLowerCase() === 'call';
    const buys = call === (trade.side === 'long');
    const delivered = fills.some(fill => fill.symbol === symbol && fill.buy === buys && fill.date &&
      Math.abs(Number(fill.price) / strike - 1) < 0.002 && Math.abs(Date.parse(fill.date) - Date.parse(trade.expiration_date)) <= 5 * DAY);
    if (delivered) continue;
    const key = [symbol, trade.expiration_date, strike, trade.contract_size, fillDate(trade.entry_time)].join('|');
    // Undefined when the price sources failed and a later run has to look again.
    if (!prices.has(key)) prices.set(key, await settlementPrices(trade).catch(error => (error.retry ?? !notCovered(error)) ? undefined : null));
    if (prices.get(key) === undefined) waiting++;
    const [price] = prices.get(key) || [];
    // A strike this far from the price was saved in units from before a split.
    if (strike > price * 15 || price > strike * 15) continue;
    // Within a percent, a late move can still have decided it either way.
    if (!(price > 0) || (call ? price - strike : strike - price) <= strike * 0.01) continue;
    const value = Math.abs(price - strike);
    const cash = settlesInCash(symbol);
    const held = cash
      ? `If you held it to expiration, set the exit to the cash settlement value your broker shows.`
      : `If it was ${trade.side === 'long' ? 'exercised' : 'assigned'}, keep the $0 exit and add the shares you ${buys ? 'bought' : 'sold'} at ${showPrice(strike)}, unless they are already in your journal. Then dismiss this note.`;
    found.push({
      id: trade.id, cash, name: `${contractName(trade)} (${showDate(trade.expiration_date)})`,
      warning: createImportWarning({
        code: 'expired_in_the_money',
        message: `Check the exit: this ${trade.option_type} finished in the money but was closed at $0.`,
        detail: `${symbol} closed at ${showPrice(price)} on ${showDate(trade.expiration_date)}, so the ${showPrice(strike)} ${trade.option_type} was worth about ${showPrice(value)} per share. No closing fill was found. If you closed it, edit the trade and set the exit to the price you ${trade.side === 'long' ? 'sold' : 'bought it back'} at. ${held} Syncing or importing the days around the expiration can also bring in the missing fill.`
      })
    });
  }
  return { found, waiting };
}

// The parsers were corrected in the release that brought this migration.
const beforeFix = `i.created_at < COALESCE((SELECT applied_at FROM migrations WHERE filename = '962_position_repairs.sql'), NOW())`;

/** Uploads that were misread and cannot be rebuilt from what was stored. */
async function brokenImports(user_id) {
  const { rows: sales } = await db.query(`
    SELECT t.import_id, i.file_name, array_agg(t.id) AS ids, array_agg(t.symbol) AS symbols
    FROM trades t JOIN import_logs i ON i.id = t.import_id
    WHERE t.user_id = $1 AND ${beforeFix} AND t.broker ILIKE 'questrade' AND t.side = 'short' AND t.exit_time IS NULL AND COALESCE(t.instrument_type, 'stock') = 'stock'
      AND jsonb_typeof(t.executions) = 'array' AND ${realTradeSql('t')}
      -- Dates without times, listed newest first, were paired back to front and
      -- some purchases were lost.
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(t.executions) e
        WHERE COALESCE(e->>'exitTime', e->>'entryTime', e->>'datetime', '') !~ 'T00:00:00')
    GROUP BY 1, 2`, [user_id]);
  const { rows: buys } = await db.query(`
    WITH fills AS (
      SELECT t.import_id, t.id, t.symbol, LOWER(COALESCE(e->>'action', e->>'side')) AS action,
        CASE WHEN e->>'price' ~ '^[0-9.]+$' THEN (e->>'price')::numeric END AS price
      FROM trades t JOIN import_logs i ON i.id = t.import_id
        -- The importer did not look at this column, so every row became a buy.
        AND i.error_details->'diagnostics'->'headerAnalysis'->'foundHeaders' ?| ARRAY['TransactionType', 'Transaction Type']
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]' END) e
      WHERE t.user_id = $1 AND t.broker = 'generic' AND ${beforeFix} AND ${realTradeSql('t')}
    ), spread AS (
      SELECT import_id, id, symbol, COUNT(*) AS fills, BOOL_AND(action = 'buy') AS bought, MAX(price) / NULLIF(MIN(price), 0) AS spread
      FROM fills GROUP BY 1, 2, 3
    )
    SELECT s.import_id, i.file_name, SUM(s.fills)::int AS fills, array_agg(s.id) AS ids, array_agg(s.symbol) AS symbols
    FROM spread s JOIN import_logs i ON i.id = s.import_id GROUP BY 1, 2
    -- One symbol at both $2 and $200 mixes option and share prices.
    HAVING BOOL_AND(s.bought) AND SUM(s.fills) >= 50 AND MAX(s.spread) > 20`, [user_id]);
  return { sales, buys };
}

const importNotes = {
  sales: file => createImportWarning({
    code: 'import_misread',
    message: 'The purchase behind this sale was lost in the import, so it shows as an open short.',
    detail: `TradeTally read the rows of "${file}" in the wrong order. That is fixed. Delete that import on the Import page and upload the same file again. If this sale still has no purchase after that, the shares were bought before the file starts: import an earlier export too.`
  }),
  buys: file => createImportWarning({
    code: 'import_misread',
    message: 'Every row of this import was read as a purchase.',
    detail: `TradeTally did not read the transaction type in "${file}". That is fixed, but the file also has no option type, strike or expiration, so option and share prices were combined. Delete that import on the Import page and upload the original export from your broker, without removing any columns.`
  })
};

const showMoney = value => `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const unit = trade => (['option', 'future'].includes(trade.instrument_type) ? 'contracts' : 'shares');

const profitNotes = {
  no_opening: trade => (trade.side === 'long' ? {
    message: 'Add your entry price: this sale was saved without its purchase.',
    detail: `Its profit was based on the sale alone, so it is now blank until the purchase is known. Check your other ${trade.symbol} trades first, because part of the purchase may be there. Otherwise edit the trade and enter what you paid, or import an older file that has the purchase.`
  } : {
    message: 'Add your entry price: this purchase was saved without the short sale it closed.',
    detail: `Its profit was based on the purchase alone, so it is now blank until the short sale is known. Check your other ${trade.symbol} trades first, because part of the short sale may be there. Otherwise edit the trade and enter the price you sold short at, or import an older file that has the sale.`
  }),
  fills: (trade, { bought, sold }) => ({
    message: `Check the fills: ${showNumber(bought)} ${unit(trade)} bought and ${showNumber(sold)} sold, but the trade is marked closed.`,
    detail: `The saved profit of ${showMoney(Number(trade.pnl))} is an estimate, because part of this trade was never imported. Compare it with your broker, then correct the quantity and prices or import the missing fills.`
  }),
  prices: trade => ({
    message: 'Check the prices: they do not give the profit saved with this trade.',
    detail: `The saved profit is ${showMoney(Number(trade.pnl))}. Compare the side, size, entry and exit with your broker and correct what differs.`
  }),
  contract: (trade, { kind }) => ({
    message: `Check this trade: ${trade.symbol} is ${kind.startsWith('o') ? 'an' : 'a'} ${kind}, but it was saved as shares.`,
    detail: `Its profit does not include the size of the contract, and the saved fills do not add up well enough to update it for you. Edit the trade, set the instrument type and check the fills, or delete it and import it again.`
  }),
  point_value: (trade, { known }) => ({
    message: `Check the point value: ${trade.symbol} is saved at ${showMoney(Number(trade.point_value))} per point, but the contract is worth ${showMoney(known)}.`,
    detail: `Its profit was worked out with ${showMoney(Number(trade.point_value))} per point. Edit the trade and correct the point value, or dismiss this note if you entered it on purpose.`
  })
};

/** Closed trades whose profit the stored fills cannot confirm. */
async function unclearProfits(user_id) {
  const { rows } = await db.query(`
    SELECT t.* FROM trades t WHERE t.user_id = $1 AND ${realTradeSql('t')} AND ${beforeProfitFix} AND t.exit_price IS NOT NULL
      AND jsonb_typeof(t.executions) = 'array'
      AND (t.pnl IS NOT NULL OR EXISTS (SELECT 1 FROM trade_repair_log l WHERE l.trade_id = t.id AND l.reason = 'unknown_cost'))
    ORDER BY t.exit_time DESC NULLS LAST`, [user_id]);
  const timezone = await getUserTimezone(user_id);
  return rows.flatMap(trade => {
    const found = edited(trade) ? null : unprovenProfit(trade, timezone);
    return found ? [{ id: trade.id, name: trade.symbol, problem: found.problem,
      warning: createImportWarning({ code: 'profit_unclear', ...profitNotes[found.problem](trade, found) }) }] : [];
  });
}

// What each kind of repair changed, said the way the owner will see it.
const UPDATES = [
  [['contract_value'], (count, names) => `${plural(count, 'futures trade')} (${names}) now ${count === 1 ? 'uses' : 'use'} the full contract value`],
  [['point_value'], (count, names) => `${plural(count, 'trade')} (${names}) ${count === 1 ? 'was' : 'were'} saved with the wrong value per point, so ${count === 1 ? 'its profit has' : 'their profits have'} been corrected`],
  [['quote_currency'], (count, names) => `${plural(count, 'trade')} (${names}) priced in another currency ${count === 1 ? 'is' : 'are'} now converted instead of being counted as dollars`],
  [['option_contract'], (count, names) => `${plural(count, 'options trade')} (${names}) now ${count === 1 ? 'uses' : 'use'} the full contract value`],
  [['expired_value'], (count, names) => `${plural(count, 'expired option')} (${names}) now ${count === 1 ? 'closes' : 'close'} on the expiration date, with any earlier partial closes counted`],
  [['fill_value'], (count, names) => `${plural(count, 'trade')} (${names}) now ${count === 1 ? 'takes its' : 'take their'} profit directly from the fills`],
  [['matched_sale', 'late_close'], (count, names) => `closing fills that came in separately (${names}) are now part of the trade they closed`],
  [['duplicate'], (count, names) => `${plural(count, 'duplicate')} (${names}) ${count === 1 ? 'was' : 'were'} removed`]
];

/** What the repairs changed since this user was last told, or null. */
async function updates(user_id) {
  const { rows } = await db.query(`SELECT l.reason, MAX(l.id) AS last_id, array_agg(DISTINCT COALESCE(l.kept_trade_id, l.trade_id)) AS ids,
      COUNT(DISTINCT l.trade_id)::int AS count,
      array_agg(DISTINCT COALESCE(t.underlying_symbol, l.original->>'underlying_symbol', t.underlying_asset, l.original->>'symbol')) AS names
    FROM trade_repair_log l LEFT JOIN trades t ON t.id = COALESCE(l.kept_trade_id, l.trade_id) AND t.user_id = l.user_id
    WHERE l.user_id = $1 AND l.reason = ANY($2::text[])
      AND l.created_at > COALESCE((SELECT MAX(e.created_at) FROM in_app_events e WHERE e.user_id = $1 AND e.kind = ANY($3::text[])), '-infinity')
    GROUP BY 1`,
  [user_id, UPDATES.flatMap(([reasons]) => reasons), [KIND, UPDATED]]);
  if (!rows.length) return null;
  const done = UPDATES.flatMap(([reasons, say]) => {
    const found = rows.filter(row => reasons.includes(row.reason));
    return found.length ? [say(found.reduce((sum, row) => sum + row.count, 0), list(found.flatMap(row => row.names)))] : [];
  });
  const ids = [...new Set(rows.flatMap(row => row.ids))];
  return {
    message: `We applied our latest import rules to your older trades: ${done.length > 1 ? `${done.slice(0, -1).join('; ')}; and ${done.at(-1)}` : done[0]}. Your calendar and profit totals reflect these updates.`,
    key: Math.max(...rows.map(row => Number(row.last_id))),
    extra: { count: ids.length, ...(ids.length === 1 && { trade_id: ids[0] }) }
  };
}

function describe({ splits, options, sales, buys, profits }) {
  const parts = [];
  for (const row of sales) {
    parts.push(`Your Questrade file "${row.file_name}" was read in the wrong order and lost some purchases, so ${plural(row.ids.length, 'sale')} (${list(row.symbols)}) ${row.ids.length === 1 ? 'shows as an open short' : 'show as open shorts'}. This is fixed. Delete that import and upload the same file again. If some still show, import an earlier export that has those purchases.`);
  }
  for (const row of buys) {
    parts.push(`Your file "${row.file_name}" was read as ${plural(row.fills, 'purchase')} with no sales, and it has no option type, strike or expiration to tell options from shares. Delete that import and upload the original export from your broker with all its columns, even if it was rejected before.`);
  }
  if (options.length) {
    const one = options.length === 1;
    const ways = [`the price you closed ${one ? 'it' : 'them'} at`, ...(options.some(item => item.cash) ? ['the cash settlement value'] : [])].join(' or ');
    const shares = options.some(item => !item.cash) ? `, or add the shares if ${one ? 'it was' : 'they were'} assigned or exercised` : '';
    parts.push(`${one ? 'An option' : `${showNumber(options.length)} options`} finished in the money but ${one ? 'was' : 'were'} closed at $0 because no closing fill was found: ${list(options.map(item => item.name))}. Enter ${ways}${shares}.`);
  }
  const unclear = problem => profits.filter(item => item.problem === problem).map(item => item.name);
  const [unopened, uneven, unpriced, contracts, valued] = ['no_opening', 'fills', 'prices', 'contract', 'point_value'].map(unclear);
  if (unopened.length) parts.push(`${plural(unopened.length, 'trade')} (${list(unopened)}) came in without the opening fill, so the profit is now blank until the entry price is known. Check your other trades in the same symbol, then enter your entry price, or import an older file that has the fill.`);
  if (uneven.length) parts.push(`${plural(uneven.length, 'closed trade')} (${list(uneven)}) ${uneven.length === 1 ? 'has' : 'have'} missing fills, so the saved profit is an estimate. Compare ${uneven.length === 1 ? 'it' : 'them'} with your broker.`);
  if (unpriced.length) parts.push(`The prices on ${plural(unpriced.length, 'trade')} (${list(unpriced)}) do not give the saved profit. Check the side, size, entry and exit.`);
  if (contracts.length) parts.push(`${plural(contracts.length, 'contract')} (${list(contracts)}) ${contracts.length === 1 ? 'was' : 'were'} saved as shares. Set the instrument type and check the fills.`);
  if (valued.length) parts.push(`${plural(valued.length, 'futures trade')} (${list(valued)}) ${valued.length === 1 ? 'uses' : 'use'} a point value that does not match the contract. Edit ${valued.length === 1 ? 'it' : 'them'} to correct the profit.`);
  const names = problem => splits.filter(item => item.problem === problem).map(item => item.name);
  const [unmatched, undated, tiny] = ['price', 'undated', 'too_small'].map(names);
  if (undated.length) parts.push(`${list(undated)} split, but the trade has no entry date. Add the date, quantity and price your broker shows.`);
  if (tiny.length) parts.push(`${list(tiny)} went through reverse splits that leave almost nothing of your position. Record the exit or delete the trade.`);
  if (unmatched.length) {
    parts.push(`${list(unmatched)} split while you held ${new Set(unmatched).size === 1 ? 'it' : 'them'}, and the saved ${unmatched.length === 1 ? 'entry does' : 'entries do'} not match the market price. Check the date, quantity and entry price.`);
  }
  return parts.join(' ');
}

/**
 * Flag what is left and tell the owner once. `unresolved` is the list that
 * splitPositions.applyToTrades returns. A trade is only ever asked about once,
 * so a dismissed note stays dismissed when a repair runs again.
 */
async function review(user_id, { unresolved = [] } = {}) {
  const { rows: asked } = await db.query("SELECT trade_id FROM trade_repair_log WHERE user_id = $1 AND reason = 'asked'", [user_id]);
  const skip = new Set(asked.map(row => row.trade_id));
  const broken = await brokenImports(user_id);
  const uploads = rows => rows.map(row => ({ ...row, ids: row.ids.filter(id => !skip.has(id)) })).filter(row => row.ids.length);
  const [sales, buys] = [uploads(broken.sales), uploads(broken.buys)];
  // The whole upload has to be replaced, so its trades need no other note.
  const { rows: covered } = await db.query('SELECT id FROM trades WHERE user_id = $1 AND import_id = ANY($2::uuid[])',
    [user_id, [...broken.sales, ...broken.buys].map(row => row.import_id)]);
  covered.forEach(row => skip.add(row.id));
  const keep = items => items.filter(item => !skip.has(item.id));
  const { found: options, waiting } = await inTheMoney(user_id);
  const found = { sales, buys, splits: keep(await unclearSplits(user_id, unresolved)), options: keep(options) };
  // One note per trade. An option that may have been exercised already has one.
  [...found.splits, ...options].forEach(item => skip.add(item.id));
  found.profits = keep(await unclearProfits(user_id));
  const flags = [...found.splits, ...found.options, ...found.profits,
    ...sales.flatMap(row => row.ids.map(id => ({ id, warning: importNotes.sales(row.file_name) }))),
    ...buys.flatMap(row => row.ids.map(id => ({ id, warning: importNotes.buys(row.file_name) })))];
  const updated = await updates(user_id);
  if (!flags.length) {
    if (updated) await inAppEvents.send(user_id, UPDATED, updated.key, updated.message, updated.extra);
    return { flagged: 0, waiting, ...(updated && { message: updated.message, extra: updated.extra }) };
  }

  const message = [updated?.message, describe(found)].filter(Boolean).join(' ');
  const extra = { count: flags.length, ...(flags.length === 1 && { trade_id: flags[0].id }),
    ...(!found.splits.length && !found.options.length && !found.profits.length && { area: 'imports' }) };
  const { rowCount } = await db.query(`
    WITH noted AS (
      UPDATE trades t SET import_warnings = CASE WHEN jsonb_typeof(t.import_warnings) = 'array' THEN t.import_warnings ELSE '[]'::jsonb END || x.warning
      FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, warning jsonb)
      WHERE t.id = x.id AND t.user_id = $1
      RETURNING t.id, x.warning
    )
    INSERT INTO trade_repair_log (user_id, trade_id, reason, original) SELECT $1, id, 'asked', warning FROM noted`,
  [user_id, JSON.stringify(flags.map(({ id, warning }) => ({ id, warning })))]);
  if (rowCount) await inAppEvents.send(user_id, KIND, flags[0].id, message, extra);
  return { flagged: rowCount, waiting, message, extra };
}

// True while a trade still carries one of these notes.
const openSql = alias => `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${alias}.import_warnings) = 'array'
  THEN ${alias}.import_warnings ELSE '[]'::jsonb END) w WHERE w->>'code' IN (${CODES.map(code => `'${code}'`).join(', ')}))`;

const ECONOMICS = ['side', 'quantity', 'entry_price', 'exit_price', 'entry_time', 'exit_time'];
const economics = async (id, user_id) => (await db.query(
  `SELECT ${ECONOMICS.join(', ')} FROM trades t WHERE id = $1 AND user_id = $2 AND ${openSql('t')}`, [id, user_id])).rows[0];

/**
 * Run an edit, then drop the note if the edit changed a price, size or date.
 */
async function settleOnEdit(id, user_id, edit) {
  const before = await economics(id, user_id);
  const result = await edit();
  if (before) {
    const after = await economics(id, user_id);
    if (after && ECONOMICS.some(field => String(before[field]) !== String(after[field]))) {
      await db.query(`UPDATE trades t SET import_warnings = (SELECT jsonb_agg(w) FROM jsonb_array_elements(t.import_warnings) w
        WHERE NOT (w->>'code' = ANY($3::text[]))) WHERE id = $1 AND user_id = $2`, [id, user_id, CODES]);
      if (result) result.import_warnings = null;
    }
  }
  return result;
}

module.exports = { review, settleOnEdit, openSql, KIND, CODES };
