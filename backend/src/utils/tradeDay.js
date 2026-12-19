// Canonical "trade day" for every P&L-by-period report.
//
// A trade belongs to the calendar day of its final exit in the user's
// timezone. Open trades (no exit_time) and closed trades imported without an
// exit timestamp fall back to trade_date. The Dashboard, Calendar, Reports >
// Performance, prop firm status, Edge Report, weekly digest, session wrap-up
// and Year Wrapped all group by this day, so one trade never lands on
// different days on different pages.
//
// Partial exits on positions that are still open are attributed per exit
// execution by utils/executionPnlByDate.js, which uses the same local-day rule
// for each execution.

const { getUserTimezone } = require('./timezone');

// SQL expression for a trade's local exit day.
//   alias: trades table alias ('t'), or '' for unqualified columns.
//   tzExpr: any SQL expression yielding an IANA zone name: a placeholder
//           ('$3'), a column ('user_tz.name') or a quoted literal.
function tradeDaySql(alias, tzExpr) {
  const p = alias ? `${alias}.` : '';
  return `COALESCE((${p}exit_time AT TIME ZONE ${tzExpr})::date, ${p}trade_date)`;
}

// Unknown zone names would make Postgres reject the whole query; report in UTC
// instead.
function normalizeTimezone(timezone) {
  if (!timezone || typeof timezone !== 'string') return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return timezone;
  } catch {
    return 'UTC';
  }
}

async function getReportTimezone(userId) {
  try {
    return normalizeTimezone(await getUserTimezone(userId));
  } catch {
    return 'UTC';
  }
}

function formatDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    // config/database returns DATE columns as 'YYYY-MM-DD' strings; a Date
    // here is a UTC-midnight value built by a caller.
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

// Monday of the week containing a YYYY-MM-DD date (weeks run Monday-Sunday,
// matching Postgres DATE_TRUNC('week')).
function weekStartOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const offset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
}

function monthStartOf(dateStr) {
  return `${dateStr.slice(0, 7)}-01`;
}

module.exports = {
  tradeDaySql,
  normalizeTimezone,
  getReportTimezone,
  formatDateOnly,
  weekStartOf,
  monthStartOf
};
