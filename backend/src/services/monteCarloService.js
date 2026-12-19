/**
 * Monte Carlo analytics: data loading around the pure engine in
 * utils/monteCarlo.js.
 *
 * Trades are loaded through WhatIfSimulatorService.fetchRealClosedTrades so
 * they honor the canonical TradeQueries filter clause (and the global account
 * filter) and are FX-normalized to USD exactly like the What-If simulator.
 */

const db = require('../config/database');
const WhatIfSimulatorService = require('./whatIfSimulatorService');
const { simulateEquity, riskOfRuinBySize, simulatePropChallenge } = require('../utils/monteCarlo');
const { formatDateOnly } = require('../utils/tradeDay');

// Below these sample sizes the simulation still runs but the UI warns that
// resampling a short history mostly echoes it back.
const MIN_TRADES = 10;
const RECOMMENDED_TRADES = 50;
const MIN_DAYS = 5;
const RECOMMENDED_DAYS = 20;
const FALLBACK_STARTING_BALANCE = 25000;

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

// Group closed trades into chronological daily P&L rows. A trade belongs to
// its final exit day in the user's timezone (`trade_day` from
// fetchRealClosedTrades), the day the Dashboard and Calendar show it on;
// trade_date is only a fallback for rows without it.
function groupDailyPnl(trades) {
  const byDate = new Map();
  for (const trade of trades) {
    const pnl = toNumber(trade.pnl);
    const date = formatDateOnly(trade.trade_day) || formatDateOnly(trade.trade_date);
    if (pnl === null || !date) continue;
    byDate.set(date, (byDate.get(date) || 0) + pnl);
  }
  return Array.from(byDate.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([trade_date, daily_pnl]) => ({ trade_date, daily_pnl }));
}

function sampleQuality(count, minimum, recommended) {
  if (count < minimum) return 'insufficient';
  if (count < recommended) return 'limited';
  return 'ok';
}

class MonteCarloService {
  /**
   * Default starting balance: the summed initial balances of the accounts in
   * scope (the filtered accounts, or all of the user's accounts).
   */
  static async getDefaultStartingBalance(userId, accounts, { includeArchived = false } = {}) {
    const params = [userId];
    let accountClause = '';
    if (Array.isArray(accounts) && accounts.length > 0) {
      const placeholders = accounts.map((_, i) => `$${i + 2}`).join(',');
      accountClause = ` AND account_identifier IN (${placeholders})`;
      params.push(...accounts);
    }
    const reportingClause = includeArchived === true ? '' : ' AND include_in_reports = true';
    try {
      const result = await db.query(
        `SELECT COALESCE(SUM(initial_balance), 0) AS total
         FROM user_accounts
         WHERE user_id = $1 AND initial_balance > 0${reportingClause}${accountClause}`,
        params
      );
      const total = toNumber(result.rows?.[0]?.total);
      if (total && total > 0) {
        return { amount: total, source: 'accounts' };
      }
    } catch (error) {
      console.warn(`[MONTE-CARLO] Could not read account balances: ${error.message}`);
    }
    return { amount: FALLBACK_STARTING_BALANCE, source: 'fallback' };
  }

  static async simulateEquity(userId, filters, options = {}) {
    const trades = await WhatIfSimulatorService.fetchRealClosedTrades(userId, filters);
    const samples = trades.map((t) => toNumber(t.pnl)).filter((v) => v !== null);
    const quality = sampleQuality(samples.length, MIN_TRADES, RECOMMENDED_TRADES);

    const defaultBalance = await this.getDefaultStartingBalance(userId, filters.accounts, {
      includeArchived: filters.includeArchived
    });
    const requestedBalance = toNumber(options.startingBalance);
    const startingBalance = requestedBalance && requestedBalance > 0
      ? requestedBalance
      : defaultBalance.amount;

    const base = {
      sample_quality: quality,
      min_trades: MIN_TRADES,
      recommended_trades: RECOMMENDED_TRADES,
      default_starting_balance: defaultBalance.amount,
      default_starting_balance_source: defaultBalance.source
    };

    if (quality === 'insufficient') {
      return { ...base, trade_count: samples.length, result: null };
    }

    const result = simulateEquity({
      samples,
      startingBalance,
      horizon: options.horizon,
      simulations: options.simulations,
      ruinPct: options.ruinPct,
      sizeMultiplier: options.sizeMultiplier,
      seed: options.seed
    });
    result.ruin_by_size = riskOfRuinBySize({
      samples,
      startingBalance,
      horizon: result.inputs.horizon,
      ruinPct: result.inputs.ruin_pct,
      seed: options.seed
    });
    return { ...base, trade_count: samples.length, result };
  }

  static async simulatePropChallenge(userId, filters, { rules, sizeMultiplier, simulations, seed } = {}) {
    const trades = await WhatIfSimulatorService.fetchRealClosedTrades(userId, filters);
    const dailyPnls = groupDailyPnl(trades);
    const quality = sampleQuality(dailyPnls.length, MIN_DAYS, RECOMMENDED_DAYS);

    const base = {
      sample_quality: quality,
      min_days: MIN_DAYS,
      recommended_days: RECOMMENDED_DAYS,
      trading_days: dailyPnls.length,
      first_date: dailyPnls[0]?.trade_date || null,
      last_date: dailyPnls[dailyPnls.length - 1]?.trade_date || null
    };

    if (quality === 'insufficient') {
      return { ...base, result: null };
    }

    const result = simulatePropChallenge({ dailyPnls, rules, sizeMultiplier, simulations, seed });
    return { ...base, result };
  }
}

MonteCarloService.groupDailyPnl = groupDailyPnl;

module.exports = MonteCarloService;
