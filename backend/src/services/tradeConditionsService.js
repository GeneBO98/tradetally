'use strict';

/**
 * Results grouped by the conditions a trade was entered in: how far the stock
 * had moved, how busy the day was, how close an option was to expiring and to
 * the money.
 *
 * The facts come from the setup quality grade. Older calculation versions got
 * the gap (before 3) and relative volume (before 4) wrong, so those are ignored
 * until the trade is graded again.
 */

const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const { riskAmountSql, weightedRSql } = require('../utils/riskSql');
const { POSITION_GROUP_KEY } = require('../utils/positionGrouping');
const { compareRates, worded } = require('./insightEvidence');

// Buckets run from their `from` (inclusive) up to the next one.
const CONDITIONS = [
  {
    key: 'price_move',
    title: 'Stock move at entry',
    description: 'Your entry price against the previous close. Stock trades only.',
    group: 'other stock trades',
    buckets: [
      { label: 'Down 5% or more', from: -Infinity },
      { label: 'Down 1% to 5%', from: -5 },
      { label: 'Within 1%', from: -1 },
      { label: 'Up 1% to 5%', from: 1 },
      { label: 'Up 5% or more', from: 5 }
    ]
  },
  {
    key: 'relative_volume',
    title: 'Volume that day',
    description: 'Shares traded that day against the average of the 10 sessions before it. The full day counts, so the final figure was not known when you entered.',
    group: 'other stock and option trades',
    buckets: [
      { label: 'Quiet, under 0.75x', from: 0 },
      { label: 'Normal, 0.75x to 1.5x', from: 0.75 },
      { label: 'Busy, 1.5x to 3x', from: 1.5 },
      { label: 'Very busy, 3x or more', from: 3 }
    ]
  },
  {
    key: 'days_to_expiration',
    title: 'Days to expiration at entry',
    description: 'Option trades only.',
    group: 'other option trades',
    buckets: [
      { label: 'Same day', from: 0 },
      { label: '1 to 7 days', from: 1 },
      { label: '8 to 30 days', from: 8 },
      { label: '31 to 90 days', from: 31 },
      { label: 'Over 90 days', from: 91 }
    ]
  },
  {
    key: 'strike_distance',
    title: 'Strike distance',
    description: "How far the strike was from the underlying's opening price that day. Option trades only; trades grouped into a spread are left out.",
    group: 'other option trades',
    buckets: [
      { label: 'Out of the money by 10% or more', from: -Infinity },
      { label: 'Out of the money by 2% to 10%', from: -10 },
      { label: 'Near the money, within 2%', from: -2 },
      { label: 'In the money by 2% or more', from: 2 }
    ]
  }
];

/** Bucket number of `column`, or NULL when the value is missing or below the first bucket. */
function bucketSql(column, buckets) {
  const cases = buckets
    .map((bucket, index) => ({ from: bucket.from, index }))
    .reverse()
    .map(({ from, index }) => from === -Infinity
      ? `WHEN ${column} IS NOT NULL THEN ${index}`
      : `WHEN ${column} >= ${from} THEN ${index}`);
  return `CASE ${cases.join(' ')} END`;
}

function buildQuery({ filterConditions, closedTradeSql, breakeven, groupByPosition }) {
  const pnl = fxUsd('pnl', 't');
  const metric = name => `(t.quality_metrics->>'${name}')::numeric`;
  const legs = `
    SELECT
      t.*,
      ${pnl} AS pnl_usd,
      ${pnl} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0) AS gross_usd,
      ${riskAmountSql('t')} AS risk_amount,
      CASE WHEN t.instrument_type IN ('stock', 'option')
        THEN UPPER(COALESCE(NULLIF(t.underlying_symbol, ''), t.symbol)) END AS market_symbol,
      CASE WHEN t.instrument_type = 'stock' AND ${metric('calculationVersion')} >= 3
        THEN ${metric('gap')} END AS price_move,
      CASE WHEN t.instrument_type IN ('stock', 'option') AND ${metric('calculationVersion')} >= 4
        THEN ${metric('relativeVolume')} END AS relative_volume,
      CASE WHEN t.instrument_type = 'option' THEN t.expiration_date - t.trade_date END AS days_to_expiration,
      CASE WHEN t.instrument_type = 'option' AND t.quality_metrics->>'spotSource' = 'historical'
        THEN ${metric('moneyness')} END AS strike_distance
    FROM trades t
    WHERE t.user_id = $1 ${filterConditions} AND ${closedTradeSql}`;

  // One row per result: a trade, or a whole position when the user groups legs.
  const results = groupByPosition
    ? `
    SELECT
      SUM(pnl_usd) AS pnl, SUM(gross_usd) AS gross_pnl,
      ${weightedRSql('r_value', 'risk_amount')} AS r_value, MIN(stop_loss) AS stop_loss,
      MIN(price_move) AS price_move, MIN(relative_volume) AS relative_volume, MIN(days_to_expiration) AS days_to_expiration,
      CASE WHEN COUNT(*) = 1 THEN MIN(strike_distance) END AS strike_distance,
      MIN(market_symbol) AS market_symbol, MIN(trade_date) AS trade_date,
      MIN(instrument_type) AS instrument_type
    FROM legs
    GROUP BY ${POSITION_GROUP_KEY}`
    : `
    SELECT
      pnl_usd AS pnl, r_value, stop_loss, price_move, relative_volume, days_to_expiration,
      CASE WHEN position_group_id IS NULL THEN strike_distance END AS strike_distance,
      market_symbol, trade_date, instrument_type,
      (${breakeven.is}) AS is_breakeven
    FROM legs t`;

  return `
    WITH legs AS (${legs}),
    results AS (${results}),
    bucketed AS (
      SELECT r.pnl, r.r_value, r.stop_loss,
        ${groupByPosition ? `(${breakeven.is})` : 'r.is_breakeven'} AS is_breakeven,
        c.key, c.bucket, r.market_symbol, r.trade_date
      FROM results r
      CROSS JOIN LATERAL (VALUES
        ('price_move', ${bucketSql('r.price_move', CONDITIONS[0].buckets)}, r.instrument_type = 'stock'),
        ('relative_volume', ${bucketSql('r.relative_volume', CONDITIONS[1].buckets)}, r.market_symbol IS NOT NULL),
        ('days_to_expiration', ${bucketSql('r.days_to_expiration', CONDITIONS[2].buckets)}, r.instrument_type = 'option'),
        ('strike_distance', ${bucketSql('r.strike_distance', CONDITIONS[3].buckets)}, r.instrument_type = 'option')
      ) AS c(key, bucket, applies)
      WHERE c.applies
    ),
    -- Trades in one symbol on one day share its conditions and tend to win or
    -- lose together, so the evidence check also counts each symbol-day once.
    market_days AS (
      SELECT key, bucket, COUNT(*)::int AS days, COUNT(*) FILTER (WHERE wins * 2 > trades)::int AS winning_days
      FROM (
        SELECT key, bucket, COUNT(*) AS trades, COUNT(*) FILTER (WHERE NOT is_breakeven AND pnl > 0) AS wins
        FROM bucketed GROUP BY key, bucket, market_symbol, trade_date
      ) one_day
      GROUP BY key, bucket
    )
    SELECT b.key, b.bucket, MIN(m.days) AS days, MIN(m.winning_days) AS winning_days,
      COUNT(*)::int AS total_trades,
      COUNT(*) FILTER (WHERE NOT is_breakeven AND pnl > 0)::int AS winning_trades,
      COUNT(*) FILTER (WHERE NOT is_breakeven AND pnl < 0)::int AS losing_trades,
      COUNT(*) FILTER (WHERE is_breakeven)::int AS breakeven_trades,
      COALESCE(SUM(pnl), 0)::float8 AS total_pnl,
      COALESCE(AVG(pnl), 0)::float8 AS avg_pnl,
      COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0)::float8 AS total_r_value,
      COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0)::float8 AS avg_r_value
    FROM bucketed b
    JOIN market_days m ON m.key = b.key AND m.bucket IS NOT DISTINCT FROM b.bucket
    GROUP BY b.key, b.bucket`;
}

/**
 * The bucket whose win rate stands out most, if the evidence carries it. It is
 * picked after looking at all of them, hence the stricter 'picked' level. The
 * pattern has to hold by trade and by symbol-day; the weaker grade counts.
 */
function findStandout(rows, group) {
  const total = rows.reduce((sum, row) => sum + row.total_trades, 0);
  const wins = rows.reduce((sum, row) => sum + row.winning_trades, 0);
  const days = rows.reduce((sum, row) => sum + row.days, 0);
  const winningDays = rows.reduce((sum, row) => sum + row.winning_days, 0);
  let best = null;
  for (const row of rows) {
    const restTotal = total - row.total_trades, restWins = wins - row.winning_trades;
    if (!row.total_trades || !restTotal) continue;
    const byTrade = compareRates(row.winning_trades, row.total_trades, restWins, restTotal, 'picked');
    const byDay = compareRates(row.winning_days, row.days, winningDays - row.winning_days, days - row.days, 'picked');
    if (byTrade.strength === 'none' || byDay.direction !== byTrade.direction) continue;
    const { direction } = byTrade;
    const strength = byTrade.strength === 'strong' && byDay.strength === 'strong' ? 'strong' : 'weak';
    const rate = row.winning_trades / row.total_trades, restRate = restWins / restTotal;
    const gap = Math.abs(rate - restRate);
    if (best && (best.strength === 'strong' && strength !== 'strong' || best.strength === strength && best.gap >= gap)) continue;
    const pct = value => `${Math.round(value * 100)}%`;
    best = {
      strength, direction, gap, bucket: row.label,
      text: worded(strength, `${row.label}: you won ${pct(rate)} of ${row.total_trades} trades, against ${pct(restRate)} of ${restTotal} ${group}.`)
    };
  }
  return best && { strength: best.strength, direction: best.direction, bucket: best.bucket, text: best.text };
}

/** Database rows to one entry per condition, in display order. */
function shapeConditions(rows) {
  return CONDITIONS.map(({ key, title, description, group, buckets }) => {
    const own = rows.filter(row => row.key === key);
    const rowsInOrder = buckets
      .map((bucket, index) => {
        const row = own.find(candidate => candidate.bucket === index);
        return row && { ...row, label: bucket.label };
      })
      .filter(Boolean);
    const filled = rowsInOrder.map(({ key: _key, bucket: _bucket, days: _days, winning_days: _winningDays, ...stats }) => stats);
    return {
      key, title, description,
      buckets: filled,
      trades_without_data: own.find(row => row.bucket === null)?.total_trades || 0,
      finding: findStandout(rowsInOrder, group)
    };
  }).filter(condition => condition.buckets.length > 0);
}

async function getTradeConditions({ params, ...query }) {
  const result = await db.query(buildQuery(query), params);
  return shapeConditions(result.rows);
}

module.exports = { getTradeConditions, shapeConditions, CONDITIONS };
