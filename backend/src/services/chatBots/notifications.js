// Push messages from TradeTally to linked chats: the daily recap and
// trade-closed alerts. Both are opt-in per link (chat_bot_links settings).

const db = require('../../config/database');
const { fxUsd } = require('../../utils/tradeFx');
const TierService = require('../tierService');
const { subscribe } = require('../../events/domainEvents');
const { isPlatformEnabled, anyEnabled, PLATFORMS } = require('./config');
const linkService = require('./linkService');
const commands = require('./commands');
const telegram = require('./telegram');
const discord = require('./discord');

const ALERT_DEBOUNCE_MS = 5000;
const ALERT_PER_TRADE_MAX = 3;
const ALERT_EVENT_TYPES = ['trade.created', 'trade.updated', 'import.completed', 'broker_sync.completed'];
const DELIVERY_RETRY_DELAY_MS = 1000;
const DELIVERY_RETRY_MAX_DELAY_MS = 5000;
const RECAP_MAX_ATTEMPTS = 3;

function enabledPlatforms() {
  return PLATFORMS.filter(isPlatformEnabled);
}

async function sendToLink(link, result) {
  if (link.platform === 'telegram') {
    await telegram.sendResult(link.external_chat_id || link.external_user_id, result);
  } else {
    await discord.sendDirect(link, result);
  }
}

// 429 means the platform refused the message; a 5xx almost always does too
// (a duplicate is possible but unlikely), so both get one retry. Timeouts and
// network errors may well have delivered: no retry.
function isRetryable(error) {
  return error?.status === 429 || (Number(error?.status) >= 500 && Number(error?.status) <= 599);
}

/**
 * Send a message to a link's private chat. Records a delivery error category
 * when the user has blocked the bot (or Discord refuses the DM) and clears it
 * after a successful send. Returns true on success.
 */
async function deliver(link, result, { retryDelayMs = DELIVERY_RETRY_DELAY_MS } = {}) {
  if (!isPlatformEnabled(link.platform)) return false;
  if (link.platform !== 'telegram' && link.platform !== 'discord') return false;
  try {
    try {
      await sendToLink(link, result);
    } catch (error) {
      if (!isRetryable(error)) throw error;
      const wait = Math.min(Number(error.retryAfterMs) || retryDelayMs, DELIVERY_RETRY_MAX_DELAY_MS);
      await new Promise(resolve => setTimeout(resolve, wait));
      await sendToLink(link, result);
    }
    if (link.delivery_error) await linkService.setDeliveryError(link.id, null);
    return true;
  } catch (error) {
    if (error.blocked) {
      try { await linkService.setDeliveryError(link.id, 'blocked'); } catch (_) { /* best effort */ }
    }
    console.warn(`[CHAT-BOTS] ${link.platform} delivery failed:`, error.message);
    return false;
  }
}

function localClock(now, timezone) {
  const format = (tz) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(now);
    const part = (type) => parts.find(p => p.type === type)?.value;
    return { date: `${part('year')}-${part('month')}-${part('day')}`, time: `${part('hour')}:${part('minute')}` };
  };
  try {
    return format(timezone || 'UTC');
  } catch (_) {
    return format('UTC');
  }
}

/**
 * Daily recap job. Run every few minutes; each link gets at most one recap per
 * local day, sent at or after its recap_time in the user's profile timezone.
 * Days with no closed trades are claimed but not sent.
 */
// Failed recap builds per link and local day, so a broken recap is retried a
// few times on later runs and then given up for the day.
const recapFailures = new Map();

async function runDailyRecaps(now = new Date()) {
  const platforms = enabledPlatforms();
  if (platforms.length === 0) return { skipped: true, sent: 0 };

  const result = await db.query(
    `SELECT l.*, u.timezone
     FROM chat_bot_links l
     JOIN users u ON u.id = l.user_id
     WHERE l.recap_enabled = TRUE
       AND l.platform = ANY($1::text[])
       AND COALESCE(u.is_active, TRUE) = TRUE`,
    [platforms]
  );

  let sent = 0;
  let claimed = 0;
  for (const link of result.rows) {
    let clock = null;
    let isClaimed = false;
    try {
      clock = localClock(now, link.timezone);
      const recapTime = String(link.recap_time || '16:15').slice(0, 5);
      if (clock.time < recapTime) continue;
      const claim = await db.query(
        `UPDATE chat_bot_links SET last_recap_date = $2::date
         WHERE id = $1 AND recap_enabled = TRUE
           AND (last_recap_date IS NULL OR last_recap_date < $2::date)
         RETURNING id`,
        [link.id, clock.date]
      );
      if (claim.rows.length === 0) continue;
      isClaimed = true;
      claimed += 1;
      const message = await commands.recapMessage(link.user_id, now);
      isClaimed = false; // nothing below can lose the recap before a send
      if (!message) continue;
      if (await deliver(link, message)) sent += 1;
    } catch (error) {
      console.error('[CHAT-BOTS] Recap failed for a link:', error.message);
      if (isClaimed) await releaseRecapClaim(link, clock.date);
    }
  }

  try {
    await linkService.pruneExpired();
  } catch (error) {
    console.warn('[CHAT-BOTS] Prune failed:', error.message);
  }
  return { skipped: false, candidates: result.rows.length, claimed, sent };
}

// Building the recap failed before anything was sent: give the day back so a
// later run retries, up to RECAP_MAX_ATTEMPTS per link and day.
async function releaseRecapClaim(link, date) {
  const key = `${link.id}:${date}`;
  const failures = (recapFailures.get(key) || 0) + 1;
  if (recapFailures.size > 10000) recapFailures.clear();
  recapFailures.set(key, failures);
  if (failures >= RECAP_MAX_ATTEMPTS) return;
  try {
    await db.query(
      `UPDATE chat_bot_links SET last_recap_date = $3::date
       WHERE id = $1 AND last_recap_date = $2::date`,
      [link.id, date, link.last_recap_date || null]
    );
  } catch (error) {
    console.warn('[CHAT-BOTS] Could not release recap claim:', error.message);
  }
}

/**
 * Trade-closed alerts for one user. Claims each newly closed trade (exit in
 * the last 24 h, created or changed after alerts were enabled) per link
 * before sending, so concurrent events never alert twice. More than three
 * trades at once (imports, broker sync) become one summary message.
 */
async function processUserTradeAlerts(userId) {
  const platforms = enabledPlatforms();
  if (!userId || platforms.length === 0) return { sent: 0 };

  const links = (await db.query(
    `SELECT l.* FROM chat_bot_links l
     JOIN users u ON u.id = l.user_id
     WHERE l.user_id = $1 AND l.trade_alerts_enabled = TRUE AND l.platform = ANY($2::text[])
       AND COALESCE(u.is_active, TRUE) = TRUE`,
    [userId, platforms]
  )).rows;
  if (links.length === 0) return { sent: 0 };
  // Trade-closed alerts are Pro, like outbound trade webhooks.
  if (!(await TierService.isProUser(userId))) return { sent: 0 };

  let sent = 0;
  const ctx = await commands.userContext(userId);
  for (const link of links) {
    const candidates = (await db.query(
      // P&L normalized to USD per row (trades can be stored in their
      // original currency); formatMoney converts USD to the display currency.
      // No LIMIT: the summary must count every trade closed in the window.
      `SELECT t.id, t.symbol, t.side, ${fxUsd('pnl')} AS pnl
       FROM trades t
       WHERE t.user_id = $1
         AND t.exit_price IS NOT NULL
         AND t.exit_time >= NOW() - INTERVAL '24 hours'
         AND GREATEST(t.created_at, t.updated_at) >= COALESCE($2::timestamptz, NOW())
         AND NOT EXISTS (
           SELECT 1 FROM chat_bot_trade_notifications n
           WHERE n.link_id = $3 AND n.trade_id = t.id
         )
       ORDER BY t.exit_time DESC`,
      [userId, link.trade_alerts_enabled_at, link.id]
    )).rows;
    if (candidates.length === 0) continue;

    const claimedIds = new Set((await db.query(
      `INSERT INTO chat_bot_trade_notifications (link_id, trade_id)
       SELECT $1, unnest($2::uuid[])
       ON CONFLICT DO NOTHING
       RETURNING trade_id`,
      [link.id, candidates.map(t => t.id)]
    )).rows.map(r => String(r.trade_id)));
    const trades = candidates.filter(t => claimedIds.has(String(t.id)));
    if (trades.length === 0) continue;

    if (trades.length <= ALERT_PER_TRADE_MAX) {
      for (const trade of trades) {
        const text = `Trade closed: ${String(trade.symbol || '').toUpperCase()} ${String(trade.side || '').toLowerCase()} ${commands.formatMoney(trade.pnl, ctx)}`;
        if (await deliver(link, { text })) sent += 1;
      }
    } else {
      const net = trades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
      const won = trades.filter(t => Number(t.pnl) > 0).length;
      const lost = trades.filter(t => Number(t.pnl) < 0).length;
      const text = `${trades.length} trades closed: net ${commands.formatMoney(net, ctx)} (${won} won, ${lost} lost). Send /pnl for today's summary.`;
      if (await deliver(link, { text })) sent += 1;
    }
  }
  return { sent };
}

// Same lookup as webhookService: the CSV import.completed event carries the
// user only in its payload.
function eventUserId(event) {
  return event?.metadata?.userId || event?.payload?.userId || event?.payload?.user_id || null;
}

const pending = new Map();
let unsubscribers = [];

function scheduleUser(userId) {
  if (!userId || pending.has(userId)) return;
  const timer = setTimeout(() => {
    pending.delete(userId);
    processUserTradeAlerts(userId).catch(error => {
      console.error('[CHAT-BOTS] Trade alert failed:', error.message);
    });
  }, ALERT_DEBOUNCE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  pending.set(userId, timer);
}

/**
 * Subscribe to trade/import/broker-sync domain events. Idempotent; a no-op
 * when neither bot is configured.
 */
function startEventBridge() {
  if (unsubscribers.length > 0) return true;
  if (!anyEnabled()) {
    console.log('[CHAT-BOTS] No bot configured; trade alert bridge not started');
    return false;
  }
  unsubscribers = ALERT_EVENT_TYPES.map(type => subscribe(type, (event) => {
    scheduleUser(eventUserId(event));
  }));
  console.log('[CHAT-BOTS] Trade alert bridge started');
  return true;
}

function stopEventBridge() {
  unsubscribers.forEach(unsubscribe => {
    try { unsubscribe(); } catch (_) { /* ignore */ }
  });
  unsubscribers = [];
  for (const timer of pending.values()) clearTimeout(timer);
  pending.clear();
}

module.exports = {
  deliver,
  runDailyRecaps,
  processUserTradeAlerts,
  startEventBridge,
  stopEventBridge,
  localClock,
  eventUserId,
  ALERT_EVENT_TYPES
};
