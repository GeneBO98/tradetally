const { hasOwnQuoteSql } = require('../utils/ownQuote');
const { riskAmountSql, positionRSql } = require('../utils/riskSql');
const { realTradeSql } = require('../utils/sampleDataSql');
// TradeQueries — single seam for filtering trade data.
//
// Owns the WHERE-clause + parameter construction for trade list and analytics
// queries. Replaces what used to be duplicated across Trade.findByUser and
// Trade.getAnalytics, where the two paths had silently drifted (e.g., broker
// filter applied twice in analytics, missing CUSIP fallback, sector emitted
// as LEFT JOIN vs EXISTS).
//
// Anything that needs to query trades by user filters should go through this
// module. Adding a new filter is a one-place edit in `_buildWhereClause`.

const db = require('../config/database');
const Trade = require('../models/Trade');
const { getUserTimezone } = require('../utils/timezone');
const { tradeDaySql, getReportTimezone } = require('../utils/tradeDay');
const { reportingAccountSql } = require('../utils/reportingAccounts');
const { buildTradeDateRangeClause } = require('../utils/tradeDateFilter');
const { buildExecutionDailyPnlRows } = require('../utils/executionPnlByDate');
const { fxUsd } = require('../utils/tradeFx');
const { restrictFiltersToTier } = require('../utils/tradeFilters');
const { computeStreaks, buildStreakRowsSql } = require('./winLossStreaks');

// v2: adds `streaks` (canonical win/loss streaks).
// v3: adds `expectancy` and `payoff_ratio`; position R is dollar-weighted.
const ANALYTICS_PAYLOAD_VERSION = 'v3';

async function timedDbQuery(label, query, values = []) {
  const startedAt = Date.now();
  try {
    const result = await db.query(query, values);
    console.log(`[PERF] ${label} took ${Date.now() - startedAt}ms (${result.rowCount ?? result.rows?.length ?? 0} rows)`);
    return result;
  } catch (error) {
    console.warn(`[PERF] ${label} failed after ${Date.now() - startedAt}ms: ${error.message}`);
    throw error;
  }
}

// Heavy JSONB columns excluded from the trade LIST query. They can be
// hundreds of KB per page of 50 rows and nothing on the list path reads them:
// the web list, iOS, and Android decode none of these, and the detail view
// (getTrade -> Trade.findById) still returns the full row.
//
// Deliberately KEPT in the list: `executions` (remaining-open-quantity calc in
// enrichOpenTradePnL + decoded by iOS) and `quality_metrics` (setupQuality).
// The list's news badge only needs a count, so findByUser emits a computed
// `news_event_count` instead of the news_events payload.
const TRADE_LIST_EXCLUDED_COLUMNS = new Set([
  'news_events',
  'take_profit_targets',
  'risk_level_history',
  'target_hit_analysis',
  'updated_targets',
  'classification_metadata'
]);

// Column list is discovered from information_schema so migrations that add
// columns don't silently drop them from list responses. Short TTL because
// ensurePostExitSchema can add columns at runtime.
let tradeListColumnsCache = null;

async function getTradeListSelectColumns() {
  const now = Date.now();
  if (tradeListColumnsCache && tradeListColumnsCache.expiresAt > now) {
    return tradeListColumnsCache.select;
  }

  const result = await db.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'trades'
    ORDER BY ordinal_position
  `);

  const select = result.rows
    .map(row => row.column_name)
    .filter(column => !TRADE_LIST_EXCLUDED_COLUMNS.has(column))
    .map(column => `t."${column}"`)
    .join(', ');

  tradeListColumnsCache = { select, expiresAt: now + 5 * 60 * 1000 };
  return select;
}

function derivedRValueSql(alias = 't') {
  const riskAmount = riskAmountSql(alias);
  return `CASE
    WHEN ${alias}.pnl IS NOT NULL
      AND ${alias}.quantity IS NOT NULL
      AND ${alias}.quantity > 0
      AND ${riskAmount} > 0
      THEN ${alias}.pnl / ${riskAmount}
    ELSE NULL
  END`;
}

// A dollar-based setting supplies a default stop, not an override for a valid
// trade-specific stop. Prefer the normal stop-derived R calculation and fall
// back to pnl/default-dollar-risk only when the stored stop cannot define a
// positive risk (for example, after it is trailed through entry). `dollarRisk`
// is a server-side validated number, never raw query input.
function derivedRValueWithDollarFallbackSql(alias, dollarRisk) {
  return `COALESCE(
    (${derivedRValueSql(alias)}),
    CASE
      WHEN ${alias}.pnl IS NOT NULL
        THEN ${alias}.pnl / ${dollarRisk}
      ELSE NULL
    END
  )`;
}

class TradeQueries {
  // Internal: builds the WHERE clause and parameter array for a filter spec.
  // Returns { whereClause, values, paramCount, needsSectorOuterJoin }.
  //   - needsSectorOuterJoin: hint for callers that select sector data — they
  //     must add a LEFT JOIN symbol_categories sc in the outer query.
  //     The WHERE clause itself uses EXISTS subqueries for sector filtering,
  //     so this flag is purely about the SELECT list.
  //
  // Sample trades (tag 'sample', seeded by SampleDataService for new users on
  // billing-enabled instances) are treated as normal trades by this builder.
  // Users remove them via the "Remove sample data" action or by deleting them
  // individually like any other trade.
  static async _buildWhereClause(userId, filters = {}, report_timezone = null) {
    // Advanced filters (days of week, hold time, P&L/price ranges, quality,
    // news, sectors, ...) are Pro-only. Every request path - trade list,
    // counts, exports, analytics, Trade Management, v1 - builds its WHERE
    // clause here, so this is the single enforcement point. No-op (and no
    // tier lookup) when no advanced filter is set.
    filters = await restrictFiltersToTier(userId, filters || {});
    const values = [userId];
    let paramCount = 2;
    let whereClause = `WHERE t.user_id = $1`;
    let needsSectorOuterJoin = false;

    // Account reporting is opt-out. Managed accounts with
    // include_in_reports = false stay in the database and can be requested
    // explicitly for history, but do not affect default lists, metrics, or
    // charts. Unmanaged/unsorted trades remain part of the default population.
    if (filters.includeArchived !== true) {
      whereClause += ` AND ${reportingAccountSql('t')}`;
    }

    if (filters.excludeSample === true) {
      whereClause += ` AND ${realTradeSql('t')}`;
    }

    if (filters.symbol) {
      if (filters.symbolExact) {
        whereClause += ` AND (
          UPPER(t.symbol) = $${paramCount} OR
          t.symbol IN (
            SELECT cm.cusip FROM cusip_mappings cm
            WHERE (cm.user_id = $1 OR cm.user_id IS NULL)
              AND UPPER(cm.ticker) = $${paramCount}
          )
        )`;
      } else {
        whereClause += ` AND (
          t.symbol ILIKE $${paramCount} || '%' OR
          t.symbol IN (
            SELECT DISTINCT
              CASE
                WHEN cm.ticker ILIKE $${paramCount} || '%' THEN cm.cusip
                WHEN cm.cusip = t.symbol AND cm.ticker ILIKE $${paramCount} || '%' THEN cm.cusip
                ELSE NULL
              END
            FROM cusip_mappings cm
            WHERE (cm.user_id = $1 OR cm.user_id IS NULL)
              AND (
                (cm.cusip = t.symbol AND cm.ticker ILIKE $${paramCount} || '%') OR
                (cm.ticker ILIKE $${paramCount} || '%')
              )
          )
        )`;
      }
      values.push(filters.symbol.toUpperCase());
      paramCount++;
    }

    const dateRange = buildTradeDateRangeClause(filters, paramCount);
    if (report_timezone && dateRange.clause) {
      // Trade search matches either endpoint. Completed-position statistics
      // belong to the local final exit day, including overnight positions.
      const day = tradeDaySql('t', `$${paramCount++}`);
      values.push(report_timezone);
      if (filters.startDate) {
        whereClause += ` AND ${day} >= $${paramCount++}::date`;
        values.push(filters.startDate);
      }
      if (filters.endDate) {
        whereClause += ` AND ${day} <= $${paramCount++}::date`;
        values.push(filters.endDate);
      }
    } else if (dateRange.clause) {
      whereClause += dateRange.clause;
      dateRange.params.forEach(v => values.push(v));
      paramCount += dateRange.params.length;
    }

    if (filters.exitStartDate) {
      whereClause += ` AND t.exit_time::date >= $${paramCount}`;
      values.push(filters.exitStartDate);
      paramCount++;
    }

    if (filters.exitEndDate) {
      whereClause += ` AND t.exit_time::date <= $${paramCount}`;
      values.push(filters.exitEndDate);
      paramCount++;
    }

    if (filters.needs_review) {
      whereClause += ' AND t.import_warnings IS NOT NULL';
    }

    if (filters.importId) {
      whereClause += ` AND t.import_id = $${paramCount}`;
      values.push(filters.importId);
      paramCount++;
    }

    if (filters.tags && filters.tags.length > 0) {
      whereClause += ` AND t.tags && $${paramCount}`;
      values.push(filters.tags);
      paramCount++;
    }

    if (filters.strategies && filters.strategies.length > 0) {
      const placeholders = filters.strategies.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND t.strategy IN (${placeholders})`;
      filters.strategies.forEach(s => values.push(s));
      paramCount += filters.strategies.length;
    }

    if (filters.setups && filters.setups.length > 0) {
      const placeholders = filters.setups.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND t.setup IN (${placeholders})`;
      filters.setups.forEach(s => values.push(s));
      paramCount += filters.setups.length;
    }

    const sectorCondition = (names, operator) => {
      const classified = `EXISTS (SELECT 1 FROM symbol_categories sc WHERE sc.symbol = t.symbol AND sc.finnhub_industry ${operator})`;
      if (!names.includes('Index ETFs') && !names.includes('Unclassified')) return classified;
      return `(${classified} OR (
        NOT EXISTS (SELECT 1 FROM symbol_categories sc WHERE sc.symbol=t.symbol AND NULLIF(sc.finnhub_industry, '') IS NOT NULL)
        AND (CASE WHEN UPPER(t.symbol) IN ('SPY','QQQ') THEN 'Index ETFs' ELSE 'Unclassified' END) ${operator}
      ))`;
    };

    if (filters.sectors && filters.sectors.length > 0) {
      needsSectorOuterJoin = true;
      const placeholders = filters.sectors.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ' AND ' + sectorCondition(filters.sectors, `IN (${placeholders})`);
      filters.sectors.forEach(s => values.push(s));
      paramCount += filters.sectors.length;
    }

    if (filters.sector) {
      needsSectorOuterJoin = true;
      whereClause += ' AND ' + sectorCondition([filters.sector], `= $${paramCount}`);
      values.push(filters.sector);
      paramCount++;
    }

    if (filters.hasNews !== undefined && filters.hasNews !== '' && filters.hasNews !== null) {
      if (filters.hasNews === 'true' || filters.hasNews === true || filters.hasNews === 1 || filters.hasNews === '1') {
        whereClause += ` AND t.has_news = true`;
      } else if (filters.hasNews === 'false' || filters.hasNews === false || filters.hasNews === 0 || filters.hasNews === '0') {
        whereClause += ` AND (t.has_news = false OR t.has_news IS NULL)`;
      }
    }

    if (filters.side) {
      whereClause += ` AND t.side = $${paramCount}`;
      values.push(filters.side);
      paramCount++;
    }

    if (filters.minPrice !== undefined && filters.minPrice !== null && filters.minPrice !== '') {
      whereClause += ` AND t.entry_price >= $${paramCount}`;
      values.push(filters.minPrice);
      paramCount++;
    }

    if (filters.maxPrice !== undefined && filters.maxPrice !== null && filters.maxPrice !== '') {
      whereClause += ` AND t.entry_price <= $${paramCount}`;
      values.push(filters.maxPrice);
      paramCount++;
    }

    if (filters.minQuantity !== undefined && filters.minQuantity !== null && filters.minQuantity !== '') {
      whereClause += ` AND t.quantity >= $${paramCount}`;
      values.push(filters.minQuantity);
      paramCount++;
    }

    if (filters.maxQuantity !== undefined && filters.maxQuantity !== null && filters.maxQuantity !== '') {
      whereClause += ` AND t.quantity <= $${paramCount}`;
      values.push(filters.maxQuantity);
      paramCount++;
    }

    if (filters.status === 'pending') {
      whereClause += ` AND t.entry_price IS NULL`;
    } else if (filters.status === 'open') {
      whereClause += ` AND t.entry_price IS NOT NULL AND t.exit_price IS NULL`;
    } else if (filters.status === 'closed') {
      whereClause += ` AND t.exit_price IS NOT NULL`;
    }

    if (filters.minPnl !== undefined && filters.minPnl !== null && filters.minPnl !== '') {
      whereClause += ` AND t.pnl >= $${paramCount}`;
      values.push(filters.minPnl);
      paramCount++;
    }

    if (filters.maxPnl !== undefined && filters.maxPnl !== null && filters.maxPnl !== '') {
      whereClause += ` AND t.pnl <= $${paramCount}`;
      values.push(filters.maxPnl);
      paramCount++;
    }

    // Breakeven is judged on GROSS P&L (price only), so a trade scratched at
    // entry isn't miscounted as a loss purely because of commissions/fees. The
    // per-user tolerance widens "breakeven" either by a fixed dollar amount or
    // by N ticks scaled per instrument. Wins/losses are decided by NET P&L among
    // the non-breakeven trades.
    if (filters.pnlType) {
      const { getBreakevenToleranceConfig, breakevenPredicate } = require('../utils/breakeven');
      const config = filters.breakevenToleranceConfig !== undefined
        ? filters.breakevenToleranceConfig
        : await getBreakevenToleranceConfig(userId);
      const be = breakevenPredicate({
        gross: '(t.pnl + COALESCE(t.commission, 0) + COALESCE(t.fees, 0))',
        tickSize: 't.tick_size',
        pointValue: 't.point_value',
        quantity: 't.quantity',
        underlying: 't.underlying_asset'
      }, config);
      if (filters.pnlType === 'profit' || filters.pnlType === 'positive') {
        whereClause += ` AND ${be.isNot} AND t.pnl > 0`;
      } else if (filters.pnlType === 'loss' || filters.pnlType === 'negative') {
        whereClause += ` AND ${be.isNot} AND t.pnl < 0`;
      } else if (filters.pnlType === 'breakeven') {
        whereClause += ` AND ${be.is}`;
      }
    }

    if (filters.daysOfWeek && filters.daysOfWeek.length > 0) {
      const userTimezone = (await getUserTimezone(userId)) || 'UTC';
      const placeholders = filters.daysOfWeek.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND extract(dow from (t.entry_time AT TIME ZONE $${paramCount + filters.daysOfWeek.length})) IN (${placeholders})`;
      filters.daysOfWeek.forEach(d => values.push(d));
      values.push(userTimezone);
      paramCount += filters.daysOfWeek.length + 1;
    }

    if (filters.market_sessions && filters.market_sessions.length > 0) {
      const allowedSessions = ['pre_market', 'regular', 'post_market'];
      const marketSessions = filters.market_sessions.filter(session => allowedSessions.includes(session));

      if (marketSessions.length > 0) {
        whereClause += ` AND extract(isodow from (t.entry_time AT TIME ZONE 'America/New_York')) BETWEEN 1 AND 5`;
        whereClause += ` AND CASE
          WHEN (t.entry_time AT TIME ZONE 'America/New_York')::time < TIME '09:30:00' THEN 'pre_market'
          WHEN (t.entry_time AT TIME ZONE 'America/New_York')::time < TIME '16:00:00' THEN 'regular'
          ELSE 'post_market'
        END = ANY($${paramCount}::text[])`;
        values.push(marketSessions);
        paramCount++;
      }
    }

    if (filters.instrumentTypes && filters.instrumentTypes.length > 0) {
      const placeholders = filters.instrumentTypes.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND t.instrument_type IN (${placeholders})`;
      filters.instrumentTypes.forEach(t => values.push(t));
      paramCount += filters.instrumentTypes.length;
    }

    if (filters.optionTypes && filters.optionTypes.length > 0) {
      const placeholders = filters.optionTypes.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND t.option_type IN (${placeholders})`;
      filters.optionTypes.forEach(t => values.push(t));
      paramCount += filters.optionTypes.length;
    }

    // Broker filter — applied ONCE. Old code in getAnalytics applied it twice
    // due to two near-duplicate blocks; that's the intentional drift fix.
    if (filters.brokers) {
      const brokerList = String(filters.brokers).split(',').map(b => b.trim()).filter(Boolean);
      if (brokerList.length > 0) {
        whereClause += ` AND t.broker = ANY($${paramCount}::text[])`;
        values.push(brokerList);
        paramCount++;
      }
    } else if (filters.broker) {
      whereClause += ` AND t.broker = $${paramCount}`;
      values.push(filters.broker);
      paramCount++;
    }

    if (filters.accounts && filters.accounts.length > 0) {
      if (filters.accounts.includes('__unsorted__')) {
        whereClause += ` AND (t.account_identifier IS NULL OR t.account_identifier = '')`;
      } else {
        const placeholders = filters.accounts.map((_, i) => `$${paramCount + i}`).join(',');
        whereClause += ` AND t.account_identifier IN (${placeholders})`;
        filters.accounts.forEach(a => values.push(a));
        paramCount += filters.accounts.length;
      }
    }

    if (filters.qualityGrades && filters.qualityGrades.length > 0) {
      const placeholders = filters.qualityGrades.map((_, i) => `$${paramCount + i}`).join(',');
      whereClause += ` AND t.quality_grade IN (${placeholders})`;
      filters.qualityGrades.forEach(g => values.push(g));
      paramCount += filters.qualityGrades.length;
    }

    // Playbook review status. Same predicate as
    // Playbook.getTradeReviewSummaries (the trade list's Playbook Review
    // column), so the filter and the column always agree.
    if (filters.playbook_review === 'reviewed' || filters.playbook_review === 'unreviewed') {
      const { isPositionGroupingEnabled, positionGroupKeySql } = require('../utils/positionGrouping');
      const existence = filters.playbook_review === 'reviewed' ? 'EXISTS' : 'NOT EXISTS';
      if (await isPositionGroupingEnabled(userId)) {
        whereClause += ` AND ${existence} (
          SELECT 1 FROM trade_playbook_reviews tpr
          INNER JOIN trades leg ON leg.id = tpr.trade_id AND leg.user_id = tpr.user_id
          WHERE tpr.user_id = t.user_id AND tpr.review_type = 'adherence'
            AND ${positionGroupKeySql('leg')} = ${positionGroupKeySql('t')}
        )`;
      } else {
        whereClause += ` AND ${existence} (SELECT 1 FROM trade_playbook_reviews tpr WHERE tpr.trade_id = t.id AND tpr.user_id = t.user_id AND tpr.review_type = 'adherence')`;
      }
    }

    if (filters.holdTime) {
      whereClause += Trade.getHoldTimeFilter(filters.holdTime);
    }

    if (filters.hasRValue !== undefined && filters.hasRValue !== '' && filters.hasRValue !== null) {
      if (filters.hasRValue === 'true' || filters.hasRValue === true || filters.hasRValue === '1') {
        whereClause += ` AND t.stop_loss IS NOT NULL`;
      }
    }

    // Strategy single-value filter uses the time-range mapping from
    // Trade.getStrategyFilter (e.g., 'scalper' → < 15 min hold). This was
    // previously only applied in findByUser; getAnalytics did plain equality.
    // Unified to time-range mapping; for tag-based equality, callers should
    // pass `strategies: [name]` instead.
    if (filters.strategy && (!filters.strategies || filters.strategies.length === 0)) {
      whereClause += Trade.getStrategyFilter(filters.strategy);
    }

    return { whereClause, values, paramCount, needsSectorOuterJoin };
  }

  // Find trades for a user matching the given filters.
  static async findByUser(userId, filters = {}) {
    const startTime = Date.now();
    console.log('[PERF] findByUser started for user:', userId);

    const { whereClause, values, paramCount: pcAfterWhere, needsSectorOuterJoin } =
      await this._buildWhereClause(userId, filters);

    let paramCount = pcAfterWhere;
    let subquery = `SELECT t.id FROM trades t`;
    if (needsSectorOuterJoin) {
      subquery += ` LEFT JOIN symbol_categories sc ON t.symbol = sc.symbol`;
    }
    // Rank the entire filtered set before pagination, then preserve that
    // order after the enrichment joins. Only fixed SQL fragments are used.
    let order = 't.entry_time DESC NULLS LAST, t.id DESC';
    if (filters.sortBy === 'pnl' || filters.sortBy === 'grossPnl') {
      const direction = filters.sortOrder === 'desc' ? 'DESC' : 'ASC';
      const amount = filters.sortBy === 'grossPnl'
        ? `${fxUsd('pnl')} + COALESCE(${fxUsd('commission')},0) + COALESCE(${fxUsd('fees')},0)`
        : fxUsd('pnl');
      order = `CASE WHEN t.exit_time IS NOT NULL OR t.exit_price IS NOT NULL THEN ${amount} END ${direction} NULLS LAST, ${order}`;
    }
    subquery += ` ${whereClause} ORDER BY ${order}`;

    if (filters.limit) {
      subquery += ` LIMIT $${paramCount}`;
      values.push(filters.limit);
      paramCount++;
    }
    if (filters.offset) {
      subquery += ` OFFSET $${paramCount}`;
      values.push(filters.offset);
      paramCount++;
    }

    const listColumns = await getTradeListSelectColumns();

    const mainQuery = `
      SELECT ${listColumns},
        CASE WHEN jsonb_typeof(t.news_events) = 'array' THEN jsonb_array_length(t.news_events) ELSE 0 END as news_event_count,
        pm.current_price,
        pm.last_updated as current_price_updated_at,
        array_agg(DISTINCT ta.file_url) FILTER (WHERE ta.id IS NOT NULL) as attachment_urls,
        (SELECT array_agg(tch.chart_url ORDER BY tch.uploaded_at ASC) FROM trade_charts tch WHERE tch.trade_id = t.id) as chart_urls,
        count(DISTINCT tc.id)::integer as comment_count,
        COALESCE(NULLIF(sc.finnhub_industry, ''), CASE WHEN UPPER(t.symbol) IN ('SPY','QQQ') THEN 'Index ETFs' ELSE 'Unclassified' END) as sector,
        sc.company_name as company_name,
        tpg.detected_strategy as group_detected_strategy,
        tpg.leg_count as group_leg_count
      FROM (${subquery}) AS trade_ids
      INNER JOIN trades t ON t.id = trade_ids.id
      LEFT JOIN price_monitoring pm ON pm.symbol = t.symbol AND ${hasOwnQuoteSql('t')}
      LEFT JOIN trade_attachments ta ON t.id = ta.trade_id
      LEFT JOIN trade_comments tc ON t.id = tc.trade_id
      LEFT JOIN symbol_categories sc ON t.symbol = sc.symbol
      LEFT JOIN trade_position_groups tpg ON t.position_group_id = tpg.id
      GROUP BY t.id, pm.current_price, pm.last_updated, sc.finnhub_industry, sc.company_name, tpg.detected_strategy, tpg.leg_count
      ORDER BY ${order}
    `;

    const queryStartTime = Date.now();
    const result = await db.query(mainQuery, values);
    const queryEndTime = Date.now();
    console.log('[PERF] findByUser query took:', queryEndTime - queryStartTime, 'ms, returned', result.rows.length, 'rows');
    console.log('[PERF] findByUser total time:', queryEndTime - startTime, 'ms');
    return result.rows;
  }

  // Prepare the row query separately so dashboard queries can run in parallel
  // and the yearly report can reuse the exact same attribution and FX logic.
  static async prepareDailyQuery(userId, filters, userTimezone, groupByPosition, dollarRisk, breakevenConfig, { bucket = null } = {}) {
    const { POSITION_GROUP_KEY } = require('../utils/positionGrouping');
    const derivedRValue = dollarRisk
      ? derivedRValueWithDollarFallbackSql('t', dollarRisk)
      : derivedRValueSql('t');
    // Daily P&L is attributed to actual exit executions, not the position's
    // single stored trade_date. Remove only the top-level date range from this
    // row fetch so a position opened before the selected window can still
    // contribute a partial exit inside it; buildExecutionDailyPnlRows applies
    // the requested range to each realized execution afterward.
    const dailyFilters = {
      ...filters,
      startDate: undefined,
      endDate: undefined,
      breakevenToleranceConfig: breakevenConfig
    };
    const {
      whereClause: dailyWhereClause,
      values: dailyValues
    } = await this._buildWhereClause(userId, dailyFilters);
    const dailyQueryValues = [...dailyValues];
    let dailyCandidateDateClause = '';

    if (filters.startDate || filters.endDate) {
      const startParam = filters.startDate ? dailyQueryValues.length + 1 : null;
      if (filters.startDate) dailyQueryValues.push(filters.startDate);
      const endParam = filters.endDate ? dailyQueryValues.length + 1 : null;
      if (filters.endDate) dailyQueryValues.push(filters.endDate);
      const timezoneParam = dailyQueryValues.length + 1;
      dailyQueryValues.push(userTimezone);

      const eventTimestamp = "COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime')";
      const eventDate = `CASE
        WHEN COALESCE(exec->>'exit_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$'
          THEN exec->>'exit_date'
        WHEN COALESCE(${eventTimestamp}, '') ~ '^\\d{4}-\\d{2}-\\d{2}'
          THEN SUBSTRING(${eventTimestamp} FROM 1 FOR 10)
        ELSE NULL
      END`;
      const rangeConditions = [];
      // Timestamp strings are screened by their ISO date prefix to avoid a bad
      // legacy value failing the whole query. Include one adjacent day on each
      // side so timezone conversion cannot exclude a valid boundary event; the
      // JS aggregator applies the exact user-timezone range afterward.
      if (startParam) rangeConditions.push(`event_date >= TO_CHAR($${startParam}::date - 1, 'YYYY-MM-DD')`);
      if (endParam) rangeConditions.push(`event_date <= TO_CHAR($${endParam}::date + 1, 'YYYY-MM-DD')`);
      const exitRangeConditions = [];
      if (startParam) {
        exitRangeConditions.push(`${tradeDaySql('t', `$${timezoneParam}`)} >= $${startParam}::date`);
      }
      if (endParam) {
        exitRangeConditions.push(`${tradeDaySql('t', `$${timezoneParam}`)} <= $${endParam}::date`);
      }

      dailyCandidateDateClause = ` AND (
        (${exitRangeConditions.join(' AND ')})
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END) AS arr(exec)
          CROSS JOIN LATERAL (SELECT ${eventDate} AS event_date) realized
          WHERE ${rangeConditions.join(' AND ')}
        )
      )`;
    }

    return async () => {
      const dailyPnLResult = await timedDbQuery('analytics.dailyPnLQuery', `
        SELECT
          t.id AS trade_id,
          t.symbol,
          t.side,
          t.pnl,
          t.commission,
          t.fees,
          t.entry_price,
          t.quantity,
          t.instrument_type,
          t.contract_size,
          t.point_value,
          t.underlying_asset,
          t.exit_time,
          t.exit_price,
          t.trade_date,
          t.executions,
          ${dollarRisk ? `COALESCE(${riskAmountSql('t')}, ${dollarRisk})` : riskAmountSql('t')} AS risk_amount,
          ${riskAmountSql('t')} AS stop_risk_amount,
          t.stop_loss,
          t.original_currency,
          t.exchange_rate,
          t.original_entry_price_currency,
          ${derivedRValue} AS derived_r_value,
          ${groupByPosition ? `(${POSITION_GROUP_KEY})` : 'NULL'} AS position_key
        FROM trades t
        ${dailyWhereClause}
        ${dailyCandidateDateClause}
        ORDER BY t.id
      `, dailyQueryValues);
      // Manual/API trades can store amounts in their original currency (import
      // conversion is best-effort); buildExecutionDailyPnlRows also reads money
      // out of the executions JSONB, so normalize those rows to USD in JS
      // before attribution. SQL aggregates above normalize via trade_amount_usd.
      const { getUsdRateMap, normalizeRowToUsd, tradeBaseCurrency } = require('../utils/tradeFx');
      const usdRates = dailyPnLResult.rows.some(row => tradeBaseCurrency(row) !== 'USD')
        ? await getUsdRateMap() : null;
      if (usdRates) {
        for (const row of dailyPnLResult.rows) normalizeRowToUsd(row, usdRates);
      }
      return buildExecutionDailyPnlRows(
        dailyPnLResult.rows,
        userTimezone,
        {
          startDate: filters.startDate,
          endDate: filters.endDate,
          groupByPosition,
          bucket
        }
      );
    };
  }

  // User settings that shape every analytics number. Shared by getAnalytics
  // and getRealizedPnlSeries so the Dashboard and Reports > Performance can
  // never resolve them differently.
  static async _analyticsSettings(userId) {
    const User = require('../models/User');
    const { configFromSettings } = require('../utils/breakeven');
    const settings = {
      useMedian: false,
      // Whole-trade win rate (issue #339): when the profile setting is on, the
      // completed_trades CTE collapses multi-leg positions opened together into
      // a single trade so the headline win rate / counts / profit factor are
      // measured per position. Total P&L is unchanged.
      groupByPosition: false,
      breakevenConfig: { mode: 'ticks', default: 0, byUnderlying: {} },
      // Dollar-based defaults are available as a fallback when a current stop
      // cannot define positive risk. Valid stops remain trade-specific.
      dollarRisk: null,
      userTimezone: 'UTC'
    };
    try {
      const userSettings = await User.getSettings(userId);
      settings.useMedian = userSettings?.statistics_calculation === 'median';
      settings.groupByPosition = userSettings?.analytics_position_grouping === true;
      settings.breakevenConfig = configFromSettings(userSettings);
      const stopLossDollars = parseFloat(userSettings?.default_stop_loss_dollars);
      if (userSettings?.default_stop_loss_type === 'dollar' && isFinite(stopLossDollars) && stopLossDollars > 0) {
        settings.dollarRisk = stopLossDollars;
      }
    } catch (error) {
      console.warn('Could not fetch user settings for analytics, using default (average):', error.message);
    }
    settings.userTimezone = await getReportTimezone(userId);
    return settings;
  }

  // The Dashboard's realized P&L series (partial exits included, each exit on
  // its local day) rolled up by `bucket`. Reports > Performance charts read
  // this so their totals and drawdown match the Dashboard tiles exactly.
  static async getRealizedPnlSeries(userId, filters = {}, { bucket = null } = {}) {
    const { groupByPosition, dollarRisk, breakevenConfig, userTimezone } = await this._analyticsSettings(userId);
    const query = await this.prepareDailyQuery(
      userId, filters, userTimezone, groupByPosition, dollarRisk, breakevenConfig, { bucket }
    );
    return query();
  }

  // Max drawdown over a realized series, peak starting at zero. Shared by the
  // Dashboard tile and the Performance drawdown chart.
  static drawdownSeries(rows) {
    let peak = 0;
    let peakR = 0;
    let maxDrawdown = 0;
    const series = rows.map((row) => {
      peak = Math.max(peak, row.cumulative_pnl);
      peakR = Math.max(peakR, row.cumulative_r_value);
      const drawdown = row.cumulative_pnl - peak;
      maxDrawdown = Math.min(maxDrawdown, drawdown);
      return {
        trade_date: row.trade_date,
        daily_pnl: row.daily_pnl,
        cumulative_pnl: row.cumulative_pnl,
        running_max_pnl: peak,
        drawdown,
        r_trade_count: row.r_trade_count,
        r_value_drawdown: row.cumulative_r_value - peakR
      };
    });
    return { series, maxDrawdown };
  }

  // Win/loss streaks (current + longest, by trade and by day) for any caller
  // outside getAnalytics: Risk Signals, Analytics overview, AI context, Year
  // Wrapped. Same query, rules and settings as getAnalytics().streaks. Pass
  // `settings` when the caller already loaded them to skip the lookups.
  static async getStreaks(userId, filters = {}, settings = {}) {
    const User = require('../models/User');
    const { configFromSettings } = require('../utils/breakeven');
    const { POSITION_GROUP_KEY } = require('../utils/positionGrouping');

    let { breakevenConfig, groupByPosition, timezone } = settings;
    if (breakevenConfig === undefined || groupByPosition === undefined) {
      let userSettings = null;
      try {
        userSettings = await User.getSettings(userId);
      } catch (error) {
        console.warn('Could not fetch user settings for streaks, using defaults:', error.message);
      }
      if (breakevenConfig === undefined) breakevenConfig = configFromSettings(userSettings);
      if (groupByPosition === undefined) groupByPosition = userSettings?.analytics_position_grouping === true;
    }
    if (!timezone) timezone = await getReportTimezone(userId);

    const { whereClause, values } = await this._buildWhereClause(userId, {
      ...filters,
      breakevenToleranceConfig: breakevenConfig
    }, timezone);
    const result = await timedDbQuery('streaks.streakRowsQuery', buildStreakRowsSql({
      whereClause,
      groupByPosition,
      breakevenConfig,
      positionGroupKey: POSITION_GROUP_KEY
    }), values);
    return computeStreaks(result.rows, { timezone, breakevenConfig });
  }

  static async getAnalytics(userId, filters = {}) {
    const analyticsStartedAt = Date.now();
    console.log('Getting analytics for user:', userId, 'with filters:', filters);

    const { breakevenPredicate, groupedBreakevenPredicate } = require('../utils/breakeven');
    const { POSITION_GROUP_KEY } = require('../utils/positionGrouping');
    const {
      useMedian,
      groupByPosition,
      breakevenConfig,
      dollarRisk,
      userTimezone
    } = await this._analyticsSettings(userId);

    // Pass the config we just fetched into the WHERE builder so it doesn't
    // re-query user settings for the pnlType filter.
    const { whereClause, values } = await this._buildWhereClause(userId, {
      ...filters,
      breakevenToleranceConfig: breakevenConfig
    }, userTimezone);
    const close_day = tradeDaySql('t', `$${values.length + 1}`);

    // Breakeven predicates: one over the completed_trades CTE aliases
    // (trade_pnl / trade_costs), one over the raw columns used by the daily query.
    // In position-grouping mode tick tolerance preserves the exact-net rule;
    // dollar tolerance applies to the combined position's gross P&L.
    const beCte = groupByPosition
      ? groupedBreakevenPredicate({
          gross: '(trade_pnl + trade_costs)',
          net: 'trade_pnl'
        }, breakevenConfig)
      : breakevenPredicate({
          gross: '(trade_pnl + trade_costs)',
          tickSize: 'tick_size',
          pointValue: 'point_value',
          quantity: 'quantity',
          underlying: 'underlying_asset'
        }, breakevenConfig);
    const beDaily = breakevenPredicate({
      gross: '(COALESCE(pnl, 0) + COALESCE(commission, 0) + COALESCE(fees, 0))',
      tickSize: 'tick_size',
      pointValue: 'point_value',
      quantity: 'quantity',
      underlying: 'underlying_asset'
    }, breakevenConfig);
    const beGroupedDaily = groupedBreakevenPredicate({
      gross: 'gross_pnl',
      net: 'pnl'
    }, breakevenConfig);

    const executionCountQuery = `
      SELECT COUNT(*) as execution_count
      FROM trades t
      ${whereClause}
    `;

    const derivedRValue = dollarRisk
      ? derivedRValueWithDollarFallbackSql('t', dollarRisk)
      : derivedRValueSql('t');

    const daily_query = await this.prepareDailyQuery(userId, filters, userTimezone, groupByPosition, dollarRisk, breakevenConfig);

    // The SQL conversion function looks up FX rates and cannot be inlined.
    // Avoid three function calls per USD trade in the full-history summary.
    const summaryAmount = column =>
      `CASE WHEN t.original_currency = 'USD' THEN t.${column} ELSE ${fxUsd(column)} END`;

    // Per-leg vs per-position completed_trades. The grouped form sums legs that
    // share account + underlying/symbol + entry_time into one synthetic trade.
    // Only columns referenced downstream are projected; the grouped beCte above
    // works on trade_pnl, so tick_size/point_value/quantity/underlying_asset are
    // not needed in grouped mode.
    const completedTradesCte = groupByPosition
      ? `completed_trades AS (
        SELECT
          MIN(symbol) as symbol,
          SUM(${summaryAmount('pnl')}) as trade_pnl,
          SUM(COALESCE(${summaryAmount('commission')}, 0) + COALESCE(${summaryAmount('fees')}, 0)) as trade_costs,
          AVG(pnl_percent) as avg_return_pct,
          MIN(trade_date) as first_trade_date,
          ${positionRSql('t', dollarRisk)} as r_value
        FROM trades t
        ${whereClause}
          AND exit_price IS NOT NULL
          AND pnl IS NOT NULL
        GROUP BY ${POSITION_GROUP_KEY}
      )`
      // Without MATERIALIZED, PostgreSQL inlines this CTE and repeats the
      // currency conversions for each aggregate and breakeven predicate.
      : `completed_trades AS MATERIALIZED (
        SELECT
          symbol,
          ${summaryAmount('pnl')} as trade_pnl,
          (COALESCE(${summaryAmount('commission')}, 0) + COALESCE(${summaryAmount('fees')}, 0)) as trade_costs,
          tick_size,
          point_value,
          quantity,
          underlying_asset,
          pnl_percent as avg_return_pct,
          trade_date as first_trade_date,
          ${derivedRValue} as r_value
        FROM trades t
        ${whereClause}
          AND exit_price IS NOT NULL
          AND pnl IS NOT NULL
      )`;

    const analyticsQuery = `
      WITH ${completedTradesCte},
      trade_stats AS (
        SELECT
          COUNT(*)::integer as total_trades,
          -- Breakeven = gross P&L within tolerance (exited ~at entry, ignoring
          -- commissions/fees). Wins/losses use NET P&L among the rest.
          COUNT(CASE WHEN ${beCte.isNot} AND trade_pnl > 0 THEN 1 END)::integer as winning_trades,
          COUNT(CASE WHEN ${beCte.isNot} AND trade_pnl < 0 THEN 1 END)::integer as losing_trades,
          COUNT(CASE WHEN ${beCte.is} THEN 1 END)::integer as breakeven_trades,
          SUM(trade_pnl) as total_pnl,
          SUM(trade_costs) as total_costs,
          ${useMedian
            ? `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY trade_pnl) as avg_pnl,
               PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY trade_pnl) FILTER (WHERE ${beCte.isNot} AND trade_pnl > 0) as avg_win,
               PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY trade_pnl) FILTER (WHERE ${beCte.isNot} AND trade_pnl < 0) as avg_loss,`
            : `AVG(trade_pnl) as avg_pnl,
               AVG(CASE WHEN ${beCte.isNot} AND trade_pnl > 0 THEN trade_pnl END) as avg_win,
               AVG(CASE WHEN ${beCte.isNot} AND trade_pnl < 0 THEN trade_pnl END) as avg_loss,`}
          -- Expectancy, payoff and Sharpe are defined on means, whichever
          -- average the user chose to see.
          AVG(trade_pnl) as expectancy,
          AVG(trade_pnl) FILTER (WHERE ${beCte.isNot} AND trade_pnl > 0)
            / ABS(AVG(trade_pnl) FILTER (WHERE ${beCte.isNot} AND trade_pnl < 0)) as payoff_ratio,
          MAX(trade_pnl) as best_trade,
          MIN(trade_pnl) as worst_trade,
          COUNT(DISTINCT symbol) as symbols_traded,
          COUNT(DISTINCT first_trade_date) as trading_days,
          AVG(avg_return_pct) as avg_return_pct,
          AVG(r_value) as avg_r_value,
          SUM(r_value) as total_r_value,
          STDDEV(trade_pnl) as pnl_stddev,
          SUM(CASE WHEN trade_pnl > 0 THEN trade_pnl ELSE 0 END) as total_gross_wins,
          SUM(CASE WHEN trade_pnl < 0 THEN trade_pnl ELSE 0 END) as total_gross_losses
        FROM completed_trades
      )
      SELECT
        ts.total_trades,
        ts.winning_trades,
        ts.losing_trades,
        ts.breakeven_trades,
        ts.total_pnl,
        ts.total_costs,
        ts.avg_pnl,
        ts.avg_win,
        ts.avg_loss,
        ts.best_trade,
        ts.worst_trade,
        ts.symbols_traded,
        ts.trading_days,
        ts.avg_return_pct,
        ts.avg_r_value,
        ts.total_r_value,
        ts.pnl_stddev,
        ts.expectancy,
        ts.payoff_ratio,
        CASE
          WHEN ts.total_gross_losses = 0 THEN
            CASE WHEN ts.total_gross_wins > 0 THEN 999.99 ELSE 0 END
          ELSE ABS(ts.total_gross_wins / ts.total_gross_losses)
        END as profit_factor,
        CASE
          WHEN ts.total_trades = 0 THEN 0
          ELSE (ts.winning_trades * 100.0 / ts.total_trades)
        END as win_rate,
        CASE
          WHEN (ts.winning_trades + ts.losing_trades) = 0 THEN 0
          ELSE (ts.winning_trades * 100.0 / (ts.winning_trades + ts.losing_trades))
        END as win_rate_excluding_breakeven,
        CASE
          WHEN ts.pnl_stddev = 0 OR ts.pnl_stddev IS NULL THEN 0
          ELSE (ts.expectancy / ts.pnl_stddev)
        END as sharpe_ratio
      FROM trade_stats ts
    `;

    const [
      executionResult,
      analyticsResult,
      symbolResult,
      dailyPnlRows,
      dailyWinRateResult,
      topTradesResult,
      bestWorstResult,
      streakRowsResult
    ] = await Promise.all([
      timedDbQuery('analytics.executionCountQuery', executionCountQuery, values),
      timedDbQuery('analytics.analyticsQuery', analyticsQuery, values),
      timedDbQuery('analytics.symbolBreakdownQuery', groupByPosition ? `
        -- Whole-trade mode: one row per position (multi-leg groups collapsed),
        -- keyed by underlying so option legs roll up under their underlying.
        -- Matches the grouped completed_trades semantics above so this
        -- widget's "Trades" column agrees with the Win Rate card's total.
        WITH positions AS (
          SELECT
            COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol,
            SUM(${fxUsd('pnl')}) as pnl,
            SUM(quantity) as volume
          FROM trades t
          ${whereClause}
            AND exit_price IS NOT NULL
            AND pnl IS NOT NULL
          GROUP BY COALESCE(NULLIF(underlying_symbol, ''), symbol), ${POSITION_GROUP_KEY}
        )
        SELECT
          symbol,
          COUNT(*) as trades,
          SUM(pnl) as total_pnl,
          AVG(pnl) as avg_pnl,
          COUNT(*) FILTER (WHERE pnl > 0) as wins,
          SUM(volume) as total_volume
        FROM positions
        GROUP BY symbol
        ORDER BY total_pnl DESC
        LIMIT 10
      ` : `
        -- One row per completed round-trip trade — matches analyticsQuery's
        -- completed_trades semantics so this widget's "Trades" column agrees
        -- with the Win Rate card's total. The old version pre-aggregated by
        -- (symbol, trade_date), which counted trading days per symbol instead
        -- of trades, hiding multiple intraday round-trips. See issue #330.
        SELECT
          symbol,
          COUNT(*) as trades,
          SUM(${fxUsd('pnl')}) as total_pnl,
          AVG(${fxUsd('pnl')}) as avg_pnl,
          COUNT(*) FILTER (WHERE pnl > 0) as wins,
          SUM(quantity) as total_volume
        FROM trades t
        ${whereClause}
          AND exit_price IS NOT NULL
          AND pnl IS NOT NULL
        GROUP BY symbol
        ORDER BY total_pnl DESC
        LIMIT 10
      `, values),
      daily_query(),
      timedDbQuery('analytics.dailyWinRateQuery', groupByPosition ? `
        -- Whole-trade mode: wins/losses counted per position, not per leg, so
        -- the Daily Win Rate & P/R Ratio widget matches the headline win rate.
        -- Tick mode uses exact net P&L for grouped positions; dollar mode uses
        -- the configured range around combined gross P&L.
        WITH positions AS (
          SELECT
            MAX(${close_day}) as trade_date,
            SUM(COALESCE(${fxUsd('pnl')}, 0)) as pnl,
            SUM(COALESCE(${fxUsd('pnl')}, 0) + COALESCE(${fxUsd('commission')}, 0) + COALESCE(${fxUsd('fees')}, 0)) as gross_pnl
          FROM trades t
          ${whereClause} AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL
          GROUP BY ${POSITION_GROUP_KEY}
        )
        SELECT
          trade_date,
          COUNT(*) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl > 0) as wins,
          COUNT(*) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl < 0) as losses,
          COUNT(*) FILTER (WHERE ${beGroupedDaily.is}) as breakeven,
          COUNT(*) as total_trades,
          CASE
            WHEN COUNT(*) > 0 THEN ROUND((COUNT(*) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl > 0)::decimal / COUNT(*)::decimal) * 100, 2)
            ELSE 0
          END as win_rate,
          CASE
            WHEN AVG(pnl) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl < 0) IS NULL THEN
              CASE WHEN AVG(pnl) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl > 0) IS NOT NULL THEN 999.99 ELSE 0 END
            ELSE ROUND(ABS(AVG(pnl) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl > 0) / AVG(pnl) FILTER (WHERE ${beGroupedDaily.isNot} AND pnl < 0))::numeric, 2)
          END as pl_ratio
        FROM positions
        GROUP BY 1
        HAVING COUNT(*) > 0
        ORDER BY trade_date
      ` : `
        SELECT
          ${close_day} as trade_date,
          COUNT(*) FILTER (WHERE ${beDaily.isNot} AND COALESCE(pnl, 0) > 0) as wins,
          COUNT(*) FILTER (WHERE ${beDaily.isNot} AND COALESCE(pnl, 0) < 0) as losses,
          COUNT(*) FILTER (WHERE ${beDaily.is}) as breakeven,
          COUNT(*) as total_trades,
          CASE
            WHEN COUNT(*) > 0 THEN ROUND((COUNT(*) FILTER (WHERE ${beDaily.isNot} AND COALESCE(pnl, 0) > 0)::decimal / COUNT(*)::decimal) * 100, 2)
            ELSE 0
          END as win_rate,
          CASE
            WHEN AVG(${fxUsd('pnl')}) FILTER (WHERE ${beDaily.isNot} AND pnl < 0) IS NULL THEN
              CASE WHEN AVG(${fxUsd('pnl')}) FILTER (WHERE ${beDaily.isNot} AND pnl > 0) IS NOT NULL THEN 999.99 ELSE 0 END
            ELSE ROUND(ABS(AVG(${fxUsd('pnl')}) FILTER (WHERE ${beDaily.isNot} AND pnl > 0) / AVG(${fxUsd('pnl')}) FILTER (WHERE ${beDaily.isNot} AND pnl < 0))::numeric, 2)
          END as pl_ratio
        FROM trades t
        ${whereClause} AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL
        GROUP BY 1
        HAVING COUNT(*) > 0
        ORDER BY trade_date
      `, [...values, userTimezone]),
      timedDbQuery('analytics.topTradesQuery', groupByPosition ? `
        -- Whole-trade mode (issue #339): rank combined positions, not legs, so a
        -- spread's hedge leg can't show up as a "worst trade" while its winning
        -- leg is a "best trade". Keyed by underlying for display so clicking a
        -- row navigates to all of its legs (the trade list symbol filter is a
        -- prefix match over OCC symbols). The group join stays outside the CTE:
        -- both tables have underlying_symbol, and POSITION_GROUP_KEY references
        -- unqualified trade columns.
        WITH positions AS (
          SELECT
            MIN(id::text) as id,
            MIN(COALESCE(NULLIF(underlying_symbol, ''), symbol)) as symbol,
            MIN(${fxUsd('entry_price')}) as entry_price,
            MAX(${fxUsd('exit_price')}) as exit_price,
            SUM(quantity) as quantity,
            SUM(${fxUsd('pnl')}) as pnl,
            MIN(trade_date) as trade_date,
            MIN(position_group_id::text) as position_group_id,
            COUNT(*) as actual_leg_count
          FROM trades t
          ${whereClause}
            AND exit_price IS NOT NULL
            AND pnl IS NOT NULL
          GROUP BY ${POSITION_GROUP_KEY}
        )
        (
          SELECT 'best' as type, p.id, p.symbol, p.entry_price, p.exit_price,
                 p.quantity, p.pnl, p.trade_date,
                 g.detected_strategy as group_detected_strategy,
                 CASE WHEN p.actual_leg_count > 1
                      THEN COALESCE(g.leg_count, p.actual_leg_count::integer) END as group_leg_count
          FROM positions p
          LEFT JOIN trade_position_groups g ON g.id = p.position_group_id::uuid
          WHERE p.pnl > 0
          ORDER BY p.pnl DESC
          LIMIT 5
        )
        UNION ALL
        (
          SELECT 'worst' as type, p.id, p.symbol, p.entry_price, p.exit_price,
                 p.quantity, p.pnl, p.trade_date,
                 g.detected_strategy as group_detected_strategy,
                 CASE WHEN p.actual_leg_count > 1
                      THEN COALESCE(g.leg_count, p.actual_leg_count::integer) END as group_leg_count
          FROM positions p
          LEFT JOIN trade_position_groups g ON g.id = p.position_group_id::uuid
          WHERE p.pnl < 0
          ORDER BY p.pnl ASC
          LIMIT 5
        )
      ` : `
        (
          SELECT 'best' as type, id, symbol, ${fxUsd('entry_price')} as entry_price, ${fxUsd('exit_price')} as exit_price,
                 quantity, ${fxUsd('pnl')} as pnl, trade_date
          FROM trades t
          ${whereClause} AND exit_price IS NOT NULL AND pnl IS NOT NULL AND pnl > 0
          ORDER BY ${fxUsd('pnl')} DESC
          LIMIT 5
        )
        UNION ALL
        (
          SELECT 'worst' as type, id, symbol, ${fxUsd('entry_price')} as entry_price, ${fxUsd('exit_price')} as exit_price,
                 quantity, ${fxUsd('pnl')} as pnl, trade_date
          FROM trades t
          ${whereClause} AND exit_price IS NOT NULL AND pnl IS NOT NULL AND pnl < 0
          ORDER BY ${fxUsd('pnl')} ASC
          LIMIT 5
        )
      `, values),
      timedDbQuery('analytics.bestWorstCardsQuery', groupByPosition ? `
        -- Whole-trade mode: same position collapsing as topTradesQuery above.
        WITH positions AS (
          SELECT
            MIN(id::text) as id,
            MIN(COALESCE(NULLIF(underlying_symbol, ''), symbol)) as symbol,
            SUM(${fxUsd('pnl')}) as pnl,
            MIN(trade_date) as trade_date
          FROM trades t
          ${whereClause}
            AND exit_price IS NOT NULL
            AND pnl IS NOT NULL
          GROUP BY ${POSITION_GROUP_KEY}
        )
        (
          SELECT 'best' as type, id, symbol, pnl, trade_date
          FROM positions
          WHERE pnl > 0
          ORDER BY pnl DESC
          LIMIT 1
        )
        UNION ALL
        (
          SELECT 'worst' as type, id, symbol, pnl, trade_date
          FROM positions
          WHERE pnl < 0
          ORDER BY pnl ASC
          LIMIT 1
        )
      ` : `
        (
          SELECT 'best' as type, id, symbol, ${fxUsd('pnl')} as pnl, trade_date
          FROM trades t
          ${whereClause} AND exit_price IS NOT NULL AND pnl IS NOT NULL AND pnl > 0
          ORDER BY ${fxUsd('pnl')} DESC
          LIMIT 1
        )
        UNION ALL
        (
          SELECT 'worst' as type, id, symbol, ${fxUsd('pnl')} as pnl, trade_date
          FROM trades t
          ${whereClause} AND exit_price IS NOT NULL AND pnl IS NOT NULL AND pnl < 0
          ORDER BY ${fxUsd('pnl')} ASC
          LIMIT 1
        )
      `, values),
      // Classified closed trades in exit-time order: the single source for
      // win/loss streaks (see services/winLossStreaks.js).
      timedDbQuery('analytics.streakRowsQuery', buildStreakRowsSql({
        whereClause,
        groupByPosition,
        breakevenConfig,
        positionGroupKey: POSITION_GROUP_KEY
      }), values)
    ]);

    const executionCount = parseInt(executionResult.rows[0].execution_count) || 0;
    const analytics = analyticsResult.rows[0];
    const streaks = computeStreaks(streakRowsResult.rows, { timezone: userTimezone, breakevenConfig });
    const dailyPnlValues = dailyPnlRows.map((row) => Number(row.daily_pnl) || 0);
    const executionMaxDailyGain = dailyPnlValues.length > 0
      ? Math.max(...dailyPnlValues)
      : 0;
    const executionMaxDailyLoss = dailyPnlValues.length > 0
      ? Math.min(...dailyPnlValues)
      : 0;
    console.log('[PERF] getAnalytics total time:', Date.now() - analyticsStartedAt, 'ms');

    const bestTrade = bestWorstResult.rows.find(t => t.type === 'best') || null;
    const worstTrade = bestWorstResult.rows.find(t => t.type === 'worst') || null;
    const totalTrades = parseInt(analytics.total_trades) || 0;
    // Period totals include partial exits. Per-trade averages and win/loss
    // statistics describe only positions completed during the period.
    const max_drawdown = this.drawdownSeries(dailyPnlRows).maxDrawdown;
    let totalGrossPnL = 0;
    for (const day of dailyPnlRows) {
      totalGrossPnL += day.daily_gross_pnl;
    }
    const last_day = dailyPnlRows.at(-1);
    const totalNetPnL = last_day?.cumulative_pnl ?? 0;
    const totalCosts = totalGrossPnL - totalNetPnL;
    const closed_net = Number(analytics.total_pnl) || 0;
    // In median mode the Dashboard labels this "Median net avg", so it must be
    // the median (the same avg_pnl Reports > Performance shows), not the mean.
    const avgNetPnL = useMedian
      ? (parseFloat(analytics.avg_pnl) || 0)
      : (totalTrades > 0 ? closed_net / totalTrades : 0);
    const avgGrossPnL = totalTrades > 0 ? (closed_net + (Number(analytics.total_costs) || 0)) / totalTrades : 0;

    return {
      summary: {
        totalTrades,
        totalExecutions: executionCount,
        winningTrades: parseInt(analytics.winning_trades) || 0,
        losingTrades: parseInt(analytics.losing_trades) || 0,
        breakevenTrades: parseInt(analytics.breakeven_trades) || 0,
        totalPnL: totalNetPnL,
        totalNetPnL,
        totalGrossPnL,
        avgPnL: parseFloat(analytics.avg_pnl) || 0,
        avgNetPnL,
        avgGrossPnL,
        avgWin: parseFloat(analytics.avg_win) || 0,
        avgLoss: parseFloat(analytics.avg_loss) || 0,
        expectancy: parseFloat(analytics.expectancy) || 0,
        payoff_ratio: analytics.payoff_ratio == null ? null : parseFloat(analytics.payoff_ratio),
        bestTrade: parseFloat(analytics.best_trade) || 0,
        worstTrade: parseFloat(analytics.worst_trade) || 0,
        totalCosts,
        winRate: parseFloat(analytics.win_rate) || 0,
        winRateExcludingBreakeven: parseFloat(analytics.win_rate_excluding_breakeven) || 0,
        profitFactor: parseFloat(analytics.profit_factor) || 0,
        sharpeRatio: parseFloat(analytics.sharpe_ratio) || 0,
        maxDrawdown: max_drawdown,
        maxDailyGain: executionMaxDailyGain,
        maxDailyLoss: executionMaxDailyLoss,
        symbolsTraded: parseInt(analytics.symbols_traded) || 0,
        tradingDays: dailyPnlRows.length,
        avgReturnPercent: parseFloat(analytics.avg_return_pct) || 0,
        avgRValue: parseFloat(analytics.avg_r_value) || 0,
        totalRValue: last_day?.cumulative_r_value ?? 0
      },
      performanceBySymbol: symbolResult.rows,
      dailyPnL: dailyPnlRows,
      dailyWinRate: dailyWinRateResult.rows,
      streaks,
      // Kept for API clients; the dashboard reads `streaks`. Each row carries
      // the canonical outcome so breakeven trades are never colored as W/L.
      recentTradePnls: streakRowsResult.rows.slice(-500).map(row => ({
        pnl: Number(row.pnl) || 0,
        trade_date: row.trade_day,
        exit_time: row.exit_time,
        outcome: row.outcome
      })),
      topTrades: {
        best: topTradesResult.rows.filter(t => t.type === 'best'),
        worst: topTradesResult.rows.filter(t => t.type === 'worst')
      },
      bestTradeDetails: bestTrade,
      worstTradeDetails: worstTrade
    };
  }

  // Canonical cache key for an analytics request. Drops empty/null/undefined
  // values and sorts multi-select arrays so equivalent filter sets produce
  // the same key regardless of input ordering.
  static cacheKey(userId, filters = {}) {
    const canonical = {};
    const keys = Object.keys(filters).sort();
    for (const k of keys) {
      const v = filters[k];
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        if (v.length === 0) continue;
        canonical[k] = [...v].sort();
      } else {
        canonical[k] = v;
      }
    }
    // Bump ANALYTICS_PAYLOAD_VERSION when the payload shape changes so
    // persisted (analytics_cache, 24h) entries from older code are not served.
    return `analytics:user_${userId}:${ANALYTICS_PAYLOAD_VERSION}:${JSON.stringify(canonical)}`;
  }
}

module.exports = TradeQueries;
