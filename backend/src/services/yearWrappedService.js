const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const { getUserTimezone } = require('../utils/timezone');
const { tradeDaySql } = require('../utils/tradeDay');

// 4: trades belong to the year/month of their local exit day.
const SCHEMA_VERSION = 5;
// Incomplete imports may have an exit price without a realized result.
const closedTradeSql = 'exit_price IS NOT NULL AND pnl IS NOT NULL';
// Banner eligibility: a recap needs a real trading year behind it.
const BANNER_MIN_CLOSED_TRADES = 10;
const BANNER_MIN_ACCOUNT_AGE_DAYS = 30;

// DATE columns arrive from pg as 'YYYY-MM-DD' strings (see config/database.js).
// new Date('YYYY-MM-DD') would anchor to UTC midnight, which the local-time
// getters below (setHours/getDay) shift back a day on servers west of UTC —
// breaking streak math. Parse to local midnight explicitly instead.
function parseDateOnly(value) {
  if (value instanceof Date) return new Date(value);
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  return new Date(value);
}

function sanitizeTimezone(tz) {
  if (!tz || typeof tz !== 'string') return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

// Year Wrapped puts each trade in the year and month of its final exit day in
// the user's timezone (utils/tradeDay), the day the Dashboard and Calendar show
// it on. The zone is validated by sanitizeTimezone and quoted as a literal so
// the many [userId, year] queries below keep their parameter lists.
function tradeDayExpr(timezone) {
  const tz = sanitizeTimezone(timezone).replace(/'/g, "''");
  return tradeDaySql('', `'${tz}'`);
}

function buildBreakevenPredicate(config) {
  const { breakevenPredicate } = require('../utils/breakeven');
  return breakevenPredicate({
    gross: '(pnl + COALESCE(commission, 0) + COALESCE(fees, 0))',
    tickSize: 'tick_size',
    pointValue: 'point_value',
    quantity: 'quantity',
    underlying: 'underlying_asset'
  }, config);
}

class YearWrappedService {
  static get SCHEMA_VERSION() {
    return SCHEMA_VERSION;
  }

  /**
   * Resolve a Date into { year, month (1-12), day } in the given IANA timezone.
   */
  static getUserLocalDateParts(timezone = 'UTC', now = new Date()) {
    const safeTz = sanitizeTimezone(timezone);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    }).formatToParts(now);
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = parseInt(p.value, 10);
    }
    return { year: map.year, month: map.month, day: map.day };
  }

  /**
   * Format a Date as YYYY-MM-DD in the given timezone.
   */
  static getUserLocalDateString(timezone = 'UTC', now = new Date()) {
    const { year, month, day } = this.getUserLocalDateParts(timezone, now);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  /**
   * Determine if a local { year, month, day } falls inside the Year Wrapped
   * visibility window: Dec 17-31 (for current year) or Jan 1-14 (for prior year).
   */
  static getBannerWindowForDate({ year, month, day }) {
    if (month === 12 && day >= 17) {
      return { inWindow: true, wrappedYear: year };
    }
    if (month === 1 && day <= 14) {
      return { inWindow: true, wrappedYear: year - 1 };
    }
    return { inWindow: false, wrappedYear: null };
  }

  /**
   * Record a login for the user (call this on successful authentication)
   */
  static async recordLogin(userId) {
    try {
      const timezone = await getUserTimezone(userId);
      const today = this.getUserLocalDateString(timezone);

      // Upsert login history entry for today
      await db.query(`
        INSERT INTO user_login_history (user_id, login_date, login_count)
        VALUES ($1, $2, 1)
        ON CONFLICT (user_id, login_date)
        DO UPDATE SET login_count = user_login_history.login_count + 1
      `, [userId, today]);

      // Update login streaks
      await this.updateLoginStreaks(userId, timezone);

      return true;
    } catch (error) {
      console.error('[YEAR_WRAPPED] Error recording login:', error);
      // Don't throw - login recording should not block authentication
      return false;
    }
  }

  /**
   * Update the user's login streak in gamification stats
   */
  static async updateLoginStreaks(userId, timezone = null) {
    try {
      const tz = timezone || await getUserTimezone(userId);
      const todayStr = this.getUserLocalDateString(tz);

      // Get the user's login dates ordered descending
      const result = await db.query(`
        SELECT login_date
        FROM user_login_history
        WHERE user_id = $1
        ORDER BY login_date DESC
      `, [userId]);

      if (result.rows.length === 0) {
        return;
      }

      // Compare calendar days. Local midnights can be 23 or 25 hours apart.
      // The query already returns newest first, so both streaks need one pass.
      const dayNumber = value => {
        const date = parseDateOnly(value);
        return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
      };
      const today = dayNumber(todayStr);
      let previous = null;
      let run = 0;
      let currentStreak = 0;
      let longestStreak = 0;
      let current = true;
      for (const row of result.rows) {
        const day = dayNumber(row.login_date);
        if (!Number.isFinite(day) || day > today || day === previous) continue;
        const consecutive = previous == null ? today - day <= 1 : previous - day === 1;
        current = current && consecutive;
        run = consecutive ? run + 1 : 1;
        if (current) currentStreak = run;
        longestStreak = Math.max(longestStreak, run);
        previous = day;
      }

      // Update gamification stats
      await db.query(`
        INSERT INTO user_gamification_stats (user_id, current_login_streak_days, longest_login_streak_days, last_login_streak_date)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id)
        DO UPDATE SET
          current_login_streak_days = $2,
          longest_login_streak_days = GREATEST(user_gamification_stats.longest_login_streak_days, $3),
          last_login_streak_date = $4,
          updated_at = NOW()
      `, [userId, currentStreak, longestStreak, todayStr]);

    } catch (error) {
      console.error('[YEAR_WRAPPED] Error updating login streaks:', error);
    }
  }

  /**
   * Pure eligibility rule for the Year Wrapped banner. A recap needs a real
   * year behind it: enough closed trades in that year and an account that has
   * been around for a while, so brand-new accounts do not see it.
   */
  static getBannerEligibility({ wrappedYear, closedTrades, accountCreatedAt, now = new Date() }) {
    if (!wrappedYear) return false;
    if ((Number(closedTrades) || 0) < BANNER_MIN_CLOSED_TRADES) return false;
    const created = accountCreatedAt ? new Date(accountCreatedAt) : null;
    if (!created || Number.isNaN(created.getTime())) return false;
    const ageDays = (now.getTime() - created.getTime()) / 86400000;
    return ageDays >= BANNER_MIN_ACCOUNT_AGE_DAYS;
  }

  /**
   * Check if the Year Wrapped banner should be shown for a user.
   * Banner appears Dec 17-31 (current year) and Jan 1-14 (previous year)
   * in the user's configured timezone, for eligible accounts only
   * (see getBannerEligibility).
   */
  static async shouldShowBanner(userId, now = new Date()) {
    try {
      const timezone = await getUserTimezone(userId);
      const localParts = this.getUserLocalDateParts(timezone, now);
      const { inWindow, wrappedYear } = this.getBannerWindowForDate(localParts);

      if (!inWindow) {
        return { show: false, year: null };
      }

      // Closed trades in that year, excluding the onboarding sample trades.
      const result = await db.query(`
        SELECT
          u.created_at,
          (
            SELECT COUNT(*)
            FROM trades t
            WHERE t.user_id = u.id
              AND EXTRACT(YEAR FROM ${tradeDayExpr(timezone)}) = $2
              AND t.exit_price IS NOT NULL
              AND t.pnl IS NOT NULL
              AND (t.broker = 'Sample' AND 'sample' = ANY(t.tags)) IS NOT TRUE
          )::int AS closed_trades
        FROM users u
        WHERE u.id = $1
      `, [userId, wrappedYear]);

      const row = result.rows[0];
      const show = !!row && this.getBannerEligibility({
        wrappedYear,
        closedTrades: row.closed_trades,
        accountCreatedAt: row.created_at,
        now
      });

      return show ? { show: true, year: wrappedYear } : { show: false, year: null };
    } catch (error) {
      console.error('[YEAR_WRAPPED] Error checking banner status:', error);
      return { show: false, year: null };
    }
  }

  /**
   * Dismiss the banner for a specific year
   */
  static async dismissBanner(userId, year) {
    try {
      await db.query(`
        INSERT INTO year_wrapped_preferences (user_id, show_banner, last_dismissed_year)
        VALUES ($1, true, $2)
        ON CONFLICT (user_id)
        DO UPDATE SET last_dismissed_year = $2, updated_at = NOW()
      `, [userId, year]);

      return true;
    } catch (error) {
      console.error('[YEAR_WRAPPED] Error dismissing banner:', error);
      throw error;
    }
  }

  /**
   * Mark Year Wrapped as viewed
   */
  static async markAsViewed(userId, year) {
    try {
      await db.query(`
        UPDATE year_wrapped_data
        SET viewed_at = NOW()
        WHERE user_id = $1 AND year = $2
      `, [userId, year]);

      return true;
    } catch (error) {
      console.error('[YEAR_WRAPPED] Error marking as viewed:', error);
      throw error;
    }
  }

  /**
   * List years where the user has closed trades (newest first)
   */
  static async getAvailableYears(userId, timezone = null) {
    const day = tradeDayExpr(timezone || await getUserTimezone(userId));
    const result = await db.query(`
      SELECT DISTINCT EXTRACT(YEAR FROM ${day})::int AS year
      FROM trades
      WHERE user_id = $1
        AND ${closedTradeSql}
      ORDER BY year DESC
    `, [userId]);

    return result.rows.map(r => r.year).filter(y => Number.isFinite(y));
  }

  /**
   * Get Year Wrapped data (from cache or generate)
   */
  static async getYearWrapped(userId, year, forceRegenerate = false) {
    try {
      console.log(`[YEAR_WRAPPED] getYearWrapped called: userId=${userId}, year=${year}, forceRegenerate=${forceRegenerate}`);

      // Check cache first (unless forcing regeneration)
      if (!forceRegenerate) {
        const cached = await db.query(`
          SELECT data, generated_at
          FROM year_wrapped_data
          WHERE user_id = $1 AND year = $2
        `, [userId, year]);

        if (cached.rows.length > 0) {
          const cachedData = cached.rows[0].data;
          const isCurrentSchema = cachedData?.schemaVersion === SCHEMA_VERSION;

          if (!isCurrentSchema) {
            console.log(`[YEAR_WRAPPED] Cached data schema mismatch (got ${cachedData?.schemaVersion}, need ${SCHEMA_VERSION}), regenerating...`);
          } else {
            const generatedAt = new Date(cached.rows[0].generated_at);
            const now = new Date();
            const hoursSinceGeneration = (now - generatedAt) / (1000 * 60 * 60);
            const yearEnded = year < now.getFullYear();

            if (yearEnded || hoursSinceGeneration < 24) {
              console.log(`[YEAR_WRAPPED] Returning cached data (generated ${hoursSinceGeneration.toFixed(1)} hours ago)`);
              return cachedData;
            }
          }
        }
      }

      // Generate fresh data
      console.log(`[YEAR_WRAPPED] Generating fresh data...`);
      const data = await this.generateYearWrapped(userId, year);

      // Cache the result
      await db.query(`
        INSERT INTO year_wrapped_data (user_id, year, data, generated_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (user_id, year)
        DO UPDATE SET data = $3, generated_at = NOW()
      `, [userId, year, JSON.stringify(data)]);

      return data;
    } catch (error) {
      console.error('[YEAR_WRAPPED] Error getting year wrapped:', error);
      throw error;
    }
  }

  /**
   * Generate Year Wrapped data for a user
   */
  static async generateYearWrapped(userId, year) {
    console.log(`[YEAR_WRAPPED] Generating wrapped for user ${userId}, year ${year}`);

    const { getBreakevenToleranceConfig } = require('../utils/breakeven');
    const [breakevenConfig, timezone] = await Promise.all([
      getBreakevenToleranceConfig(userId),
      getUserTimezone(userId)
    ]);
    const availableYears = await this.getAvailableYears(userId, timezone);
    const be = buildBreakevenPredicate(breakevenConfig);

    const [
      coreMetrics,
      topTrades,
      topSymbol,
      patterns,
      streaks,
      comparison,
      monthlyBreakdown,
      breakdown,
      journalAndDiscipline
    ] = await Promise.all([
      this.getCoreMetrics(userId, year, be, timezone),
      this.getTopTrades(userId, year, timezone),
      this.getTopSymbol(userId, year, be, timezone),
      this.getTradingPatterns(userId, year, timezone),
      this.getStreaks(userId, year, be, timezone),
      this.getYearOverYearComparison(userId, year, be, timezone),
      this.getMonthlyBreakdown(userId, year, be, timezone),
      this.getBreakdownMetrics(userId, year, be, timezone),
      this.getJournalAndDiscipline(userId, year, timezone)
    ]);

    return {
      schemaVersion: SCHEMA_VERSION,
      year,
      availableYears,
      generatedAt: new Date().toISOString(),

      // Core metrics
      totalTrades: coreMetrics.totalTrades,
      winningTrades: coreMetrics.winningTrades,
      losingTrades: coreMetrics.losingTrades,
      breakevenTrades: coreMetrics.breakevenTrades,
      totalPnL: coreMetrics.totalPnL,
      winRate: coreMetrics.winRate,
      avgPnL: coreMetrics.avgPnL,
      avgWin: coreMetrics.avgWin,
      avgLoss: coreMetrics.avgLoss,
      profitFactor: coreMetrics.profitFactor,
      payoffRatio: coreMetrics.payoffRatio,
      maxDrawdown: coreMetrics.maxDrawdown,
      totalCosts: coreMetrics.totalCosts,
      stopLossUsagePercent: coreMetrics.stopLossUsagePercent,
      uniqueSymbolsTraded: coreMetrics.uniqueSymbolsTraded,
      tradingDays: coreMetrics.tradingDays,

      // R-Multiple metrics
      rMetrics: coreMetrics.rMetrics,

      // Top performers
      bestTrade: topTrades.best,
      worstTrade: topTrades.worst,
      bestRTrade: topTrades.bestR,
      topSymbol,

      // Side & instrument breakdowns
      breakdown,

      // Patterns
      patterns,

      // Journaling, playbooks, quality grades & achievements
      discipline: {
        ...journalAndDiscipline,
        stopLossUsagePercent: coreMetrics.stopLossUsagePercent
      },

      // Streaks
      streaks,

      // Year comparison
      comparison,

      // Monthly data for chart
      monthlyBreakdown
    };
  }

  /**
   * Get core trading metrics for the year
   */
  static async getCoreMetrics(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    const usdPnl = fxUsd('pnl', '');
    const usdComm = fxUsd('COALESCE(commission, 0)', '');
    const usdFees = fxUsd('COALESCE(fees, 0)', '');

    const [aggResult, orderedPnlResult] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*) as total_trades,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) as winning_trades,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl < 0) as losing_trades,
          COUNT(*) FILTER (WHERE ${be.is}) as breakeven_trades,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl,
          COALESCE(AVG(${usdPnl}), 0) as avg_pnl,
          COALESCE(SUM(${usdPnl}) FILTER (WHERE ${be.isNot} AND pnl > 0), 0) as gross_wins,
          COALESCE(SUM(ABS(${usdPnl})) FILTER (WHERE ${be.isNot} AND pnl < 0), 0) as gross_losses,
          COALESCE(AVG(${usdPnl}) FILTER (WHERE ${be.isNot} AND pnl > 0), 0) as avg_win,
          COALESCE(AVG(${usdPnl}) FILTER (WHERE ${be.isNot} AND pnl < 0), 0) as avg_loss,
          COALESCE(SUM(${usdComm} + ${usdFees}), 0) as total_costs,
          CASE WHEN COUNT(*) > 0
            THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
            ELSE 0
          END as win_rate,
          CASE WHEN COUNT(*) > 0
            THEN (COUNT(*) FILTER (WHERE stop_loss IS NOT NULL)::float / COUNT(*) * 100)
            ELSE 0
          END as stop_loss_usage_pct,
          COUNT(*) FILTER (WHERE r_value IS NOT NULL) as r_trades,
          COALESCE(SUM(r_value) FILTER (WHERE r_value IS NOT NULL), 0) as total_r,
          AVG(r_value) FILTER (WHERE r_value IS NOT NULL) as avg_r,
          MAX(r_value) FILTER (WHERE r_value IS NOT NULL) as best_r,
          COUNT(DISTINCT symbol) as unique_symbols,
          COUNT(DISTINCT ${day}) as trading_days
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
      `, [userId, year]),
      db.query(`
        SELECT ${usdPnl} as usd_pnl
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
        ORDER BY ${day} ASC, exit_time ASC NULLS LAST, id ASC
      `, [userId, year])
    ]);

    const row = aggResult.rows[0];
    const grossWins = parseFloat(row.gross_wins) || 0;
    const grossLosses = parseFloat(row.gross_losses) || 0;
    const avgWin = parseFloat(row.avg_win) || 0;
    const avgLoss = parseFloat(row.avg_loss) || 0;
    const profitFactor = grossLosses > 0 ? grossWins / grossLosses : (grossWins > 0 ? null : 0);
    const payoffRatio = avgLoss < 0 ? avgWin / Math.abs(avgLoss) : null;

    // Max peak-to-trough drawdown across closed trades in USD
    let peak = 0;
    let cumulative = 0;
    let maxDrawdown = 0;
    for (const t of orderedPnlResult.rows) {
      cumulative += parseFloat(t.usd_pnl) || 0;
      if (cumulative > peak) peak = cumulative;
      const dd = peak - cumulative;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const rTrades = parseInt(row.r_trades, 10) || 0;

    return {
      totalTrades: parseInt(row.total_trades, 10) || 0,
      winningTrades: parseInt(row.winning_trades, 10) || 0,
      losingTrades: parseInt(row.losing_trades, 10) || 0,
      breakevenTrades: parseInt(row.breakeven_trades, 10) || 0,
      totalPnL: parseFloat(row.total_pnl) || 0,
      avgPnL: parseFloat(row.avg_pnl) || 0,
      avgWin,
      avgLoss,
      profitFactor: profitFactor !== null ? Number(profitFactor.toFixed(2)) : null,
      payoffRatio: payoffRatio !== null ? Number(payoffRatio.toFixed(2)) : null,
      maxDrawdown,
      totalCosts: parseFloat(row.total_costs) || 0,
      stopLossUsagePercent: parseFloat(row.stop_loss_usage_pct) || 0,
      winRate: parseFloat(row.win_rate) || 0,
      uniqueSymbolsTraded: parseInt(row.unique_symbols, 10) || 0,
      tradingDays: parseInt(row.trading_days, 10) || 0,
      rMetrics: {
        tradesWithR: rTrades,
        totalR: rTrades > 0 ? Number((parseFloat(row.total_r) || 0).toFixed(2)) : null,
        avgR: rTrades > 0 && row.avg_r !== null ? Number(parseFloat(row.avg_r).toFixed(2)) : null,
        bestR: rTrades > 0 && row.best_r !== null ? Number(parseFloat(row.best_r).toFixed(2)) : null
      }
    };
  }

  /**
   * Get best and worst trades of the year (FX-normalized to USD), plus best R-multiple trade
   */
  static async getTopTrades(userId, year, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    const usdPnl = fxUsd('pnl', '');

    const result = await db.query(`
      WITH ranked_trades AS (
        SELECT
          id,
          symbol,
          ${usdPnl} as usd_pnl,
          pnl_percent,
          r_value,
          side,
          COALESCE(instrument_type, 'stock') as instrument_type,
          strategy,
          trade_date,
          ROW_NUMBER() OVER (ORDER BY ${usdPnl} DESC) as best_rank,
          ROW_NUMBER() OVER (ORDER BY ${usdPnl} ASC) as worst_rank,
          ROW_NUMBER() OVER (ORDER BY r_value DESC NULLS LAST) as best_r_rank
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
      )
      SELECT * FROM ranked_trades
      WHERE best_rank = 1 OR worst_rank = 1 OR (best_r_rank = 1 AND r_value IS NOT NULL)
    `, [userId, year]);

    let best = null;
    let worst = null;
    let bestR = null;

    for (const row of result.rows) {
      const trade = {
        id: row.id,
        symbol: row.symbol,
        pnl: parseFloat(row.usd_pnl) || 0,
        percentGain: row.pnl_percent !== null ? parseFloat(row.pnl_percent) : null,
        rValue: row.r_value !== null ? Number(parseFloat(row.r_value).toFixed(2)) : null,
        side: row.side || null,
        instrumentType: row.instrument_type || 'stock',
        strategy: row.strategy || null,
        date: row.trade_date
      };

      if (parseInt(row.best_rank, 10) === 1) {
        best = trade;
      }
      if (parseInt(row.worst_rank, 10) === 1) {
        worst = trade;
      }
      if (parseInt(row.best_r_rank, 10) === 1 && row.r_value !== null) {
        bestR = trade;
      }
    }

    return { best, worst, bestR };
  }

  /**
   * Get the top symbol by total P&L
   */
  static async getTopSymbol(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    const result = await db.query(`
      SELECT
        symbol,
        SUM(${fxUsd('pnl', '')}) as total_pnl,
        COUNT(*) as trade_count,
        COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) as wins,
        CASE WHEN COUNT(*) > 0
          THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
          ELSE 0
        END as win_rate
      FROM trades
      WHERE user_id = $1
        AND EXTRACT(YEAR FROM ${day}) = $2
        AND ${closedTradeSql}
      GROUP BY symbol
      ORDER BY total_pnl DESC
      LIMIT 1
    `, [userId, year]);

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    return {
      symbol: row.symbol,
      totalPnL: parseFloat(row.total_pnl),
      tradeCount: parseInt(row.trade_count, 10),
      wins: parseInt(row.wins, 10),
      winRate: parseFloat(row.win_rate)
    };
  }

  /**
   * Get Long vs Short and Instrument Type breakdowns
   */
  static async getBreakdownMetrics(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    const usdPnl = fxUsd('pnl', '');

    const [sideResult, instrumentResult] = await Promise.all([
      db.query(`
        SELECT
          LOWER(COALESCE(side, 'long')) as side,
          COUNT(*) as trade_count,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) as wins,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl,
          CASE WHEN COUNT(*) > 0
            THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
            ELSE 0
          END as win_rate
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
        GROUP BY LOWER(COALESCE(side, 'long'))
      `, [userId, year]),
      db.query(`
        SELECT
          LOWER(COALESCE(instrument_type, 'stock')) as instrument_type,
          COUNT(*) as trade_count,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) as wins,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl,
          CASE WHEN COUNT(*) > 0
            THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
            ELSE 0
          END as win_rate
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
        GROUP BY LOWER(COALESCE(instrument_type, 'stock'))
        ORDER BY trade_count DESC
      `, [userId, year])
    ]);

    const sides = {
      long: { trades: 0, wins: 0, winRate: 0, totalPnL: 0 },
      short: { trades: 0, wins: 0, winRate: 0, totalPnL: 0 }
    };

    for (const row of sideResult.rows) {
      const key = row.side === 'short' ? 'short' : 'long';
      sides[key] = {
        trades: parseInt(row.trade_count, 10) || 0,
        wins: parseInt(row.wins, 10) || 0,
        winRate: parseFloat(row.win_rate) || 0,
        totalPnL: parseFloat(row.total_pnl) || 0
      };
    }

    const totalInstrumentTrades = instrumentResult.rows.reduce(
      (sum, r) => sum + (parseInt(r.trade_count, 10) || 0),
      0
    );

    const instruments = instrumentResult.rows.map(row => {
      const count = parseInt(row.trade_count, 10) || 0;
      return {
        type: row.instrument_type || 'stock',
        trades: count,
        wins: parseInt(row.wins, 10) || 0,
        winRate: parseFloat(row.win_rate) || 0,
        totalPnL: parseFloat(row.total_pnl) || 0,
        sharePercent: totalInstrumentTrades > 0 ? (count / totalInstrumentTrades) * 100 : 0
      };
    });

    return { sides, instruments };
  }

  /**
   * Get journaling, setup quality grades, and gamification achievements for the year
   */
  static async getJournalAndDiscipline(userId, year, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    const [diaryResult, gradeResult, achievementResult] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*) as total_entries,
          COUNT(DISTINCT entry_date) as days_journaled,
          COUNT(*) FILTER (WHERE followed_plan IS NOT NULL) as plan_tracked,
          COUNT(*) FILTER (WHERE followed_plan = true) as plan_followed
        FROM diary_entries
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM entry_date) = $2
          AND entry_type = 'diary'
      `, [userId, year]).catch(() => ({ rows: [{}] })),
      db.query(`
        SELECT
          UPPER(quality_grade) as grade,
          COUNT(*) as trade_count
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
          AND quality_grade IS NOT NULL
          AND quality_grade != ''
        GROUP BY UPPER(quality_grade)
      `, [userId, year]).catch(() => ({ rows: [] })),
      db.query(`
        SELECT
          a.name,
          ua.earned_at
        FROM user_achievements ua
        JOIN achievements a ON a.id = ua.achievement_id
        WHERE ua.user_id = $1
          AND EXTRACT(YEAR FROM ua.earned_at) = $2
        ORDER BY ua.earned_at DESC
      `, [userId, year]).catch(() => ({ rows: [] }))
    ]);

    const diary = diaryResult.rows[0] || {};
    const planTracked = parseInt(diary.plan_tracked, 10) || 0;
    const planFollowed = parseInt(diary.plan_followed, 10) || 0;

    const grades = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    let gradedTrades = 0;
    for (const row of gradeResult.rows) {
      const g = String(row.grade || '').trim().charAt(0).toUpperCase();
      const count = parseInt(row.trade_count, 10) || 0;
      if (g in grades) {
        grades[g] += count;
        gradedTrades += count;
      }
    }
    const topGradeCount = grades.A + grades.B;

    return {
      diaryEntries: parseInt(diary.total_entries, 10) || 0,
      daysJournaled: parseInt(diary.days_journaled, 10) || 0,
      planTrackedCount: planTracked,
      planFollowedCount: planFollowed,
      planFollowedRate: planTracked > 0 ? (planFollowed / planTracked) * 100 : null,
      qualityGrades: {
        ...grades,
        gradedTrades,
        topGradeRate: gradedTrades > 0 ? (topGradeCount / gradedTrades) * 100 : null
      },
      achievementsEarned: achievementResult.rows.length,
      recentAchievements: achievementResult.rows.slice(0, 4).map(r => r.name)
    };
  }

  /**
   * Get trading patterns (day of week, time of day in user's timezone, strategy, setup, hold time)
   */
  static async getTradingPatterns(userId, year, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    const safeTz = sanitizeTimezone(timezone);
    const usdPnl = fxUsd('pnl', '');

    const [dayResult, bestDayResult, hourResult, strategyResult, setupResult, holdTimeResult] = await Promise.all([
      // Most traded day of week
      db.query(`
        SELECT
          EXTRACT(DOW FROM ${day}) as day_of_week,
          COUNT(*) as trade_count,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
        GROUP BY day_of_week
        ORDER BY trade_count DESC
        LIMIT 1
      `, [userId, year]),
      // Most profitable day of week
      db.query(`
        SELECT
          EXTRACT(DOW FROM ${day}) as day_of_week,
          COUNT(*) as trade_count,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
        GROUP BY day_of_week
        ORDER BY total_pnl DESC
        LIMIT 1
      `, [userId, year]),
      // Most traded hour in user's configured timezone
      db.query(`
        SELECT
          EXTRACT(HOUR FROM (entry_time AT TIME ZONE $3)) as hour,
          COUNT(*) as trade_count
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
          AND entry_time IS NOT NULL
        GROUP BY hour
        ORDER BY trade_count DESC
        LIMIT 1
      `, [userId, year, safeTz]),
      // Favorite strategy
      db.query(`
        SELECT
          strategy,
          COUNT(*) as trade_count,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
          AND strategy IS NOT NULL
          AND strategy != ''
        GROUP BY strategy
        ORDER BY trade_count DESC
        LIMIT 1
      `, [userId, year]),
      // Top setup (by P&L among setups with at least 1 trade)
      db.query(`
        SELECT
          setup,
          COUNT(*) as trade_count,
          COALESCE(SUM(${usdPnl}), 0) as total_pnl
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
          AND setup IS NOT NULL
          AND setup != ''
        GROUP BY setup
        ORDER BY total_pnl DESC
        LIMIT 1
      `, [userId, year]),
      // Average hold time
      db.query(`
        SELECT
          AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 3600) as avg_hold_hours
        FROM trades
        WHERE user_id = $1
          AND EXTRACT(YEAR FROM ${day}) = $2
          AND ${closedTradeSql}
          AND entry_time IS NOT NULL
          AND exit_time IS NOT NULL
          AND exit_time >= entry_time
      `, [userId, year])
    ]);

    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    return {
      timezone: safeTz,
      mostTradedDay: dayResult.rows.length > 0 ? {
        day: dayNames[parseInt(dayResult.rows[0].day_of_week, 10)],
        dayNumber: parseInt(dayResult.rows[0].day_of_week, 10),
        count: parseInt(dayResult.rows[0].trade_count, 10),
        totalPnL: parseFloat(dayResult.rows[0].total_pnl) || 0
      } : null,

      bestDayOfWeek: bestDayResult.rows.length > 0 ? {
        day: dayNames[parseInt(bestDayResult.rows[0].day_of_week, 10)],
        dayNumber: parseInt(bestDayResult.rows[0].day_of_week, 10),
        count: parseInt(bestDayResult.rows[0].trade_count, 10),
        totalPnL: parseFloat(bestDayResult.rows[0].total_pnl) || 0
      } : null,

      mostTradedHour: hourResult.rows.length > 0 ? {
        hour: parseInt(hourResult.rows[0].hour, 10),
        count: parseInt(hourResult.rows[0].trade_count, 10)
      } : null,

      favoriteStrategy: strategyResult.rows.length > 0 ? {
        name: strategyResult.rows[0].strategy,
        count: parseInt(strategyResult.rows[0].trade_count, 10),
        totalPnL: parseFloat(strategyResult.rows[0].total_pnl) || 0
      } : null,

      bestSetup: setupResult.rows.length > 0 ? {
        name: setupResult.rows[0].setup,
        count: parseInt(setupResult.rows[0].trade_count, 10),
        totalPnL: parseFloat(setupResult.rows[0].total_pnl) || 0
      } : null,

      avgHoldTimeHours: holdTimeResult.rows[0]?.avg_hold_hours !== null && holdTimeResult.rows[0]?.avg_hold_hours !== undefined
        ? parseFloat(holdTimeResult.rows[0].avg_hold_hours)
        : null
    };
  }

  /**
   * Get login and trading streaks for the year
   */
  static async getStreaks(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    // Login days and streak for the year
    const loginResult = await db.query(`
      WITH login_dates AS (
        SELECT DISTINCT login_date
        FROM user_login_history
        WHERE user_id = $1 AND EXTRACT(YEAR FROM login_date) = $2
        ORDER BY login_date
      ),
      streaks AS (
        SELECT
          login_date,
          login_date - (ROW_NUMBER() OVER (ORDER BY login_date))::int as streak_group
        FROM login_dates
      ),
      streak_lengths AS (
        SELECT
          streak_group,
          COUNT(*) as streak_length
        FROM streaks
        GROUP BY streak_group
      )
      SELECT
        (SELECT COUNT(*) FROM login_dates) as login_days_total,
        COALESCE(MAX(streak_length), 0) as longest_login_streak
      FROM streak_lengths
    `, [userId, year]);

    // Get trading dates for the year
    const tradingDatesResult = await db.query(`
      SELECT DISTINCT ${day} AS trade_date
      FROM trades
      WHERE user_id = $1
        AND EXTRACT(YEAR FROM ${day}) = $2
        AND ${closedTradeSql}
      ORDER BY trade_date
    `, [userId, year]);

    const tradingDates = tradingDatesResult.rows.map(r => parseDateOnly(r.trade_date));
    const longestTradingStreak = this.calculateTradingDayStreak(tradingDates, year);

    // Get win/loss streaks respecting the user's breakeven tolerance
    const tradeStreaksResult = await db.query(`
      SELECT
        id,
        pnl,
        CASE
          WHEN ${be.is} THEN 'breakeven'
          WHEN pnl > 0 THEN 'win'
          WHEN pnl < 0 THEN 'loss'
          ELSE 'breakeven'
        END as outcome
      FROM trades
      WHERE user_id = $1
        AND EXTRACT(YEAR FROM ${day}) = $2
        AND ${closedTradeSql}
      ORDER BY COALESCE(exit_time, entry_time) ASC NULLS LAST, trade_date ASC, id ASC
    `, [userId, year]);

    const { longestWinStreak, longestLossStreak } = this.calculateTradeStreaks(tradeStreaksResult.rows);

    // Get all-time streaks from gamification stats
    const allTimeResult = await db.query(`
      SELECT
        current_login_streak_days,
        longest_login_streak_days,
        current_streak_days as current_trading_streak_days,
        longest_streak_days as longest_trading_streak_days
      FROM user_gamification_stats
      WHERE user_id = $1
    `, [userId]);

    const loginRow = loginResult.rows[0] || {};
    const allTimeRow = allTimeResult.rows[0] || {};

    return {
      loginDaysTotal: parseInt(loginRow.login_days_total, 10) || 0,
      longestLoginStreak: parseInt(loginRow.longest_login_streak, 10) || 0,
      tradingDaysTotal: tradingDates.length,
      longestTradingStreak,
      longestWinStreak,
      longestLossStreak,
      allTime: {
        currentLoginStreak: parseInt(allTimeRow.current_login_streak_days, 10) || 0,
        longestLoginStreak: parseInt(allTimeRow.longest_login_streak_days, 10) || 0,
        currentTradingStreak: parseInt(allTimeRow.current_trading_streak_days, 10) || 0,
        longestTradingStreak: parseInt(allTimeRow.longest_trading_streak_days, 10) || 0
      }
    };
  }

  /**
   * Calculate consecutive trading day streak, skipping weekends and US market holidays
   */
  static calculateTradingDayStreak(tradingDates, year) {
    if (tradingDates.length === 0) return 0;
    if (tradingDates.length === 1) return 1;

    const holidays = YearWrappedService.getMarketHolidays(year);

    const toLocalDateStr = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const isMarketOpen = (date) => {
      const dayOfWeek = date.getDay();
      if (dayOfWeek === 0 || dayOfWeek === 6) return false;
      if (holidays.has(toLocalDateStr(date))) return false;
      return true;
    };

    const getNextTradingDay = (date) => {
      const next = new Date(date);
      next.setDate(next.getDate() + 1);
      while (!isMarketOpen(next)) {
        next.setDate(next.getDate() + 1);
        if (next - date > 10 * 24 * 60 * 60 * 1000) break;
      }
      return next;
    };

    const sortedDates = [...tradingDates].sort((a, b) => a - b);

    let longestStreak = 1;
    let currentStreak = 1;

    for (let i = 1; i < sortedDates.length; i++) {
      const prevDate = new Date(sortedDates[i - 1]);
      prevDate.setHours(0, 0, 0, 0);

      const currDate = new Date(sortedDates[i]);
      currDate.setHours(0, 0, 0, 0);

      const expectedNextTradingDay = getNextTradingDay(prevDate);
      expectedNextTradingDay.setHours(0, 0, 0, 0);

      if (currDate.getTime() === expectedNextTradingDay.getTime()) {
        currentStreak++;
      } else {
        longestStreak = Math.max(longestStreak, currentStreak);
        currentStreak = 1;
      }
    }

    return Math.max(longestStreak, currentStreak);
  }

  /**
   * US market holidays on the days they are observed: a Saturday holiday closes
   * the Friday before and a Sunday holiday the Monday after. A Saturday New
   * Year's Day is not observed.
   */
  static getMarketHolidays(year) {
    const observed = (month, day) => {
      const date = new Date(Date.UTC(year, month - 1, day));
      const shift = { 0: 1, 6: -1 }[date.getUTCDay()] || 0;
      date.setUTCDate(date.getUTCDate() + shift);
      return date.toISOString().slice(0, 10);
    };
    return new Set([
      observed(1, 1),
      YearWrappedService.getNthWeekdayOfMonth(year, 0, 1, 3),
      YearWrappedService.getNthWeekdayOfMonth(year, 1, 1, 3),
      YearWrappedService.getGoodFriday(year),
      YearWrappedService.getLastWeekdayOfMonth(year, 4, 1),
      // Juneteenth became a market holiday in 2022.
      year >= 2022 ? observed(6, 19) : null,
      observed(7, 4),
      YearWrappedService.getNthWeekdayOfMonth(year, 8, 1, 1),
      YearWrappedService.getNthWeekdayOfMonth(year, 10, 4, 4),
      observed(12, 25)
    ].filter(date => date && date.startsWith(String(year))));
  }

  /**
   * Get the nth weekday of a month (e.g., 3rd Monday)
   */
  static getNthWeekdayOfMonth(year, month, weekday, n) {
    const date = new Date(year, month, 1);
    let count = 0;

    while (count < n) {
      if (date.getDay() === weekday) {
        count++;
        if (count === n) break;
      }
      date.setDate(date.getDate() + 1);
    }

    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  /**
   * Get the last weekday of a month (e.g., last Monday of May)
   */
  static getLastWeekdayOfMonth(year, month, weekday) {
    const date = new Date(year, month + 1, 0);
    while (date.getDay() !== weekday) {
      date.setDate(date.getDate() - 1);
    }
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  /**
   * Calculate Good Friday (2 days before Easter Sunday)
   */
  static getGoodFriday(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
    const day = ((h + l - 7 * m + 114) % 31) + 1;

    const easter = new Date(year, month, day);
    const goodFriday = new Date(easter);
    goodFriday.setDate(goodFriday.getDate() - 2);

    return `${goodFriday.getFullYear()}-${String(goodFriday.getMonth() + 1).padStart(2, '0')}-${String(goodFriday.getDate()).padStart(2, '0')}`;
  }

  /**
   * Longest win and loss runs from trades in exit-time order, using the
   * shared streak walker (breakeven trades neither extend nor end a run).
   * Respects trade.outcome ('win' | 'loss' | 'breakeven') when provided,
   * falling back to raw pnl sign for legacy callers.
   */
  static calculateTradeStreaks(trades) {
    const { walkRuns } = require('./winLossStreaks');
    const items = (trades || []).map(trade => {
      let outcome = trade.outcome;
      const pnl = parseFloat(trade.pnl);
      if (!outcome) {
        outcome = pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven';
      }
      return { outcome, pnl: Number.isFinite(pnl) ? pnl : 0, date: null };
    });
    const { longestWin, longestLoss } = walkRuns(items);
    return { longestWinStreak: longestWin.length, longestLossStreak: longestLoss.length };
  }

  /**
   * Get year-over-year comparison
   */
  static async getYearOverYearComparison(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    const prevYear = year - 1;
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    const result = await db.query(`
      SELECT
        EXTRACT(YEAR FROM ${day}) as year,
        COUNT(*) as total_trades,
        COALESCE(SUM(${fxUsd('pnl', '')}), 0) as total_pnl,
        CASE WHEN COUNT(*) > 0
          THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
          ELSE 0
        END as win_rate
      FROM trades
      WHERE user_id = $1
        AND EXTRACT(YEAR FROM ${day}) IN ($2, $3)
        AND ${closedTradeSql}
      GROUP BY year
      ORDER BY year
    `, [userId, prevYear, year]);

    const yearData = {};
    for (const row of result.rows) {
      yearData[parseInt(row.year, 10)] = {
        totalTrades: parseInt(row.total_trades, 10),
        totalPnL: parseFloat(row.total_pnl),
        winRate: parseFloat(row.win_rate)
      };
    }

    const currentYearData = yearData[year];
    const prevYearData = yearData[prevYear];

    if (!currentYearData) {
      return { hasPreviousYear: false };
    }

    if (!prevYearData) {
      return {
        hasPreviousYear: false,
        currentYear: currentYearData
      };
    }

    const pnlGrowthPercent = prevYearData.totalPnL !== 0
      ? ((currentYearData.totalPnL - prevYearData.totalPnL) / Math.abs(prevYearData.totalPnL)) * 100
      : null;

    const tradeGrowthPercent = prevYearData.totalTrades !== 0
      ? ((currentYearData.totalTrades - prevYearData.totalTrades) / prevYearData.totalTrades) * 100
      : null;

    return {
      hasPreviousYear: true,
      previousYearPnL: prevYearData.totalPnL,
      currentYearPnL: currentYearData.totalPnL,
      pnlGrowthPercent,
      previousYearTrades: prevYearData.totalTrades,
      currentYearTrades: currentYearData.totalTrades,
      tradeGrowthPercent,
      previousYearWinRate: prevYearData.winRate,
      currentYearWinRate: currentYearData.winRate,
      winRateChange: currentYearData.winRate - prevYearData.winRate
    };
  }

  /**
   * Get monthly breakdown for the year
   */
  static async getMonthlyBreakdown(userId, year, precomputedBe = null, timezone = 'UTC') {
    const day = tradeDayExpr(timezone);
    let be = precomputedBe;
    if (!be) {
      const { getBreakevenToleranceConfig } = require('../utils/breakeven');
      be = buildBreakevenPredicate(await getBreakevenToleranceConfig(userId));
    }

    const result = await db.query(`
      SELECT
        EXTRACT(MONTH FROM ${day}) as month,
        COUNT(*) as total_trades,
        COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) as wins,
        COUNT(*) FILTER (WHERE ${be.isNot} AND pnl < 0) as losses,
        COALESCE(SUM(${fxUsd('pnl', '')}), 0) as total_pnl,
        COALESCE(AVG(${fxUsd('pnl', '')}), 0) as avg_pnl,
        MAX(${fxUsd('pnl', '')}) as best_trade,
        MIN(${fxUsd('pnl', '')}) as worst_trade,
        CASE WHEN COUNT(*) > 0
          THEN (COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::float / COUNT(*) * 100)
          ELSE 0
        END as win_rate
      FROM trades
      WHERE user_id = $1
        AND EXTRACT(YEAR FROM ${day}) = $2
        AND ${closedTradeSql}
      GROUP BY month
      ORDER BY month
    `, [userId, year]);

    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];

    const monthlyData = [];
    const monthMap = {};

    for (const row of result.rows) {
      const m = parseInt(row.month, 10);
      monthMap[m] = {
        month: m,
        monthName: monthNames[m - 1],
        trades: parseInt(row.total_trades, 10),
        wins: parseInt(row.wins, 10),
        losses: parseInt(row.losses, 10),
        pnl: parseFloat(row.total_pnl),
        avgPnl: parseFloat(row.avg_pnl),
        bestTrade: parseFloat(row.best_trade),
        worstTrade: parseFloat(row.worst_trade),
        winRate: parseFloat(row.win_rate)
      };
    }

    for (let i = 1; i <= 12; i++) {
      monthlyData.push(monthMap[i] || {
        month: i,
        monthName: monthNames[i - 1],
        trades: 0,
        wins: 0,
        losses: 0,
        pnl: 0,
        avgPnl: 0,
        bestTrade: null,
        worstTrade: null,
        winRate: 0
      });
    }

    return monthlyData;
  }
}

module.exports = YearWrappedService;
