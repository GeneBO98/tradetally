// Win/loss streaks — the one implementation every surface reads.
//
// Rules (shared by the dashboard ribbon, Momentum card, Risk Signals,
// Analytics "Max Consecutive Wins/Losses", the AI context and the weekly
// edge report):
//   - Closed trades only, under the caller's filters.
//   - By trade: ordered by exit time. A trade is a win/loss/breakeven by the
//     same rule as the win-rate counts (gross P&L within the user's breakeven
//     tolerance = breakeven, otherwise the sign of net P&L). With position
//     grouping on, a multi-leg position is one trade.
//   - By day: trades are bucketed on their final exit day in the user's
//     timezone. A day is breakeven when none of its trades is decisive or when
//     its combined gross P&L is itself within tolerance; otherwise its sign is
//     the sign of the day's net P&L.
//   - Breakeven trades and days are skipped: they neither extend nor end a run.
//
// SQL only classifies each trade (so tick-based tolerance stays in one place,
// utils/breakeven.js); the run logic below is pure and unit-tested.

const { fxUsd } = require('../utils/tradeFx');
const {
  breakevenPredicate,
  groupedBreakevenPredicate,
  isBreakevenGrossPnl
} = require('../utils/breakeven');

const WIN = 'win';
const LOSS = 'loss';
const BREAKEVEN = 'breakeven';

const RECENT_TRADES = 30;
const RECENT_DAYS = 14;

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function emptyRun() {
  return { length: 0, pnl: 0, startDate: null, endDate: null };
}

/**
 * Walk chronological items ({ outcome, pnl, date }) and return the current run
 * plus the longest winning and losing runs. Breakeven items are skipped.
 */
function walkRuns(items) {
  const longestWin = emptyRun();
  const longestLoss = emptyRun();
  let run = null;

  for (const item of items) {
    if (item.outcome !== WIN && item.outcome !== LOSS) continue;
    if (!run || run.type !== item.outcome) {
      run = { type: item.outcome, length: 0, pnl: 0, startDate: item.date, endDate: item.date };
    }
    run.length += 1;
    run.pnl += item.pnl;
    run.endDate = item.date;

    const best = run.type === WIN ? longestWin : longestLoss;
    if (run.length > best.length) {
      best.length = run.length;
      best.pnl = run.pnl;
      best.startDate = run.startDate;
      best.endDate = run.endDate;
    }
  }

  longestWin.pnl = round2(longestWin.pnl);
  longestLoss.pnl = round2(longestLoss.pnl);
  const current = run
    ? { type: run.type, length: run.length, pnl: round2(run.pnl), startDate: run.startDate, endDate: run.endDate }
    : { type: null, ...emptyRun() };

  return { current, longestWin, longestLoss };
}

/**
 * YYYY-MM-DD of a timestamp in `timezone` - the JS twin of the dashboard's
 * `(t.exit_time AT TIME ZONE tz)::date`. One formatter per call: building an
 * Intl.DateTimeFormat per row is what makes a large history slow.
 */
function localDayFormatter(timezone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit'
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit'
    });
  }
  // Every UTC offset is a multiple of 15 minutes, so local midnight always
  // falls on a 15-minute boundary and the day can be memoized per bucket.
  const byBucket = new Map();
  return (exitTime, tradeDay) => {
    if (exitTime) {
      const ms = (exitTime instanceof Date ? exitTime : new Date(exitTime)).getTime();
      if (!Number.isNaN(ms)) {
        const bucket = Math.floor(ms / 900000);
        let day = byBucket.get(bucket);
        if (day === undefined) {
          day = formatter.format(new Date(bucket * 900000));
          byBucket.set(bucket, day);
        }
        return day;
      }
    }
    const day = tradeDay ? String(tradeDay).slice(0, 10) : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  };
}

/**
 * Normalize classified trade rows from the streak query into chronological
 * items carrying their exit day in the user's timezone.
 */
function toTradeItems(rows, timezone) {
  const localDay = localDayFormatter(timezone);
  return (rows || []).map(row => ({
    outcome: row.outcome === WIN || row.outcome === LOSS ? row.outcome : BREAKEVEN,
    pnl: toNumber(row.pnl),
    grossPnl: toNumber(row.gross_pnl),
    date: localDay(row.exit_time, row.trade_day)
  }));
}

/**
 * Bucket trade items by exit day and classify each day.
 */
function toDayItems(tradeItems, breakevenConfig) {
  const byDate = new Map();
  for (const item of tradeItems) {
    if (!item.date) continue;
    let day = byDate.get(item.date);
    if (!day) {
      day = { date: item.date, pnl: 0, grossPnl: 0, trades: 0, decisive: 0 };
      byDate.set(item.date, day);
    }
    day.pnl += item.pnl;
    day.grossPnl += item.grossPnl;
    day.trades += 1;
    if (item.outcome !== BREAKEVEN) day.decisive += 1;
  }

  return [...byDate.values()]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map(day => {
      const pnl = round2(day.pnl);
      let outcome;
      if (day.decisive === 0 || isBreakevenGrossPnl(round2(day.grossPnl), breakevenConfig)) {
        outcome = BREAKEVEN;
      } else {
        outcome = pnl > 0 ? WIN : pnl < 0 ? LOSS : BREAKEVEN;
      }
      return { date: day.date, pnl, trades: day.trades, outcome };
    });
}

/**
 * Compute by-trade and by-day streaks from classified rows (chronological by
 * exit time). Pure: no database access.
 *
 * @param {Array<{outcome:string, pnl:number|string, gross_pnl:number|string,
 *   exit_time:Date|string|null, trade_day:string|null}>} rows
 * @param {{timezone?:string, breakevenConfig?:object}} options
 */
function computeStreaks(rows, { timezone = 'UTC', breakevenConfig = null } = {}) {
  const trades = toTradeItems(rows, timezone);
  const days = toDayItems(trades, breakevenConfig);

  return {
    byTrade: {
      ...walkRuns(trades),
      recent: trades.slice(-RECENT_TRADES).map(t => ({
        date: t.date,
        pnl: round2(t.pnl),
        outcome: t.outcome
      }))
    },
    byDay: {
      ...walkRuns(days),
      recent: days.slice(-RECENT_DAYS)
    }
  };
}

/**
 * SQL returning one classified row per closed trade (or per position when
 * grouping is on), in exit-time order. Uses the caller's WHERE clause and
 * values unchanged, so it adds no parameters.
 */
function buildStreakRowsSql({ whereClause, groupByPosition = false, breakevenConfig = null, positionGroupKey = null }) {
  const be = groupByPosition
    ? groupedBreakevenPredicate({ gross: '(trade_pnl + trade_costs)', net: 'trade_pnl' }, breakevenConfig)
    : breakevenPredicate({
        gross: '(trade_pnl + trade_costs)',
        tickSize: 'tick_size',
        pointValue: 'point_value',
        quantity: 'quantity',
        underlying: 'underlying_asset'
      }, breakevenConfig);

  const units = groupByPosition
    ? `SELECT
          SUM(${fxUsd('pnl')}) AS trade_pnl,
          SUM(COALESCE(${fxUsd('commission')}, 0) + COALESCE(${fxUsd('fees')}, 0)) AS trade_costs,
          MAX(t.exit_time) AS exit_time,
          MIN(t.entry_time) AS entry_time,
          MAX(t.trade_date)::text AS trade_day,
          MIN(t.id::text) AS unit_id
        FROM trades t
        ${whereClause}
          AND t.exit_price IS NOT NULL
          AND t.pnl IS NOT NULL
        GROUP BY ${positionGroupKey}`
    : `SELECT
          ${fxUsd('pnl')} AS trade_pnl,
          (COALESCE(${fxUsd('commission')}, 0) + COALESCE(${fxUsd('fees')}, 0)) AS trade_costs,
          t.tick_size,
          t.point_value,
          t.quantity,
          t.underlying_asset,
          t.exit_time,
          t.entry_time,
          t.trade_date::text AS trade_day,
          t.id::text AS unit_id
        FROM trades t
        ${whereClause}
          AND t.exit_price IS NOT NULL
          AND t.pnl IS NOT NULL`;

  return `
    SELECT
      CASE
        WHEN ${be.is} THEN '${BREAKEVEN}'
        WHEN trade_pnl > 0 THEN '${WIN}'
        WHEN trade_pnl < 0 THEN '${LOSS}'
        ELSE '${BREAKEVEN}'
      END AS outcome,
      trade_pnl AS pnl,
      (trade_pnl + trade_costs) AS gross_pnl,
      exit_time,
      trade_day
    FROM (${units}) streak_units
    ORDER BY COALESCE(exit_time, entry_time, trade_day::date::timestamp AT TIME ZONE 'UTC') ASC,
             unit_id ASC
  `;
}

module.exports = {
  WIN,
  LOSS,
  BREAKEVEN,
  walkRuns,
  computeStreaks,
  buildStreakRowsSql
};
