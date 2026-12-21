const { isBuyAction, isSellAction, normalizeAction } = require('../services/pnlEngine');

function toEpochSeconds(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === 'number') return Math.floor(value > 1e12 ? value / 1000 : value);
  const str = String(value).trim();
  if (!str) return null;
  // Executions were normalized to UTC (migration 134) but many stored strings
  // carry no offset suffix; Node would parse those as server-local, so pin
  // offsetless strings to UTC explicitly.
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(str);
  const isoish = str.replace(' ', 'T');
  const ms = Date.parse(hasOffset ? isoish : `${isoish}Z`);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function parseExecutions(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalize a trade's executions to chronological signed fills:
 *   { time (epoch s UTC), price, quantity (positive), action ('buy'|'sell') }
 *
 * Handles the two stored execution shapes (raw broker fills with
 * action/datetime, and grouped round-trip records carrying entry/exit pairs)
 * and falls back to synthesizing entry/exit fills from the trade record.
 */
function normalizeFills(trade, synthesize = true) {
  const executions = parseExecutions(trade.executions);
  const side = trade.side === 'short' ? 'short' : 'long';
  const fills = [];

  const grouped = executions.length > 0 && executions.every((e) =>
    e && (e.entry_price !== undefined || e.entryPrice !== undefined)
  );

  if (grouped) {
    for (const exec of executions) {
      const quantity = Math.abs(asNumber(exec.quantity) ?? 0);
      if (!quantity) continue;
      const entryTime = toEpochSeconds(exec.entry_time ?? exec.entryTime);
      const entryPrice = asNumber(exec.entry_price ?? exec.entryPrice);
      if (entryTime && entryPrice !== null) {
        fills.push({ time: entryTime, price: entryPrice, quantity, action: side === 'short' ? 'sell' : 'buy' });
      }
      const exitTime = toEpochSeconds(exec.exit_time ?? exec.exitTime);
      const exitPrice = asNumber(exec.exit_price ?? exec.exitPrice);
      if (exitTime && exitPrice !== null) {
        fills.push({ time: exitTime, price: exitPrice, quantity, action: side === 'short' ? 'buy' : 'sell' });
      }
    }
  } else {
    for (const exec of executions) {
      const quantity = Math.abs(asNumber(exec.quantity) ?? 0);
      const price = asNumber(exec.price);
      const time = toEpochSeconds(exec.datetime ?? exec.time);
      if (!quantity || price === null || !time) continue;
      const action = normalizeAction(exec.action || exec.side || '');
      if (isBuyAction(action) || action === 'cover') {
        fills.push({ time, price, quantity, action: 'buy' });
      } else if (isSellAction(action)) {
        fills.push({ time, price, quantity, action: 'sell' });
      }
    }
  }

  if (synthesize && fills.length === 0) {
    const quantity = Math.abs(asNumber(trade.quantity) ?? 0);
    const entryTime = toEpochSeconds(trade.entry_time || trade.trade_date);
    const entryPrice = asNumber(trade.entry_price);
    if (quantity && entryTime && entryPrice !== null) {
      fills.push({ time: entryTime, price: entryPrice, quantity, action: side === 'short' ? 'sell' : 'buy' });
    }
    const exitTime = toEpochSeconds(trade.exit_time);
    const exitPrice = asNumber(trade.exit_price);
    if (quantity && exitTime && exitPrice !== null) {
      fills.push({ time: exitTime, price: exitPrice, quantity, action: side === 'short' ? 'buy' : 'sell' });
    }
  }

  fills.sort((a, b) => a.time - b.time);
  return fills;
}

module.exports = { normalizeFills, toEpochSeconds, asNumber, parseExecutions };
