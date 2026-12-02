/**
 * Calendar feed earnings scheduler
 *
 * Keeps calendar_feed_earnings filled with market-wide earnings dates for
 * today .. +60 days so the public .ics feed never calls the market data
 * provider. Runs every 12 hours.
 *
 * - No-op when no market data key is configured.
 * - No-op while no user has an active calendar feed (no provider usage on
 *   instances that never turn the feed on).
 * - Finnhub caps one calendar response (see EarningsService.fetchWindow), so
 *   against Finnhub each day is fetched on its own; FMP gets weekly chunks.
 * - ensureFresh() is called when a feed link is created so the first
 *   subscriber does not wait up to 12 hours for earnings.
 *   A chunk's stored rows are replaced only when its request succeeded.
 */

const IntervalScheduler = require('./schedulers/IntervalScheduler');
const finnhub = require('../utils/finnhub');
const { FinnhubPriority } = require('../utils/finnhubScheduler');
const db = require('../config/database');
const { addDays } = require('../utils/icalendar');
const { isBackgroundJobsDisabled } = require('../utils/runtimeScope');

const LOG_PREFIX = '[CALENDAR-FEED-EARNINGS]';
const CHECK_INTERVAL = 12 * 60 * 60 * 1000;
const INITIAL_DELAY = 5 * 60 * 1000;
const WINDOW_DAYS = 60;
// A refresh older than this (or none at all) is stale; one interval plus slack.
const STALE_AFTER_MS = CHECK_INTERVAL + 60 * 60 * 1000;

const SESSIONS = new Set(['bmo', 'amc', 'dmh']);

// The refresh is a scheduled background job (61 daily requests against
// Finnhub): queue it behind users' interactive lookups.
const EARNINGS_REQUEST_CONTEXT = Object.freeze({
  source: 'calendar_feed_earnings',
  priority: FinnhubPriority.BACKGROUND_ENRICHMENT,
  background: true
});

function toInt(value) {
  // Number(null) and Number('') are 0; a missing value must stay unknown.
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isInteger(num) && Math.abs(num) < 32768 ? num : null;
}

function inRange(value, min, max) {
  return value !== null && value >= min && value <= max ? value : null;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Map a provider row to a calendar_feed_earnings row, or null if unusable.
 */
function normalizeEarningsRow(row) {
  if (!row) return null;
  const symbol = String(row.symbol || '').trim().toUpperCase();
  const date = String(row.date || '').slice(0, 10);
  if (!symbol || symbol.length > 20 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const session = String(row.hour || '').trim().toLowerCase();
  return {
    symbol,
    date,
    session: SESSIONS.has(session) ? session : null,
    quarter: inRange(toInt(row.quarter), 1, 4),
    fiscalYear: inRange(toInt(row.year), 1900, 2999),
    epsEstimate: toNumber(row.epsEstimate),
    revenueEstimate: toNumber(row.revenueEstimate)
  };
}

/**
 * Replace the stored rows for [from, to] with `rows` in one transaction.
 */
async function replaceRange(from, to, rows) {
  const unique = new Map();
  for (const raw of rows) {
    const row = normalizeEarningsRow(raw);
    if (!row || row.date < from || row.date > to) continue;
    const key = `${row.symbol}|${row.date}`;
    if (!unique.has(key)) unique.set(key, row);
  }
  const list = [...unique.values()];

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'DELETE FROM calendar_feed_earnings WHERE earnings_date BETWEEN $1::date AND $2::date',
      [from, to]
    );
    if (list.length > 0) {
      await client.query(
        `INSERT INTO calendar_feed_earnings
           (symbol, earnings_date, session, quarter, fiscal_year, eps_estimate, revenue_estimate, fetched_at)
         SELECT * , NOW() FROM unnest(
           $1::text[], $2::date[], $3::text[], $4::smallint[], $5::smallint[], $6::numeric[], $7::numeric[]
         )
         ON CONFLICT (symbol, earnings_date) DO UPDATE
           SET session = EXCLUDED.session,
               quarter = EXCLUDED.quarter,
               fiscal_year = EXCLUDED.fiscal_year,
               eps_estimate = EXCLUDED.eps_estimate,
               revenue_estimate = EXCLUDED.revenue_estimate,
               fetched_at = NOW()`,
        [
          list.map(r => r.symbol),
          list.map(r => r.date),
          list.map(r => r.session),
          list.map(r => r.quarter),
          list.map(r => r.fiscalYear),
          list.map(r => r.epsEstimate),
          list.map(r => r.revenueEstimate)
        ]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return list.length;
}

async function hasActiveFeeds() {
  const result = await db.query('SELECT 1 FROM calendar_feeds WHERE token_hash IS NOT NULL LIMIT 1');
  return result.rows.length > 0;
}

/**
 * Refresh the stored earnings window. Exported for tests and manual runs.
 * @returns {Promise<{ skipped?: string, requests?: number, failedRequests?: number, rows?: number }>}
 */
async function refreshEarningsWindow({ now = new Date() } = {}) {
  if (!finnhub.isConfigured()) {
    return { skipped: 'market data provider not configured' };
  }
  if (!(await hasActiveFeeds())) {
    return { skipped: 'no active calendar feeds' };
  }

  const from = now.toISOString().slice(0, 10);
  const to = addDays(from, WINDOW_DAYS);
  let stored = 0;
  let failedRequests = 0;
  let requests = 0;

  // Finnhub caps one response, so it gets one request per day. FMP is not
  // known to cap this endpoint the same way; weekly chunks keep each
  // response small and limit what one failed request loses.
  const chunkDays = finnhub.isFinnhub ? 1 : 7;
  for (let chunkStart = from; chunkStart <= to; chunkStart = addDays(chunkStart, chunkDays)) {
    let chunkEnd = addDays(chunkStart, chunkDays - 1);
    if (chunkEnd > to) chunkEnd = to;
    requests += 1;
    let rows;
    try {
      rows = (await finnhub.getEarningsCalendar(chunkStart, chunkEnd, null, EARNINGS_REQUEST_CONTEXT)) || [];
    } catch (error) {
      failedRequests += 1;
      continue; // keep this chunk's previous rows
    }
    stored += await replaceRange(chunkStart, chunkEnd, rows);
  }

  // Past dates are never shown.
  await db.query(`DELETE FROM calendar_feed_earnings WHERE earnings_date < $1::date - INTERVAL '1 day'`, [from]);

  if (failedRequests > 0) {
    console.warn(`${LOG_PREFIX} ${failedRequests}/${requests} request(s) failed; kept previous rows for those dates`);
  }
  console.log(`${LOG_PREFIX} Stored ${stored} earnings rows for ${from}..${to}`);
  return { requests, failedRequests, rows: stored };
}

class CalendarFeedEarningsScheduler extends IntervalScheduler {
  constructor() {
    super({
      intervalMs: CHECK_INTERVAL,
      initialDelayMs: INITIAL_DELAY,
      useUnref: true,
      messages: {
        startLogs: [`${LOG_PREFIX} Starting calendar feed earnings scheduler (every 12 hours)`],
        started: `${LOG_PREFIX} Scheduler started`,
        stopping: `${LOG_PREFIX} Stopping scheduler...`,
        stopped: `${LOG_PREFIX} Scheduler stopped`,
        skip: `${LOG_PREFIX} Previous run still in progress, skipping...`,
        runError: `${LOG_PREFIX} [ERROR] Scheduler error:`,
        initialError: `${LOG_PREFIX} Initial run failed:`,
        scheduledError: `${LOG_PREFIX} Scheduled run failed:`,
        manualRun: `${LOG_PREFIX} Manual run triggered...`
      }
    });
  }

  async execute() {
    const result = await refreshEarningsWindow();
    this.lastRunDate = new Date().toISOString();
    return result;
  }

  /**
   * Start a refresh in the background when the stored window is empty or
   * stale. Returns true when a run was started. The running guard keeps it
   * from overlapping a scheduled run.
   */
  async ensureFresh() {
    if (isBackgroundJobsDisabled() || !finnhub.isConfigured() || this.isRunning) {
      return false;
    }
    const result = await db.query('SELECT MAX(fetched_at) AS last_fetched FROM calendar_feed_earnings');
    const last = result.rows[0]?.last_fetched ? new Date(result.rows[0].last_fetched).getTime() : 0;
    if (last && Date.now() - last < STALE_AFTER_MS) {
      return false;
    }
    this.runNow().catch(error => console.error(`${LOG_PREFIX} Background refresh failed: ${error.message}`));
    return true;
  }
}

module.exports = new CalendarFeedEarningsScheduler();
module.exports.refreshEarningsWindow = refreshEarningsWindow;
module.exports.normalizeEarningsRow = normalizeEarningsRow;
