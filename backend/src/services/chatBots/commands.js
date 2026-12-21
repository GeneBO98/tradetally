// Platform-neutral bot commands. Every command runs for exactly one linked
// TradeTally user (link.user_id); adapters resolve the link from the verified
// sender before calling in, and never call in for unlinked senders.
//
// Results are { text, image?: { buffer, filename }, public?: boolean }.
// Text is plain (no markup): adapters escape it for their platform.

const db = require('../../config/database');
const TradeQueries = require('../tradeQueries');
const Trade = require('../../models/Trade');
const { profitFactorText } = require('../../utils/profitFactor');
const { renderTradeCardPng } = require('../shareCardImageService');
const { getUserTimezone, getDateInTimezone, getDayOfWeekInTimezone } = require('../../utils/timezone');
const { resolveDisplayCurrency, getRatesToDisplay } = require('../../utils/displayCurrency');
const { tradeBaseCurrency, getUsdRateMap } = require('../../utils/tradeFx');
const linkService = require('./linkService');
const { appUrl } = require('./config');

const NOTE_MAX_LENGTH = 2000;
const UNLINKED_TEXT = 'This chat is no longer linked to TradeTally. You can reconnect from Integrations at any time.';
const PERIODS = ['today', 'week', 'month'];

function helpText(platform) {
  const card = platform === 'discord'
    ? '/card - your most recent closed trade today as a share card (only you see it; add share:True to post it in the channel)'
    : '/card - your most recent closed trade today as a share card';
  return [
    'TradeTally commands',
    '/pnl [today|week|month] - P&L summary',
    '/trades - your last 5 closed trades',
    '/note <text> - add to today\'s journal entry',
    card,
    '/unlink - disconnect this chat from TradeTally',
    '/help - this list',
    '',
    `Recap and alert settings: ${appUrl()}/integrations`
  ].join('\n');
}

function notLinkedText(platform) {
  const how = platform === 'discord'
    ? 'In TradeTally, open Integrations, choose Connect Discord, then run /link with the code shown.'
    : 'In TradeTally, open Integrations and choose Connect Telegram.';
  return `This chat is not linked to a TradeTally account. ${how}\n${appUrl()}/integrations`;
}

async function userContext(userId) {
  const timezone = await getUserTimezone(userId);
  const currency = await resolveDisplayCurrency(userId);
  let rate = 1;
  let effectiveCurrency = 'USD';
  if (currency !== 'USD') {
    const rates = await getRatesToDisplay(['USD'], currency);
    if (rates.USD) {
      rate = rates.USD;
      effectiveCurrency = currency;
    }
  }
  return { timezone, currency: effectiveCurrency, rate };
}

function formatMoney(usdValue, ctx, { signed = true } = {}) {
  const value = (Number(usdValue) || 0) * ctx.rate;
  let formatted;
  try {
    formatted = new Intl.NumberFormat('en-US', { style: 'currency', currency: ctx.currency }).format(Math.abs(value));
  } catch (_) {
    formatted = `${Math.abs(value).toFixed(2)} ${ctx.currency}`;
  }
  if (!signed) return value < 0 ? `-${formatted}` : formatted;
  return `${value < 0 ? '-' : '+'}${formatted}`;
}

function shiftDate(dateString, days) {
  const d = new Date(`${dateString}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function periodRange(period, timezone, now = new Date()) {
  const today = getDateInTimezone(now, timezone || 'UTC', false);
  if (period === 'week') {
    const weekday = getDayOfWeekInTimezone(now, timezone || 'UTC');
    return { startDate: shiftDate(today, -((weekday + 6) % 7)), endDate: today, label: 'this week' };
  }
  if (period === 'month') {
    return { startDate: `${today.slice(0, 7)}-01`, endDate: today, label: 'this month' };
  }
  return { startDate: today, endDate: today, label: 'today' };
}

// Trade rows can hold amounts in their original currency (utils/tradeFx).
// Returns each row's P&L in USD, the base formatMoney converts from.
async function pnlInUsd(rows) {
  const usdRates = rows.some(row => tradeBaseCurrency(row) !== 'USD') ? await getUsdRateMap() : null;
  return rows.map((row) => {
    const pnl = Number(row.pnl) || 0;
    const base = tradeBaseCurrency(row);
    const perUsd = Number(usdRates?.[base]);
    if (base === 'USD' || !Number.isFinite(perUsd) || perUsd <= 0) return pnl;
    return pnl / perUsd;
  });
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function formatLocalDate(value, timezone) {
  if (!value) return '';
  // A DATE column (trade_date) arrives as YYYY-MM-DD: a calendar day, not an
  // instant, so it must not be shifted into the user's timezone.
  if (typeof value === 'string' && DATE_ONLY.test(value)) {
    return new Date(`${value}T12:00:00.000Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  try {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: timezone || 'UTC' });
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

async function pnlSummary(userId, period = 'today', now = new Date()) {
  const ctx = await userContext(userId);
  const range = periodRange(period, ctx.timezone, now);
  const analytics = await TradeQueries.getAnalytics(userId, { startDate: range.startDate, endDate: range.endDate });
  const s = analytics?.summary || {};
  const total = Number(s.totalTrades) || 0;
  return { ctx, range, summary: s, totalTrades: total };
}

function renderPnl({ ctx, range, summary, totalTrades }) {
  if (totalTrades === 0) {
    return `No closed trades ${range.label}.`;
  }
  const lines = [
    `P&L ${range.label}: ${formatMoney(summary.totalPnL, ctx)}`,
    `${totalTrades} trade${totalTrades === 1 ? '' : 's'} - ${Number(summary.winningTrades) || 0} won, ${Number(summary.losingTrades) || 0} lost - win rate ${(Number(summary.winRate) || 0).toFixed(1)}%`
  ];
  if (Number(summary.profitFactor) > 0) lines.push(`Profit factor ${profitFactorText(summary.profitFactor)}`);
  if (totalTrades > 1) {
    lines.push(`Best ${formatMoney(summary.bestTrade, ctx)} - worst ${formatMoney(summary.worstTrade, ctx)}`);
  }
  if (Number(summary.totalCosts) > 0) lines.push(`Fees and commissions ${formatMoney(summary.totalCosts, ctx, { signed: false })}`);
  return lines.join('\n');
}

async function pnlCommand(link, args) {
  const requested = String(args || '').trim().toLowerCase() || 'today';
  if (!PERIODS.includes(requested)) {
    return { text: 'Usage: /pnl [today|week|month]' };
  }
  const result = await pnlSummary(link.user_id, requested);
  return { text: renderPnl(result) };
}

async function tradesCommand(link) {
  const ctx = await userContext(link.user_id);
  const trades = await TradeQueries.findByUser(link.user_id, { status: 'closed', limit: 5 });
  if (!trades || trades.length === 0) return { text: 'No closed trades yet.' };
  const pnls = await pnlInUsd(trades);
  const lines = ['Last closed trades'];
  trades.forEach((trade, index) => {
    const symbol = String(trade.symbol || '').toUpperCase();
    const side = String(trade.side || '').toLowerCase();
    const when = formatLocalDate(trade.exit_time || trade.trade_date, ctx.timezone);
    lines.push(`${symbol} ${side} ${formatMoney(pnls[index], ctx)}${when ? ` - ${when}` : ''}`);
  });
  return { text: lines.join('\n') };
}

async function noteCommand(link, args, platform) {
  const note = String(args || '').replace(/\r\n?/g, '\n').trim();
  if (!note) return { text: 'Usage: /note <text>' };
  if (note.length > NOTE_MAX_LENGTH) return { text: `Notes are limited to ${NOTE_MAX_LENGTH} characters.` };
  // Today in the user's timezone, as Diary.findTodaysEntry / Diary.create
  // compute it. Looked up before the transaction so no second connection is
  // needed while it holds one.
  const today = getDateInTimezone(new Date(), (await getUserTimezone(link.user_id)) || 'UTC', false);
  // Read-modify-write of today's entry, serialized per user so two quick
  // notes (or Telegram and Discord at once) neither overwrite each other nor
  // create two entries. Every statement runs on the transaction's own
  // connection: the Diary model would check out a second one per call, which
  // can exhaust the pool while notes wait on this lock. The SQL mirrors
  // Diary.findAllByDate (newest diary entry of the day), Diary.update and
  // Diary.create.
  await db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-bot-note:${link.user_id}`]);
    const existing = (await client.query(
      `SELECT id, content FROM diary_entries
       WHERE user_id = $1 AND DATE(entry_date) = $2 AND entry_type = 'diary'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [link.user_id, today]
    )).rows[0];
    if (existing) {
      const content = existing.content ? `${existing.content.replace(/\s+$/, '')}\n\n${note}` : note;
      await client.query(
        `UPDATE diary_entries SET content = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND user_id = $3`,
        [content, existing.id, link.user_id]
      );
    } else {
      await client.query(
        `INSERT INTO diary_entries (
           user_id, entry_date, title, content, tags, entry_type,
           market_bias, key_levels, watchlist, linked_trades, followed_plan, lessons_learned
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [link.user_id, today, null, note, [], 'diary', null, null, [], [], null, null]
      );
    }
  });
  const source = platform === 'discord' ? 'Discord' : 'Telegram';
  return { text: `Added to today's journal (from ${source}).` };
}

async function cardCommand(link, args) {
  const ctx = await userContext(link.user_id);
  const today = periodRange('today', ctx.timezone).startDate;
  // Latest exit today in the user's timezone (the same exit-date test
  // getAnalytics uses for /pnl). TradeQueries.findByUser orders by entry time.
  const rows = (await db.query(
    `SELECT t.id FROM trades t
     WHERE t.user_id = $1 AND t.exit_price IS NOT NULL
       AND (
         (t.exit_time IS NOT NULL AND (t.exit_time AT TIME ZONE $2)::date = $3::date)
         OR (t.exit_time IS NULL AND t.trade_date = $3::date)
       )
     ORDER BY t.exit_time DESC NULLS LAST, t.entry_time DESC NULLS LAST, t.id DESC
     LIMIT 1`,
    [link.user_id, ctx.timezone || 'UTC', today]
  )).rows;
  if (!rows || rows.length === 0) return { text: 'No closed trades today, so there is no card to share yet.' };
  const trade = await Trade.findById(rows[0].id, link.user_id);
  if (!trade || String(trade.user_id) !== String(link.user_id)) return { text: 'No closed trades today, so there is no card to share yet.' };
  const buffer = await renderTradeCardPng(trade);
  const symbol = String(trade.symbol || 'trade').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'trade';
  const share = args === 'share';
  const side = String(trade.side || '').toLowerCase();
  const [pnl] = share ? [0] : await pnlInUsd([trade]);
  return {
    // A shared card goes to a channel: keep the caption to what the card
    // itself shows (no dollar P&L).
    text: share ? `${symbol} ${side}` : `${symbol} ${side} - ${formatMoney(pnl, ctx)}`,
    image: { buffer, filename: `tradetally-${symbol.toLowerCase()}.png` },
    public: share
  };
}

async function unlinkCommand(link, platform) {
  await linkService.unlinkExternal(platform, link.external_user_id);
  return { text: UNLINKED_TEXT };
}

/**
 * Run a command for a linked user.
 * @param {object} link chat_bot_links row resolved from the verified sender
 * @param {string} command command name without slash
 * @param {string} args remaining text
 * @param {'telegram'|'discord'} platform
 */
async function executeCommand(link, command, args, platform) {
  if (!link || !link.user_id) return { text: notLinkedText(platform) };
  switch (command) {
    case 'help':
    case 'start':
      return { text: helpText(platform) };
    case 'pnl':
      return pnlCommand(link, args);
    case 'trades':
      return tradesCommand(link);
    case 'note':
      return noteCommand(link, args, platform);
    case 'card':
      return cardCommand(link, String(args || '').trim().toLowerCase());
    case 'unlink':
      return unlinkCommand(link, platform);
    default:
      return { text: `Unknown command. ${helpText(platform)}` };
  }
}

async function recapMessage(userId, now = new Date()) {
  const result = await pnlSummary(userId, 'today', now);
  if (result.totalTrades === 0) return null;
  return {
    text: `Daily recap\n${renderPnl(result)}\n\nReply /note <text> to add to today's journal.`
  };
}

module.exports = {
  executeCommand,
  helpText,
  notLinkedText,
  recapMessage,
  formatMoney,
  periodRange,
  userContext,
  NOTE_MAX_LENGTH,
  UNLINKED_TEXT
};
