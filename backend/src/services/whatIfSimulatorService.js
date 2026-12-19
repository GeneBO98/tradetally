const db = require('../config/database');
const TradeQueries = require('./tradeQueries');
const { getUserTimezone } = require('../utils/timezone');
const { fxUsd } = require('../utils/tradeFx');
const { tradeDaySql, getReportTimezone } = require('../utils/tradeDay');
const { reportingAccountSql } = require('../utils/reportingAccounts');

const REVENGE_WINDOW_MS = 30 * 60 * 1000;
const OVERSIZED_LOSS_MULTIPLIER = 1.5;

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function formatHourLabel(hour) {
  const normalized = ((Number(hour) % 24) + 24) % 24;
  const suffix = normalized >= 12 ? 'PM' : 'AM';
  const twelve = normalized % 12 === 0 ? 12 : normalized % 12;
  return `${twelve}:00 ${suffix}`;
}

function createHourFormatter(timezone) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
      timeZone: timezone || 'UTC'
    });
  } catch (_) {
    return null;
  }
}

function extractLocalHour(timestamp, formatter) {
  if (!timestamp) return null;
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  if (formatter) {
    try {
      const parts = formatter.formatToParts(date);
      const hourPart = parts.find(p => p.type === 'hour');
      if (hourPart) {
        const parsed = parseInt(hourPart.value, 10);
        if (Number.isFinite(parsed)) return parsed % 24;
      }
    } catch (_) {
      // fall back to UTC below
    }
  }
  return date.getUTCHours();
}

function formatDateKey(row) {
  if (row.trade_date instanceof Date && !Number.isNaN(row.trade_date.getTime())) {
    // pg returns DATE columns as local-midnight Date instances; read local Y-M-D
    const y = row.trade_date.getFullYear();
    const m = String(row.trade_date.getMonth() + 1).padStart(2, '0');
    const d = String(row.trade_date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof row.trade_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.trade_date)) {
    return row.trade_date.slice(0, 10);
  }
  const fallback = row.exit_time || row.entry_time;
  if (fallback) {
    const d = fallback instanceof Date ? fallback : new Date(fallback);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  return '';
}

function summarizeTrades(items) {
  let totalPnl = 0;
  let winCount = 0;
  let lossCount = 0;
  let grossProfit = 0;
  let grossLoss = 0;

  for (const item of items) {
    const pnl = item.pnl;
    totalPnl += pnl;
    if (pnl > 0) {
      winCount += 1;
      grossProfit += pnl;
    } else if (pnl < 0) {
      lossCount += 1;
      grossLoss += Math.abs(pnl);
    }
  }

  const tradeCount = items.length;
  const winRate = tradeCount > 0 ? round2((winCount / tradeCount) * 100) : 0;
  const profitFactor = grossLoss > 0
    ? round2(grossProfit / grossLoss)
    : (grossProfit > 0 ? null : 0);

  return {
    tradeCount,
    totalPnl: round2(totalPnl),
    winCount,
    lossCount,
    winRate,
    profitFactor
  };
}

/**
 * Find whether any *other* losing trade closed within [entryMs - windowMs, entryMs].
 * Works accurately even when positions overlap in time.
 */
function hasRecentPriorLoss(sortedLossExits, entryMs, selfIdx, windowMs) {
  if (sortedLossExits.length === 0 || entryMs === null) return false;
  // Binary search for the rightmost loss exit with exitMs <= entryMs
  let lo = 0;
  let hi = sortedLossExits.length - 1;
  let pos = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedLossExits[mid].exitMs <= entryMs) {
      pos = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (pos >= 0 && (entryMs - sortedLossExits[pos].exitMs) <= windowMs) {
    if (sortedLossExits[pos].idx !== selfIdx) {
      return true;
    }
    pos -= 1;
  }
  return false;
}

/**
 * Pure deterministic classifier & counterfactual builder.
 * Expects closed, non-sample trade rows ordered chronologically.
 */
function analyzeTrades(rows, timezone = 'UTC') {
  const hourFormatter = createHourFormatter(timezone);
  const normalized = (rows || [])
    .map(row => {
      const pnl = Number(row.pnl);
      if (!Number.isFinite(pnl)) return null;
      const entryMs = row.entry_time ? new Date(row.entry_time).getTime() : null;
      const exitMs = row.exit_time ? new Date(row.exit_time).getTime() : null;
      return {
        date: formatDateKey(row),
        symbol: String(row.symbol || '').trim().toUpperCase(),
        pnl,
        entryMs: Number.isFinite(entryMs) ? entryMs : null,
        exitMs: Number.isFinite(exitMs) ? exitMs : null,
        entryHour: extractLocalHour(row.entry_time, hourFormatter),
        flags: []
      };
    })
    .filter(Boolean);

  const actual = summarizeTrades(normalized);

  if (normalized.length === 0) {
    return {
      actual,
      scenarios: [],
      maxRecoverablePnl: 0,
      behavioralRecoverablePnl: 0
    };
  }

  // 1. Average win baseline for oversized loss detection
  const wins = normalized.filter(t => t.pnl > 0);
  const avgWin = wins.length >= 2
    ? wins.reduce((sum, t) => sum + t.pnl, 0) / wins.length
    : 0;
  const oversizedThreshold = avgWin > 0 ? avgWin * OVERSIZED_LOSS_MULTIPLIER : null;

  // 2. Worst symbol (net losing symbol with >= 2 trades)
  const symbolTotals = new Map();
  for (const t of normalized) {
    if (!t.symbol) continue;
    const existing = symbolTotals.get(t.symbol) || { totalPnl: 0, count: 0 };
    existing.totalPnl += t.pnl;
    existing.count += 1;
    symbolTotals.set(t.symbol, existing);
  }
  let worstSymbol = null;
  for (const [symbol, stats] of symbolTotals.entries()) {
    if (stats.count >= 2 && stats.totalPnl < 0) {
      if (!worstSymbol || stats.totalPnl < worstSymbol.totalPnl) {
        worstSymbol = { symbol, ...stats };
      }
    }
  }

  // 3. Worst entry hour (net losing hour in user's timezone with >= 2 trades)
  const hourTotals = new Map();
  for (const t of normalized) {
    if (t.entryHour === null) continue;
    const existing = hourTotals.get(t.entryHour) || { totalPnl: 0, count: 0 };
    existing.totalPnl += t.pnl;
    existing.count += 1;
    hourTotals.set(t.entryHour, existing);
  }
  let worstHour = null;
  for (const [hour, stats] of hourTotals.entries()) {
    if (stats.count >= 2 && stats.totalPnl < 0) {
      if (!worstHour || stats.totalPnl < worstHour.totalPnl) {
        worstHour = { hour, ...stats };
      }
    }
  }

  // 4. Pre-index all losing trade exits sorted ascending so overlapping
  //    positions never mask an earlier loss exit.
  const sortedLossExits = [];
  for (let i = 0; i < normalized.length; i++) {
    const t = normalized[i];
    if (t.pnl < 0 && t.exitMs !== null) {
      sortedLossExits.push({ exitMs: t.exitMs, idx: i });
    }
  }
  sortedLossExits.sort((a, b) => a.exitMs - b.exitMs);

  // 5. Tag each trade with applicable rule flags.
  //    Cooling-off rule ("revenge") applies to ALL trades (wins and losses)
  //    entered within 30 minutes of a prior loss so the simulation reports
  //    the true net effect without hindsight bias.
  let revengeCount = 0;
  let revengeNetPnl = 0;
  let oversizedCount = 0;
  let oversizedPnl = 0;

  for (let i = 0; i < normalized.length; i++) {
    const t = normalized[i];

    if (hasRecentPriorLoss(sortedLossExits, t.entryMs, i, REVENGE_WINDOW_MS)) {
      t.flags.push('revenge');
      revengeCount += 1;
      revengeNetPnl += t.pnl;
    }

    if (oversizedThreshold !== null && t.pnl < 0 && Math.abs(t.pnl) > oversizedThreshold) {
      t.flags.push('oversized_loss');
      oversizedCount += 1;
      oversizedPnl += t.pnl;
    }

    if (worstSymbol && t.symbol === worstSymbol.symbol) {
      t.flags.push('worst_symbol');
    }

    if (worstHour && t.entryHour === worstHour.hour) {
      t.flags.push('worst_hour');
    }
  }

  // If net post-loss re-entries were profitable/flat overall, do not flag
  // them as a leak scenario and strip the flag so toggles stay aligned.
  if (revengeNetPnl >= 0 && revengeCount > 0) {
    for (const t of normalized) {
      const idx = t.flags.indexOf('revenge');
      if (idx !== -1) t.flags.splice(idx, 1);
    }
    revengeCount = 0;
    revengeNetPnl = 0;
  }

  const scenarios = [];
  if (revengeCount > 0 && revengeNetPnl < 0) {
    scenarios.push({
      key: 'revenge',
      label: 'Post-loss re-entries',
      shortLabel: 'Cooling-off rule',
      detail: 'All trades (wins & losses) entered within 30 min of a prior loss',
      tradeCount: revengeCount,
      recoverablePnl: round2(Math.abs(revengeNetPnl))
    });
  }

  if (oversizedCount > 0 && oversizedPnl < 0) {
    scenarios.push({
      key: 'oversized_loss',
      label: 'Oversized losses',
      shortLabel: 'Tail losses',
      detail: `Historical gross losses exceeding 1.5x your avg win ($${Math.round(avgWin).toLocaleString('en-US')})`,
      tradeCount: oversizedCount,
      recoverablePnl: round2(Math.abs(oversizedPnl))
    });
  }

  if (worstSymbol) {
    scenarios.push({
      key: 'worst_symbol',
      label: `Skip ${worstSymbol.symbol}`,
      shortLabel: `Skip ${worstSymbol.symbol}`,
      detail: `Net result on your most expensive ticker (${worstSymbol.count} trades)`,
      tradeCount: worstSymbol.count,
      recoverablePnl: round2(Math.abs(worstSymbol.totalPnl))
    });
  }

  if (worstHour) {
    const hourLabel = formatHourLabel(worstHour.hour);
    scenarios.push({
      key: 'worst_hour',
      label: `Skip ${hourLabel} hour`,
      shortLabel: `Skip ${hourLabel}`,
      detail: `Net result in your weakest entry hour (${worstHour.count} trades)`,
      tradeCount: worstHour.count,
      recoverablePnl: round2(Math.abs(worstHour.totalPnl))
    });
  }

  scenarios.sort((a, b) => b.recoverablePnl - a.recoverablePnl);

  // Best recoverable upside across all-off combination and individual scenarios
  const remainingAllOff = normalized.filter(t => t.flags.length === 0);
  const simulatedAllOffTotal = remainingAllOff.reduce((sum, t) => sum + t.pnl, 0);
  const allOffDelta = simulatedAllOffTotal - actual.totalPnl;
  const bestSingleScenario = scenarios.length > 0 ? scenarios[0].recoverablePnl : 0;
  const maxRecoverablePnl = round2(Math.max(0, allOffDelta, bestSingleScenario));

  // Ex-ante behavioral recoverable P&L: strictly the net effect of the
  // post-loss cooling-off rule (both wins and losses entered within 30 min of
  // a prior loss), excluding hindsight-selected scenarios (oversized_loss,
  // worst_symbol, worst_hour).
  const revengeScenario = scenarios.find(s => s.key === 'revenge');
  const behavioralRecoverablePnl = revengeScenario ? round2(Math.max(0, revengeScenario.recoverablePnl)) : 0;

  return {
    actual,
    scenarios,
    maxRecoverablePnl,
    behavioralRecoverablePnl
  };
}

class WhatIfSimulatorService {
  // Closed trades in exit order. Date ranges match the trade's final exit day
  // in the user's timezone (the Dashboard rule), and each row carries that
  // day as `trade_day` for callers that group by day (Monte Carlo, prop
  // challenge simulator).
  static async fetchRealClosedTrades(userId, filters = {}) {
    const timezone = await getReportTimezone(userId);

    if (filters.tradeDateOnly) {
      const values = [userId, timezone];
      const tradeDay = tradeDaySql('t', '$2');
      let whereClause = `WHERE t.user_id = $1`;
      let paramIdx = 3;
      if (filters.startDate) {
        whereClause += ` AND ${tradeDay} >= $${paramIdx}::date`;
        values.push(filters.startDate);
        paramIdx += 1;
      }
      if (filters.endDate) {
        whereClause += ` AND ${tradeDay} <= $${paramIdx}::date`;
        values.push(filters.endDate);
        paramIdx += 1;
      }
      const query = `
        SELECT
          t.id,
          t.symbol,
          t.trade_date,
          ${tradeDay}::text AS trade_day,
          t.entry_time,
          t.exit_time,
          ${fxUsd('pnl', 't')} AS pnl
        FROM trades t
        ${whereClause}
          AND t.exit_price IS NOT NULL
          AND t.pnl IS NOT NULL
          AND NOT COALESCE('sample' = ANY(t.tags), false)
          AND ${reportingAccountSql('t')}
        ORDER BY COALESCE(t.exit_time, t.entry_time, t.trade_date::timestamptz) ASC, t.id ASC
      `;
      const result = await db.query(query, values);
      return result.rows;
    }

    const { whereClause, values, needsSectorOuterJoin } = await TradeQueries._buildWhereClause(userId, filters, timezone);
    const joinClause = needsSectorOuterJoin
      ? ' LEFT JOIN symbol_categories sc ON t.symbol = sc.symbol'
      : '';
    const queryValues = [...values, timezone];

    const query = `
      SELECT
        t.id,
        t.symbol,
        t.trade_date,
        ${tradeDaySql('t', `$${queryValues.length}`)}::text AS trade_day,
        t.entry_time,
        t.exit_time,
        ${fxUsd('pnl', 't')} AS pnl
      FROM trades t
      ${joinClause}
      ${whereClause}
        AND t.exit_price IS NOT NULL
        AND t.pnl IS NOT NULL
        AND NOT COALESCE('sample' = ANY(t.tags), false)
      ORDER BY COALESCE(t.exit_time, t.entry_time, t.trade_date::timestamptz) ASC, t.id ASC
    `;

    const result = await db.query(query, queryValues);
    return result.rows;
  }

  /**
   * Headline counterfactual for callers that only need totals: actual P&L,
   * the hindsight scenarios and the recoverable P&L. The interactive rule
   * simulator lives in disciplineSimulatorService.
   */
  static async computeSimulation(userId, filters = {}) {
    const [rows, timezone] = await Promise.all([
      this.fetchRealClosedTrades(userId, filters),
      getUserTimezone(userId)
    ]);

    return analyzeTrades(rows, timezone);
  }
}

WhatIfSimulatorService.analyzeTrades = analyzeTrades;

module.exports = WhatIfSimulatorService;
