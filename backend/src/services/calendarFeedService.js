/**
 * Calendar feed service
 *
 * A per-user secret .ics URL that calendar apps (Google Calendar, Apple
 * Calendar, Outlook) subscribe to. The feed carries:
 *   - upcoming earnings dates (today .. +60 days) for symbols in the user's
 *     open positions, investment holdings and, optionally, watchlists;
 *   - upcoming recurring DCA investment reminder dates from the user's
 *     configured DCA schedule;
 *   - an optional weekly review reminder at a local weekday/time.
 *
 * Security: the token is 32 random bytes (hex) and only its SHA-256 hash is
 * stored. Unknown, malformed and revoked tokens all resolve to null so the
 * public route can answer with one identical 404.
 *
 * Earnings come from calendar_feed_earnings, filled by
 * calendarFeedEarningsScheduler. The public feed request never calls the
 * market data provider.
 */

const crypto = require('crypto');
const db = require('../config/database');
const TierService = require('./tierService');
const TradeQueries = require('./tradeQueries');
const DcaReminderService = require('./dcaReminderService');
const { getUserTimezone, getDateInTimezone, localToUTC } = require('../utils/timezone');
const { buildCalendar, addDays } = require('../utils/icalendar');

const LOG_PREFIX = '[CALENDAR-FEED]';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const FEED_PATH_PREFIX = '/api/calendar-feed';
const EARNINGS_WINDOW_DAYS = 60;
const MAX_EARNINGS_EVENTS = 250;
const MAX_DCA_EVENTS = 20;
const DCA_OVERDUE_LOOKBACK_DAYS = 30;
const MAX_SYMBOLS = 500;
const WEEKLY_REVIEW_DURATION_MINUTES = 30;
const REFRESH_INTERVAL = 'PT6H';
const UID_DOMAIN = 'calendar.tradetally';

// Earnings data is Pro elsewhere in the app (/api/trades/earnings and the
// watchlist earnings routes). Set to 'free' to give every user earnings in
// the feed. Checked on every feed render so a lapsed subscription stops
// receiving earnings without needing a new token.
const EARNINGS_REQUIRED_TIER = 'pro';

const DEFAULT_SETTINGS = Object.freeze({
  includeEarnings: true,
  includeWatchlists: true,
  includeDcaReminders: true,
  weeklyReviewEnabled: false,
  weeklyReviewDay: 0,
  weeklyReviewTime: '17:00'
});

const DCA_CADENCE_LABELS = Object.assign(Object.create(null), {
  weekly: 'Weekly',
  biweekly: 'Biweekly',
  monthly: 'Monthly'
});

// Null prototype: lookups must not resolve "constructor", "__proto__", etc.
const SESSION_LABELS = Object.assign(Object.create(null), {
  bmo: { short: 'before open', long: 'Before market open' },
  amc: { short: 'after close', long: 'After market close' },
  dmh: { short: 'during market hours', long: 'During market hours' }
});

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function getFrontendBaseUrl() {
  return (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
}

// Same base resolution as the one-click unsubscribe URL in emailService:
// the feed is an API route, so prefer API_BASE_URL and fall back to the
// frontend origin (which proxies /api in standard deployments).
function getApiOrigin() {
  const base = process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:5173';
  return base.replace(/\/+$/, '').replace(/\/api$/, '');
}

function buildFeedUrl(token) {
  return `${getApiOrigin()}${FEED_PATH_PREFIX}/${token}.ics`;
}

/**
 * Normalize a provider session label. Finnhub uses bmo/amc/dmh; FMP's `time`
 * field uses the same codes or '--'. Anything else is treated as unknown.
 */
function normalizeSession(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return SESSION_LABELS[normalized] ? normalized : null;
}

function rowToSettings(row) {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    includeEarnings: row.include_earnings !== false,
    includeWatchlists: row.include_watchlists !== false,
    includeDcaReminders: row.include_dca_reminders !== false,
    weeklyReviewEnabled: row.weekly_review_enabled === true,
    weeklyReviewDay: Number.isInteger(row.weekly_review_day) ? row.weekly_review_day : DEFAULT_SETTINGS.weeklyReviewDay,
    weeklyReviewTime: row.weekly_review_time || DEFAULT_SETTINGS.weeklyReviewTime
  };
}

/**
 * Validate a partial settings update from the client.
 * @returns {{ settings?: object, error?: string }}
 */
function validateSettingsInput(input, current = DEFAULT_SETTINGS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Settings must be an object' };
  }

  const next = { ...current };
  const booleanFields = ['includeEarnings', 'includeWatchlists', 'includeDcaReminders', 'weeklyReviewEnabled'];
  for (const field of booleanFields) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== 'boolean') {
      return { error: `${field} must be true or false` };
    }
    next[field] = input[field];
  }

  if (input.weeklyReviewDay !== undefined) {
    const day = input.weeklyReviewDay;
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      return { error: 'weeklyReviewDay must be an integer from 0 (Sunday) to 6 (Saturday)' };
    }
    next.weeklyReviewDay = day;
  }

  if (input.weeklyReviewTime !== undefined) {
    const time = input.weeklyReviewTime;
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return { error: 'weeklyReviewTime must be HH:MM (24-hour)' };
    }
    next.weeklyReviewTime = time;
  }

  return { settings: next };
}

async function canIncludeEarnings(userId) {
  if (EARNINGS_REQUIRED_TIER === 'free') return true;
  const billingEnabled = await TierService.isBillingEnabled();
  if (!billingEnabled) return true;
  const tier = await TierService.getUserTier(userId);
  return tier === 'pro';
}

async function getFeedRow(userId) {
  const result = await db.query(
    `SELECT user_id, token_hash, include_earnings, include_watchlists,
            include_dca_reminders, weekly_review_enabled, weekly_review_day,
            weekly_review_time, token_created_at, last_accessed_at
       FROM calendar_feeds
      WHERE user_id = $1`,
    [userId]
  );
  return result.rows[0] || null;
}

async function buildStatus(userId, row) {
  const [timezone, earningsAvailable] = await Promise.all([
    getUserTimezone(userId),
    canIncludeEarnings(userId)
  ]);
  return {
    enabled: true,
    active: Boolean(row && row.token_hash),
    tokenCreatedAt: row?.token_created_at || null,
    lastAccessedAt: row?.last_accessed_at || null,
    settings: rowToSettings(row),
    earningsAvailable,
    timezone,
    windowDays: EARNINGS_WINDOW_DAYS
  };
}

async function getStatus(userId) {
  const row = await getFeedRow(userId);
  return buildStatus(userId, row);
}

/**
 * Create the feed or replace its token. The old URL stops working at once.
 * The plain URL is returned only here; the database keeps the hash.
 */
async function rotateToken(userId) {
  const token = generateToken();
  const tokenHash = hashToken(token);
  const result = await db.query(
    `INSERT INTO calendar_feeds (user_id, token_hash, token_created_at, last_accessed_at, updated_at)
     VALUES ($1, $2, NOW(), NULL, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash,
           token_created_at = NOW(),
           last_accessed_at = NULL,
           updated_at = NOW()
     RETURNING user_id, token_hash, include_earnings, include_watchlists,
               include_dca_reminders, weekly_review_enabled, weekly_review_day,
               weekly_review_time, token_created_at, last_accessed_at`,
    [userId, tokenHash]
  );
  const status = await buildStatus(userId, result.rows[0]);
  return { ...status, feedUrl: buildFeedUrl(token) };
}

async function revokeToken(userId) {
  const result = await db.query(
    `UPDATE calendar_feeds
        SET token_hash = NULL, token_created_at = NULL, last_accessed_at = NULL, updated_at = NOW()
      WHERE user_id = $1
      RETURNING user_id, token_hash, include_earnings, include_watchlists,
                include_dca_reminders, weekly_review_enabled, weekly_review_day,
                weekly_review_time, token_created_at, last_accessed_at`,
    [userId]
  );
  return buildStatus(userId, result.rows[0] || null);
}

async function updateSettings(userId, input) {
  const existing = await getFeedRow(userId);
  const { settings, error } = validateSettingsInput(input, rowToSettings(existing));
  if (error) {
    return { error };
  }

  const result = await db.query(
    `INSERT INTO calendar_feeds (user_id, include_earnings, include_watchlists,
                                 include_dca_reminders, weekly_review_enabled,
                                 weekly_review_day, weekly_review_time, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET include_earnings = EXCLUDED.include_earnings,
           include_watchlists = EXCLUDED.include_watchlists,
           include_dca_reminders = EXCLUDED.include_dca_reminders,
           weekly_review_enabled = EXCLUDED.weekly_review_enabled,
           weekly_review_day = EXCLUDED.weekly_review_day,
           weekly_review_time = EXCLUDED.weekly_review_time,
           updated_at = NOW()
     RETURNING user_id, token_hash, include_earnings, include_watchlists,
               include_dca_reminders, weekly_review_enabled, weekly_review_day,
               weekly_review_time, token_created_at, last_accessed_at`,
    [
      userId,
      settings.includeEarnings,
      settings.includeWatchlists,
      settings.includeDcaReminders,
      settings.weeklyReviewEnabled,
      settings.weeklyReviewDay,
      settings.weeklyReviewTime
    ]
  );
  return { status: await buildStatus(userId, result.rows[0]) };
}

/**
 * Resolve a feed token to its row. Returns null for malformed, unknown or
 * revoked tokens alike.
 */
async function findFeedByToken(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    return null;
  }
  const tokenHash = hashToken(token);
  const result = await db.query(
    `SELECT user_id, token_hash, include_earnings, include_watchlists,
            include_dca_reminders, weekly_review_enabled, weekly_review_day,
            weekly_review_time
       FROM calendar_feeds
      WHERE token_hash = $1`,
    [tokenHash]
  );
  const row = result.rows[0];
  if (!row || typeof row.token_hash !== 'string') {
    return null;
  }
  const expected = Buffer.from(row.token_hash, 'hex');
  const actual = Buffer.from(tokenHash, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return null;
  }
  return row;
}

// Record feed use at most once an hour so polling does not write every time.
async function touchLastAccessed(userId) {
  try {
    await db.query(
      `UPDATE calendar_feeds
          SET last_accessed_at = NOW()
        WHERE user_id = $1
          AND (last_accessed_at IS NULL OR last_accessed_at < NOW() - INTERVAL '1 hour')`,
      [userId]
    );
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to record feed access: ${error.message}`);
  }
}

/**
 * Symbols the user cares about, with why each one is included.
 * @returns {Promise<Map<string, { position: boolean, holding: boolean, watchlists: Array<{id,name}> }>>}
 */
async function collectSymbols(userId, settings) {
  const symbols = new Map();
  const entry = (symbol) => {
    const key = String(symbol || '').trim().toUpperCase();
    if (!key || key.length > 20) return null;
    if (!symbols.has(key)) {
      if (symbols.size >= MAX_SYMBOLS) return null;
      symbols.set(key, { position: false, holding: false, watchlists: [] });
    }
    return symbols.get(key);
  };

  // Open trades: exit_price IS NULL is the canonical open flag. Options map
  // to their underlying, since that is the symbol that reports earnings.
  // The shared WHERE builder applies the same account-reporting exclusions
  // the rest of the app uses.
  const { whereClause, values } = await TradeQueries._buildWhereClause(userId, {});
  const openResult = await db.query(
    `SELECT DISTINCT UPPER(CASE WHEN t.instrument_type = 'option'
                                THEN COALESCE(NULLIF(t.underlying_symbol, ''), t.symbol)
                                ELSE t.symbol END) AS symbol
       FROM trades t
       ${whereClause}
        AND t.exit_price IS NULL
        AND t.symbol IS NOT NULL
        AND t.symbol <> ''
      LIMIT ${MAX_SYMBOLS}`,
    values
  );
  for (const row of openResult.rows) {
    const item = entry(row.symbol);
    if (item) item.position = true;
  }

  const holdingsResult = await db.query(
    `SELECT DISTINCT UPPER(symbol) AS symbol
       FROM investment_holdings
      WHERE user_id = $1 AND total_shares > 0
      LIMIT ${MAX_SYMBOLS}`,
    [userId]
  );
  for (const row of holdingsResult.rows) {
    const item = entry(row.symbol);
    if (item) item.holding = true;
  }

  if (settings.includeWatchlists) {
    const watchlistResult = await db.query(
      `SELECT UPPER(wi.symbol) AS symbol, w.id AS watchlist_id, w.name AS watchlist_name
         FROM watchlist_items wi
         JOIN watchlists w ON w.id = wi.watchlist_id
        WHERE w.user_id = $1
        ORDER BY w.is_default DESC NULLS LAST, w.name, wi.symbol
        LIMIT ${MAX_SYMBOLS * 2}`,
      [userId]
    );
    for (const row of watchlistResult.rows) {
      const item = entry(row.symbol);
      if (item && !item.watchlists.some(w => w.id === row.watchlist_id)) {
        item.watchlists.push({ id: row.watchlist_id, name: row.watchlist_name });
      }
    }
  }

  return symbols;
}

async function getEarningsRows(symbolList, fromDate, toDate) {
  if (symbolList.length === 0) return [];
  const result = await db.query(
    `SELECT symbol,
            to_char(earnings_date, 'YYYY-MM-DD') AS earnings_date,
            session, quarter, fiscal_year, eps_estimate, revenue_estimate, fetched_at
       FROM calendar_feed_earnings
      WHERE symbol = ANY($1::text[])
        AND earnings_date BETWEEN $2::date AND $3::date
      ORDER BY earnings_date, symbol
      LIMIT ${MAX_EARNINGS_EVENTS * 2}`,
    [symbolList, fromDate, toDate]
  );
  return result.rows;
}

function userUidKey(userId) {
  return crypto.createHash('sha256').update(`calendar-feed:${userId}`).digest('hex').slice(0, 16);
}

function formatEstimate(value, { currency = false } = {}) {
  const num = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return null;
  if (!currency) return num.toFixed(2);
  const abs = Math.abs(num);
  if (abs >= 1e9) return `$${(num / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(num / 1e6).toFixed(1)}M`;
  return `$${Math.round(num).toLocaleString('en-US')}`;
}

function buildEarningsEvent(row, reasons, { frontendUrl, uidKey }) {
  const symbol = row.symbol;
  const session = normalizeSession(row.session);
  const labels = session ? SESSION_LABELS[session] : null;
  // Rows stored before quarter/year were range-checked can hold 0 for
  // "unknown"; treat anything outside a real fiscal quarter as unknown.
  const hasQuarter = Number.isInteger(row.quarter) && row.quarter >= 1 && row.quarter <= 4
    && Number.isInteger(row.fiscal_year) && row.fiscal_year >= 1900;

  const why = [];
  if (reasons.position) why.push('open position');
  if (reasons.holding) why.push('investment holding');
  if (reasons.watchlists.length > 0) {
    why.push(`watchlist${reasons.watchlists.length === 1 ? '' : 's'}: ${reasons.watchlists.map(w => w.name).join(', ')}`);
  }

  let url;
  if (reasons.position) {
    url = `${frontendUrl}/trades?symbol=${encodeURIComponent(symbol)}&symbolExact=true`;
  } else if (reasons.holding) {
    url = `${frontendUrl}/investments`;
  } else if (reasons.watchlists.length > 0) {
    url = `${frontendUrl}/watchlists/${encodeURIComponent(reasons.watchlists[0].id)}`;
  } else {
    url = `${frontendUrl}/dashboard`;
  }

  const lines = [labels ? labels.long : 'Time not announced'];
  if (hasQuarter) lines.push(`Quarter: Q${row.quarter} ${row.fiscal_year}`);
  const eps = formatEstimate(row.eps_estimate);
  if (eps) lines.push(`EPS estimate: ${eps}`);
  const revenue = formatEstimate(row.revenue_estimate, { currency: true });
  if (revenue) lines.push(`Revenue estimate: ${revenue}`);
  if (why.length > 0) lines.push(`In your calendar because of: ${why.join('; ')}`);
  lines.push('Report dates come from the market data provider and can change.');
  lines.push('');
  lines.push(`Open in TradeTally: ${url}`);

  // Keyed on the fiscal quarter when known, so a moved report date updates
  // the existing event instead of adding a second one.
  const uidPart = hasQuarter ? `${row.fiscal_year}q${row.quarter}` : row.earnings_date;
  return {
    uid: `earnings-${symbol.toLowerCase()}-${uidPart}-${uidKey}@${UID_DOMAIN}`,
    summary: labels ? `${symbol} earnings (${labels.short})` : `${symbol} earnings`,
    description: lines.join('\n'),
    url,
    categories: ['Earnings'],
    allDay: { date: row.earnings_date }
  };
}

/**
 * Weekly review occurrences between todayLocal and windowEnd (inclusive).
 * Each occurrence is converted from the user's local wall-clock time to UTC
 * on its own date, so the reminder stays at the same local time across DST
 * changes (a UTC RRULE without a VTIMEZONE would drift by an hour).
 */
function buildWeeklyReviewEvents(settings, { timezone, todayLocal, windowEnd, frontendUrl, uidKey }) {
  const events = [];
  const [hours, minutes] = settings.weeklyReviewTime.split(':');
  for (let date = todayLocal; date <= windowEnd; date = addDays(date, 1)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday !== settings.weeklyReviewDay) continue;

    const startIso = localToUTC(`${date}T${hours}:${minutes}:00`, timezone);
    const start = new Date(startIso);
    if (Number.isNaN(start.getTime())) continue;
    const end = new Date(start.getTime() + WEEKLY_REVIEW_DURATION_MINUTES * 60 * 1000);

    const url = `${frontendUrl}/calendar`;
    events.push({
      uid: `weekly-review-${date}-${uidKey}@${UID_DOMAIN}`,
      summary: 'Weekly trading review',
      description: [
        'Look back at the week: review your results, tag your trades and write down what to repeat or change next week.',
        '',
        `Trading calendar: ${url}`,
        `New journal entry: ${frontendUrl}/diary/new`
      ].join('\n'),
      url,
      categories: ['Review'],
      start,
      end,
      transparent: false
    });
  }
  return events;
}

function formatDcaAmount(amount) {
  const num = Number(amount);
  if (amount === null || amount === undefined || !Number.isFinite(num) || num <= 0) return null;
  return Number.isInteger(num)
    ? `$${num.toLocaleString('en-US')}`
    : `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDcaSummary(reminder) {
  const formattedAmount = formatDcaAmount(reminder.amount);
  const symbols = Array.isArray(reminder.symbols) ? reminder.symbols : [];
  const symbolSnippet = symbols.length > 3
    ? `${symbols.slice(0, 3).join(', ')} +${symbols.length - 3}`
    : symbols.join(', ');

  if (formattedAmount && symbolSnippet) {
    return `DCA reminder: ${formattedAmount} (${symbolSnippet})`;
  }
  if (formattedAmount) {
    return `DCA reminder: ${formattedAmount}`;
  }
  if (symbolSnippet) {
    return `DCA reminder: ${symbolSnippet}`;
  }
  return 'DCA reminder';
}

/**
 * Recurring DCA reminder occurrences from next_due_date through windowEnd.
 * Emits all-day events matching the Investments DCA schedule. If the current
 * due date is recently overdue (within DCA_OVERDUE_LOOKBACK_DAYS), keeps that
 * uncompleted date on the calendar and then advances to upcoming dates in
 * [todayLocal, windowEnd] without flooding missed intermediate dates.
 */
function buildDcaReminderEvents(reminder, { todayLocal, windowEnd, frontendUrl, uidKey }) {
  if (!reminder || !reminder.enabled || !reminder.next_due_date) {
    return [];
  }
  const cadence = DCA_CADENCE_LABELS[reminder.cadence] ? reminder.cadence : 'monthly';
  const addPeriod = DcaReminderService._helpers.addOneCadencePeriod;
  const overdueFloor = addDays(todayLocal, -DCA_OVERDUE_LOOKBACK_DAYS);

  const dates = [];
  let date = String(reminder.next_due_date).slice(0, 10);

  if (date < todayLocal) {
    if (date >= overdueFloor) {
      dates.push({ date, overdue: true });
    }
    let guard = 0;
    while (date < todayLocal && guard < 520) {
      date = addPeriod(date, cadence);
      guard += 1;
    }
  }

  while (date <= windowEnd && dates.length < MAX_DCA_EVENTS) {
    dates.push({ date, overdue: false });
    date = addPeriod(date, cadence);
  }

  const url = `${frontendUrl}/investments`;
  const summary = formatDcaSummary(reminder);
  const formattedAmount = formatDcaAmount(reminder.amount);
  const symbols = Array.isArray(reminder.symbols) ? reminder.symbols : [];

  return dates.map(({ date: occurrenceDate, overdue }) => {
    const lines = [`Cadence: ${DCA_CADENCE_LABELS[cadence]}`];
    if (overdue) lines.push('Status: Overdue (mark completed on Investments after logging your purchase)');
    if (formattedAmount) lines.push(`Target amount: ${formattedAmount}`);
    if (symbols.length > 0) lines.push(`Symbols: ${symbols.join(', ')}`);
    if (reminder.notes) lines.push(`Notes: ${reminder.notes}`);
    lines.push('');
    lines.push(`Open in TradeTally: ${url}`);

    return {
      uid: `dca-reminder-${occurrenceDate}-${uidKey}@${UID_DOMAIN}`,
      summary,
      description: lines.join('\n'),
      url,
      categories: ['DCA', 'Investments'],
      allDay: { date: occurrenceDate }
    };
  });
}

/**
 * Render the full .ics document for a feed row.
 */
async function renderFeed(row, { now = new Date() } = {}) {
  const userId = row.user_id;
  const settings = rowToSettings(row);
  const timezone = await getUserTimezone(userId);
  const todayLocal = getDateInTimezone(now, timezone, false) || now.toISOString().slice(0, 10);
  const windowEnd = addDays(todayLocal, EARNINGS_WINDOW_DAYS);
  const frontendUrl = getFrontendBaseUrl();
  const uidKey = userUidKey(userId);

  const events = [];
  const earningsIncluded = settings.includeEarnings && await canIncludeEarnings(userId);

  if (earningsIncluded) {
    const symbols = await collectSymbols(userId, settings);
    const rows = await getEarningsRows([...symbols.keys()], todayLocal, windowEnd);
    const seen = new Set();
    for (const earningsRow of rows) {
      const reasons = symbols.get(earningsRow.symbol);
      if (!reasons) continue;
      const event = buildEarningsEvent(earningsRow, reasons, { frontendUrl, uidKey });
      if (seen.has(event.uid)) continue; // same quarter listed on two dates
      seen.add(event.uid);
      events.push(event);
      if (events.length >= MAX_EARNINGS_EVENTS) break;
    }
  }

  let dcaIncluded = false;
  if (settings.includeDcaReminders) {
    const reminder = await DcaReminderService.getReminder(userId, { referenceDate: todayLocal });
    const dcaEvents = buildDcaReminderEvents(reminder, { todayLocal, windowEnd, frontendUrl, uidKey });
    if (dcaEvents.length > 0) {
      dcaIncluded = true;
      events.push(...dcaEvents);
    }
  }

  if (settings.weeklyReviewEnabled) {
    events.push(...buildWeeklyReviewEvents(settings, { timezone, todayLocal, windowEnd, frontendUrl, uidKey }));
  }

  const parts = [];
  if (earningsIncluded) parts.push('upcoming earnings for your positions');
  if (dcaIncluded) parts.push('your DCA investment reminders');
  if (settings.weeklyReviewEnabled) {
    parts.push(`a weekly review reminder on ${WEEKDAY_NAMES[settings.weeklyReviewDay]}s`);
  }

  return buildCalendar({
    name: 'TradeTally',
    description: parts.length > 0 ? `TradeTally: ${parts.join(' and ')}.` : 'TradeTally calendar feed.',
    refreshInterval: REFRESH_INTERVAL,
    events,
    now
  });
}

module.exports = {
  TOKEN_PATTERN,
  EARNINGS_WINDOW_DAYS,
  MAX_EARNINGS_EVENTS,
  EARNINGS_REQUIRED_TIER,
  DEFAULT_SETTINGS,
  generateToken,
  hashToken,
  buildFeedUrl,
  normalizeSession,
  validateSettingsInput,
  rowToSettings,
  canIncludeEarnings,
  getStatus,
  rotateToken,
  revokeToken,
  updateSettings,
  findFeedByToken,
  touchLastAccessed,
  collectSymbols,
  buildEarningsEvent,
  buildDcaReminderEvents,
  buildWeeklyReviewEvents,
  renderFeed
};
