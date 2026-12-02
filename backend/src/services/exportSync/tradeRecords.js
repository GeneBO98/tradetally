/**
 * Provider-neutral record for one closed trade, built from stored trade
 * fields only (P&L, R-multiple, commission and fees come straight from the
 * trade row; nothing is recomputed here). Money fields are in `currency`,
 * the row's effective stored currency (utils/tradeFx tradeBaseCurrency).
 */

const { getDateInTimezone } = require('../../utils/timezone');
const { tradeBaseCurrency } = require('../../utils/tradeFx');
const { buildTradeUrl } = require('./config');

const NOTES_EXCERPT_LENGTH = 500;

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function notesExcerpt(notes) {
  if (!notes || typeof notes !== 'string') return '';
  const collapsed = notes.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= NOTES_EXCERPT_LENGTH) return collapsed;
  return `${collapsed.slice(0, NOTES_EXCERPT_LENGTH - 1).trimEnd()}…`;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map(tag => String(tag || '').trim()).filter(Boolean))];
}

/**
 * Close date in the user's timezone. trade_date is a DATE column returned as
 * 'YYYY-MM-DD' (config/database type parser), used when exit_time is absent.
 */
function closeDate(trade, timezone) {
  if (trade.exit_time) {
    const local = getDateInTimezone(trade.exit_time, timezone || 'UTC', false);
    if (local) return local;
  }
  if (trade.trade_date) return String(trade.trade_date).slice(0, 10);
  return null;
}

function mapTradeToRecord(trade, { timezone } = {}) {
  return {
    tradeId: String(trade.id),
    date: closeDate(trade, timezone),
    symbol: trade.symbol ? String(trade.symbol) : '',
    side: trade.side ? String(trade.side).toLowerCase() : '',
    quantity: toNumber(trade.quantity),
    entryPrice: toNumber(trade.entry_price),
    exitPrice: toNumber(trade.exit_price),
    pnl: toNumber(trade.pnl),
    commission: toNumber(trade.commission),
    fees: toNumber(trade.fees),
    rMultiple: toNumber(trade.r_value),
    tags: normalizeTags(trade.tags),
    strategy: trade.strategy ? String(trade.strategy) : '',
    notes: notesExcerpt(trade.notes),
    link: buildTradeUrl(trade.id),
    // Amounts are exported as stored. A trade imported without USD
    // conversion keeps its native currency, so each row names its own.
    currency: tradeBaseCurrency(trade),
    sourceVersion: trade.source_version || null
  };
}

module.exports = {
  mapTradeToRecord,
  notesExcerpt,
  NOTES_EXCERPT_LENGTH
};
