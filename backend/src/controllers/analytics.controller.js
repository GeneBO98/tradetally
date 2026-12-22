const equityStatistics = require('../utils/equityStatistics');
const sectorBreakdown = require('../utils/sectorBreakdown');
const { instructionsForPrompt } = require('../utils/aiAnalysisInstructions');
const AITraderContext = require('../services/aiTraderContext');
const { MIN_GROUP, CAUTION, compareMeans, compareRates, isGraded, worded } = require('../services/insightEvidence');
const { EVIDENCE_RULES } = require('../utils/aiEvidenceRules');
const { checkedText } = require('../utils/aiTextChecks');
const { sendAIUnavailable } = require('../utils/aiErrorResponse');
const db = require('../config/database');
const crypto = require('crypto');
const aiService = require('../utils/aiService');
const User = require('../models/User');
const Trade = require('../models/Trade');
const finnhub = require('../utils/finnhub');
const cache = require('../utils/cache');
const MonteCarloService = require('../services/monteCarloService');
const MAEEstimator = require('../utils/maeEstimator');
const symbolCategories = require('../utils/symbolCategories');
const { sendV1NotImplemented } = require('../utils/apiResponse');
const ensureString = require('../utils/ensureString');
const { getUserTimezone, getDateInTimezone } = require('../utils/timezone');
const { openTradesSql } = require('../utils/openLongTradesSql');
const { getReportTimezone, tradeDaySql, weekStartOf, monthStartOf } = require('../utils/tradeDay');
const { POSITION_GROUP_KEY, isPositionGroupingEnabled } = require('../utils/positionGrouping');
const { convertForDisplay } = require('../utils/displayCurrency');
const { assessHours } = require('../services/hourOfDayStatsService');
const tradeMultiplierSql = require('../utils/tradeMultiplierSql');
const { fxUsd } = require('../utils/tradeFx');

// Materialized trade rows feeding JS computations (estimators, calendar
// builders) must be USD-normalized first - executions JSONB amounts are not
// reachable from SQL. No-op for USD-base rows and when rates are unavailable.
async function normalizeTradeRowsToUsd(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const { getUsdRateMap, normalizeRowToUsd } = require('../utils/tradeFx');
  const rates = await getUsdRateMap();
  if (rates) {
    for (const row of rows) {
      if (row && typeof row === 'object') normalizeRowToUsd(row, rates);
    }
  }
  return rows;
}

const { buildExcursionMetrics } = require('../utils/excursionMetrics');
const {
  buildCalendarOverviewRows,
  getExecutionDateString,
  parseNumericValue,
  tradeExitEvents,
  realizedRByDate,
} = require('../utils/executionPnlByDate');
const { riskAmountSql, weightedRSql } = require('../utils/riskSql');
const {
  breakevenPredicate,
  configFromSettings,
  getBreakevenToleranceConfig,
  groupedBreakevenPredicate,
  toleranceCacheKey
} = require('../utils/breakeven');
const TradeQueries = require('../services/tradeQueries');
const AnalyticsCache = require('../services/analyticsCache');
const InsightRotation = require('../services/insightRotation');

// Helper function to create a short but collision-resistant hash for cache keys
function createFilterHash(filters) {
  const str = JSON.stringify(filters);
  return crypto.createHash('md5').update(str).digest('hex').slice(0, 16);
}

// Single-flight coalescing for the expensive cached analytics computations
// (overview, chart data, dashboard insight summary). Keyed by the SAME cache
// key each endpoint uses, so after a cache invalidation N concurrent identical
// requests share one in-flight compute instead of each re-running the heavy
// SQL. A failed compute rejects every waiter and clears the entry (no negative
// caching). Pattern mirrors repairPostExitSchema's promise latch in
// config/database.js.
const inFlightComputations = new Map();

function coalesceInFlight(key, compute) {
  const existing = inFlightComputations.get(key);
  if (existing) {
    return existing;
  }
  const promise = Promise.resolve()
    .then(compute)
    .finally(() => {
      inFlightComputations.delete(key);
    });
  inFlightComputations.set(key, promise);
  return promise;
}

// Cache + single-flight wrapper for the aggregate analytics endpoints
// (performance, symbol/tag/strategy/hour stats, calendar, drawdown). Each of
// these runs a full aggregate scan over the user's trades, and the analytics
// page fires most of them together on every load, so they get the same
// treatment as getOverview: serve from the in-memory cache, coalesce
// concurrent identical computes, cache until invalidated.
//
// Freshness contract: keys start with `analytics_agg_<userId>` (registered in
// services/analyticsCache.js IN_MEMORY_KEY_PREFIXES) so every trade mutation's
// AnalyticsCache.invalidate(userId) clears them immediately. User settings
// that shape the SQL (position grouping, breakeven predicate, timezone) MUST
// be included in keyParts by the caller so a settings change takes effect on
// the next request instead of waiting out the TTL. The 24h TTL is only a
// fallback, matching getOverview.
const ANALYTICS_AGG_TTL_MS = 24 * 60 * 60 * 1000;

// Chart series that hold USD P&L under names the money heuristics don't
// catch (performanceByVolume stores dollars, not share volume). Counts and
// R-value siblings are deliberately absent.
const CHART_MONEY_ARRAYS = new Set([
  'performanceByPrice', 'performanceByVolume', 'performanceByPositionSize', 'performanceByHoldTime'
]);

// Bucket labels whose boundaries are dollar amounts ('$5-9.99'). Converting
// the bars but not their axis would pair euro values with dollar buckets.
// Share-count and hold-time buckets are deliberately absent.
const CHART_MONEY_LABELS = new Set(['price', 'positionSize']);

async function sendCachedAnalytics(req, res, name, keyParts, compute, displayOptions = {}) {
  const cacheKey = `analytics_agg_${req.user.id}_${name}_${createFilterHash(keyParts)}`;

  const cached = cache.get(cacheKey);
  if (cached) {
    return res.json(await convertForDisplay(req, cached, displayOptions));
  }

  const payload = await coalesceInFlight(cacheKey, async () => {
    const computed = await compute();
    cache.set(cacheKey, computed, ANALYTICS_AGG_TTL_MS);
    return computed;
  });

  return res.json(await convertForDisplay(req, payload, displayOptions));
}

// Dashboard edge insights look at the most recent window with enough trades
// to say something, widening from 30 to 90 days before falling back to the
// whole filtered range.
const EDGE_WINDOWS_DAYS = [30, 90];
// Fewer flagged behavior episodes than this are too few to show as a pattern.
const FEW_EPISODES = 5;
const EDGE_MIN_WINDOW_TRADES = 8;

// Lightweight keyword-based tone classifier for news headlines. NOT a real
// sentiment model — it just catches the obvious bull/bear signals so the
// dashboard insight reads as "likely positive/negative for your position"
// instead of generic "high coverage." Returns the dominant label and a
// magnitude score that reflects how strongly the headline matched.
const POSITIVE_NEWS_KEYWORDS = [
  'beat', 'beats', 'beaten', 'raise', 'raises', 'raised', 'upgrade', 'upgraded',
  'upgrades', 'outperform', 'outperforms', 'record', 'records', 'surge', 'surges',
  'soar', 'soars', 'rally', 'rallies', 'crush', 'crushes', 'tops', 'exceed',
  'exceeds', 'exceeded', 'strong', 'breakout', 'gain', 'gains', 'jumps',
  'rises', 'climbs', 'profit', 'profits', 'win', 'wins', 'wins', 'milestone',
  'launches', 'expansion', 'partnership', 'approved', 'approval', 'breakthrough',
  'positive', 'bullish', 'optimistic'
];
const NEGATIVE_NEWS_KEYWORDS = [
  'miss', 'misses', 'missed', 'cut', 'cuts', 'cutting', 'downgrade', 'downgrades',
  'downgraded', 'underperform', 'underperforms', 'recall', 'recalls', 'recalled',
  'lawsuit', 'sued', 'fraud', 'investigation', 'probe', 'probed', 'slump', 'slumps',
  'plunge', 'plunges', 'plunged', 'tumble', 'tumbles', 'falls', 'fell', 'drops',
  'dropped', 'decline', 'declines', 'declined', 'loss', 'losses', 'losing',
  'concern', 'concerns', 'warning', 'warns', 'warned', 'reduces', 'reduced',
  'layoffs', 'fired', 'firing', 'delays', 'delayed', 'cancels', 'cancelled',
  'breach', 'hacked', 'fine', 'fined', 'penalty', 'crash', 'crashes',
  'negative', 'bearish', 'pessimistic', 'risk', 'risks'
];

function classifyHeadlineTone(headline) {
  if (!headline || typeof headline !== 'string') {
    return { label: 'neutral', magnitude: 0 };
  }
  const text = headline.toLowerCase();
  let pos = 0;
  let neg = 0;
  for (const w of POSITIVE_NEWS_KEYWORDS) {
    if (new RegExp(`\\b${w}\\b`, 'i').test(text)) pos++;
  }
  for (const w of NEGATIVE_NEWS_KEYWORDS) {
    if (new RegExp(`\\b${w}\\b`, 'i').test(text)) neg++;
  }
  if (pos > neg)  return { label: 'positive', magnitude: pos - neg };
  if (neg > pos)  return { label: 'negative', magnitude: neg - pos };
  return { label: 'neutral', magnitude: 0 };
}

// Async MAE/MFE calculation function
async function calculateMAEMFEAsync(userId, filterConditions, params) {
  try {
    // First try to get actual MAE/MFE if available
    const actualMaeQuery = `
      SELECT
        COALESCE(AVG(${fxUsd('mae', 't')}), 0) as avg_mae,
        COALESCE(AVG(${fxUsd('mfe', 't')}), 0) as avg_mfe,
        COUNT(mae) as mae_count,
        COUNT(mfe) as mfe_count
      FROM trades t
      WHERE t.user_id = $1 ${filterConditions}
        AND mae IS NOT NULL
        AND mfe IS NOT NULL
    `;

    const actualMaeResult = await db.query(actualMaeQuery, params);
    const actualMaeData = actualMaeResult.rows[0];

    if (actualMaeData && actualMaeData.mae_count > 0) {
      // Use actual data if available
      return {
        avgMAE: parseFloat(actualMaeData.avg_mae).toFixed(2),
        avgMFE: parseFloat(actualMaeData.avg_mfe).toFixed(2),
        count: actualMaeData.mae_count
      };
    } else {
      // Estimate MAE/MFE from available trade data
      const estimateQuery = `
        SELECT
          id,
          symbol,
          entry_price,
          exit_price,
          CAST(quantity AS DECIMAL) as quantity,
          side,
          pnl,
          commission,
          fees,
          trade_date,
          entry_time,
          exit_time,
          instrument_type,
          point_value,
          underlying_asset,
          contract_size,
          t.original_currency,
          t.exchange_rate,
          t.original_entry_price_currency
        FROM trades t
        WHERE t.user_id = $1 ${filterConditions}
          AND entry_price IS NOT NULL
          AND exit_price IS NOT NULL
          AND pnl IS NOT NULL
          AND quantity IS NOT NULL
          AND entry_time IS NOT NULL
          AND exit_time IS NOT NULL
        ORDER BY entry_time DESC
        LIMIT 50
      `;

      const tradesResult = await db.query(estimateQuery, params);
      await normalizeTradeRowsToUsd(tradesResult.rows);
      const trades = tradesResult.rows.map(trade => ({
        ...trade,
        quantity: parseFloat(trade.quantity)
      }));

      if (trades.length > 0) {
        const estimates = await MAEEstimator.estimateForTrades(trades);
        return estimates;
      } else {
        return { avgMAE: 'N/A', avgMFE: 'N/A', count: 0 };
      }
    }
  } catch (error) {
    console.error('MAE/MFE calculation error:', error);
    return { avgMAE: 'N/A', avgMFE: 'N/A', count: 0 };
  }
}

// New helper to convert query params into the Trade model's filter format
function convertQueryToTradeFilters(query) {
  // Sanitize all query parameters at the boundary to prevent SQL injection.
  // All string values are coerced to strings, arrays are validated, numbers are parsed.
  const toSafeString = (val) => (typeof val === 'string' ? val : '');

  const toArray = (val) => {
    if (Array.isArray(val)) return val.map(v => String(v)).filter(Boolean);
    const str = toSafeString(val);
    if (str.trim() !== '') {
      return str.split(',').map(s => s.trim()).filter(Boolean);
    }
    return [];
  };

  const toNumber = (val) => {
    if (val === undefined || val === null || val === '') return undefined;
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
  };

  const toIntArray = (val) => toArray(val).map(v => parseInt(v, 10)).filter(v => Number.isInteger(v));

  // Allowlist for enum-like fields to prevent injection via unexpected values
  const validSides = ['long', 'short'];
  const validStatuses = ['open', 'closed'];
  // Must accept everything the canonical WHERE builder handles (it also
  // aliases positive/negative and supports breakeven) so analytics and the
  // trade list agree for API callers, not just the web filter UI.
  const validPnlTypes = ['profit', 'loss', 'breakeven', 'positive', 'negative'];
  const validHoldTimes = [
    '< 1 min', '1-5 min', '5-15 min', '15-30 min', '30-60 min',
    '1-2 hours', '2-4 hours', '4-24 hours', '1-7 days', '1-4 weeks', '1+ months'
  ];

  const sideVal = toSafeString(query.side);
  const statusVal = toSafeString(query.status);
  const pnlTypeVal = toSafeString(query.pnlType);
  const holdTimeVal = toSafeString(query.holdTime);

  // Normalize brokers: support both `brokers` (CSV) and `broker` (single)
  const brokersStr = toSafeString(query.brokers).trim();
  const brokerStr = toSafeString(query.broker).trim();
  const brokersRaw = brokersStr !== '' ? brokersStr : (brokerStr !== '' ? brokerStr : undefined);

  return {
    startDate: toSafeString(query.startDate) || undefined,
    endDate: toSafeString(query.endDate) || undefined,
    symbol: query.symbol ? toSafeString(query.symbol).toUpperCase().trim() : undefined,
    strategies: toArray(query.strategies),
    setups: toArray(query.setups),
    sectors: toArray(query.sectors),
    tags: toArray(query.tags),
    hasNews: query.hasNews,
    side: validSides.includes(sideVal) ? sideVal : undefined,
    minPrice: toNumber(query.minPrice),
    maxPrice: toNumber(query.maxPrice),
    minQuantity: toNumber(query.minQuantity),
    maxQuantity: toNumber(query.maxQuantity),
    status: validStatuses.includes(statusVal) ? statusVal : undefined,
    minPnl: toNumber(query.minPnl),
    maxPnl: toNumber(query.maxPnl),
    pnlType: validPnlTypes.includes(pnlTypeVal) ? pnlTypeVal : undefined,
    brokers: brokersRaw,
    daysOfWeek: toIntArray(query.daysOfWeek),
    qualityGrades: toArray(query.qualityGrades),
    instrumentTypes: toArray(query.instrumentTypes),
    optionTypes: toArray(query.optionTypes),
    holdTime: validHoldTimes.includes(holdTimeVal) ? holdTimeVal : undefined,
    hasRValue: query.hasRValue,
    accounts: toArray(query.accounts),
    includeArchived: query.includeArchived === 'true' || query.includeArchived === '1'
  };
}


// Win rates, averages and trade counts describe finished trades, the same rows
// the Dashboard's completed_trades reads. An open trade has no outcome yet, so
// counting it would lower every rate it appears in.
const CLOSED_TRADE_SQL = 't.exit_price IS NOT NULL AND t.pnl IS NOT NULL';

// Helper function to build filter conditions for analytics queries using normalized Trade filters
// Builds the analytics filter fragment by delegating to the canonical
// TradeQueries._buildWhereClause, so analytics and the trade list share ONE
// filter implementation (date range with the exit_time branch, symbol
// ILIKE/CUSIP fallback, breakeven-tolerant pnlType, timezone-aware
// daysOfWeek, __unsorted__ accounts). Previously this module had its own
// diverged builder and the same filter set could produce different trade
// populations in analytics vs the trade list.
//
// Returns { filterConditions, params } where filterConditions is a fragment
// of `AND ...` conditions referencing the trades table via alias `t`, with
// placeholders starting at $2 ($1 is the user id at every call site). Any
// query embedding the fragment MUST alias its trades table as `t`.
//
// Date ranges match the trade's final exit day in the user's timezone, the
// same rule TradeQueries.getAnalytics (the Dashboard) applies, so a trade that
// closes after midnight UTC lands in the same range on both pages.
async function buildFilterConditions(query, userId) {
  const filters = convertQueryToTradeFilters(query);
  // The timezone only shapes the date-range predicate; skip the lookup when
  // there is no range.
  const timezone = (filters.startDate || filters.endDate) ? await getReportTimezone(userId) : null;
  const { whereClause, values } = await TradeQueries._buildWhereClause(userId, filters, timezone);
  const filterConditions = whereClause.replace(/^WHERE t\.user_id = \$1/, '');
  return { filterConditions, params: values.slice(1) };
}

// The Dashboard's analytics (GET /trades/analytics) for the same filters.
// Reports > Performance takes its headline numbers from here instead of a
// second SQL path, so the two pages cannot disagree. Reuses a cached result
// when the Dashboard already computed the same filter set.
async function loadDashboardAnalytics(userId, query) {
  const { restrictFiltersToTier } = require('../utils/tradeFilters');
  const filters = await restrictFiltersToTier(userId, convertQueryToTradeFilters(query));
  const cacheKey = TradeQueries.cacheKey(userId, filters);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  return coalesceInFlight(`dashboard_analytics:${cacheKey}`, () => TradeQueries.getAnalytics(userId, filters));
}

// Overlays the Dashboard's headline numbers onto an /analytics/overview row.
// Total P&L includes partial exits on still-open positions (realized per local
// exit day); counts, win rate, averages and profit factor describe trades
// completed in the range. Profit factor with no losing trades is 999.99, the
// value the Dashboard has always returned.
function applyDashboardHeadline(overview, summary) {
  const num = (value) => Number(value) || 0;
  overview.total_pnl = num(summary.totalNetPnL ?? summary.totalPnL);
  overview.total_trades = parseInt(summary.totalTrades) || 0;
  overview.winning_trades = parseInt(summary.winningTrades) || 0;
  overview.losing_trades = parseInt(summary.losingTrades) || 0;
  overview.breakeven_trades = parseInt(summary.breakevenTrades) || 0;
  overview.avg_pnl = num(summary.avgPnL);
  overview.avg_win = num(summary.avgWin);
  overview.avg_loss = num(summary.avgLoss);
  overview.best_trade = num(summary.bestTrade);
  overview.worst_trade = num(summary.worstTrade);
  overview.win_rate = num(summary.winRate).toFixed(2);
  overview.win_rate_excluding_breakeven = num(summary.winRateExcludingBreakeven).toFixed(2);
  overview.profit_factor = num(summary.profitFactor).toFixed(2);
  overview.total_r_value = num(summary.totalRValue);
  overview.max_drawdown = num(summary.maxDrawdown);
  return overview;
}


// R follows the P&L: each exit's share lands on its own local day, the same
// rule as the Dashboard series. Planned risk belongs to the trade as a whole,
// so it is counted once, on the day the trade closed.
function buildCalendarRiskMetrics(trades, timezone) {
  const metricsByDate = new Map();
  const day = (date) => {
    if (!metricsByDate.has(date)) {
      metricsByDate.set(date, { dailyRValue: 0, dailyRiskAmount: 0, riskTradeCount: 0 });
    }
    return metricsByDate.get(date);
  };

  trades.forEach((trade) => {
    const riskAmount = Trade.calculateRiskAmount(
      trade.entry_price,
      trade.stop_loss,
      trade.quantity,
      trade.side,
      trade.instrument_type,
      trade.contract_size,
      trade.point_value,
      trade.symbol,
      trade.underlying_asset
    );

    realizedRByDate(trade, timezone, riskAmount, parseNumericValue(trade.r_value))
      .forEach((r, date) => { day(date).dailyRValue += r; });

    const closedOn = trade.exit_time != null || trade.exit_price != null
      ? getExecutionDateString(timezone, trade.exit_time, trade.trade_date)
      : null;
    if (riskAmount != null && closedOn) {
      day(closedOn).dailyRiskAmount += riskAmount;
      day(closedOn).riskTradeCount += 1;
    }
  });

  return metricsByDate;
}

function buildCalendarDayContributions(trades, dateStr, timezone) {
  return trades
    .map((trade) => {
      const exitEvents = tradeExitEvents(trade, timezone);
      const eventsOnDay = exitEvents.filter((e) => e.date === dateStr);
      const exactTradePnl = parseNumericValue(trade.pnl);

      let pnl = null;
      let grossPnl = null;
      let exitCount = 0;
      let totalExitCount = exitEvents.length;

      if (eventsOnDay.length > 0) {
        pnl = eventsOnDay.reduce((sum, e) => sum + (e.pnl || 0), 0);
        grossPnl = eventsOnDay.reduce(
          (sum, e) => sum + (parseNumericValue(e.gross_pnl) ?? (e.pnl || 0)),
          0
        );
        exitCount = eventsOnDay.length;
      } else if (
        totalExitCount === 0 &&
        exactTradePnl != null &&
        // Same day the calendar overview uses: local exit day, else trade_date
        // for a closed trade stored without an exit timestamp.
        getExecutionDateString(timezone, trade.exit_time, trade.exit_price != null ? trade.trade_date : null) === dateStr
      ) {
        pnl = exactTradePnl;
        grossPnl = exactTradePnl
          + (parseNumericValue(trade.commission) || 0)
          + (parseNumericValue(trade.fees) || 0);
        exitCount = 1;
        totalExitCount = 1;
      }

      if (pnl == null || exitCount === 0) return null;

      const riskAmount = Trade.calculateRiskAmount(
        trade.entry_price,
        trade.stop_loss,
        trade.quantity,
        trade.side,
        trade.instrument_type,
        trade.contract_size,
        trade.point_value,
        trade.symbol,
        trade.underlying_asset
      );

      return {
        trade_id: trade.trade_id,
        symbol: trade.symbol,
        side: trade.side,
        pnl,
        gross_pnl: grossPnl ?? pnl,
        r_value: (exitCount === totalExitCount && trade.r_value != null && trade.stop_loss != null)
          ? parseFloat(trade.r_value)
          : null,
        risk_amount: riskAmount != null ? Math.round(riskAmount * 100) / 100 : null,
        exit_count: exitCount,
        is_partial: exitCount < totalExitCount
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.trade_id || '').localeCompare(b.trade_id || ''));
}

// Build the breakeven predicate (gross P&L within per-instrument tolerance) over
// raw `trades` columns, for the per-symbol/sector/tag/etc. breakdown queries so
// their win/loss counts stay consistent with the overview. Falls back to the
// exact `gross = 0` form when the user has no tolerance configured.
async function rawBreakevenPredicate(userId) {
  return breakevenPredicate({
    gross: '(pnl + COALESCE(commission, 0) + COALESCE(fees, 0))',
    tickSize: 'tick_size',
    pointValue: 'point_value',
    quantity: 'quantity',
    underlying: 'underlying_asset'
  }, await getBreakevenToleranceConfig(userId));
}

async function analyticsBreakevenPredicate(userId, groupByPosition) {
  const config = await getBreakevenToleranceConfig(userId);
  if (groupByPosition) {
    return groupedBreakevenPredicate({ gross: 'gross_pnl', net: 'pnl' }, config);
  }
  return breakevenPredicate({
    gross: '(pnl + COALESCE(commission, 0) + COALESCE(fees, 0))',
    tickSize: 'tick_size',
    pointValue: 'point_value',
    quantity: 'quantity',
    underlying: 'underlying_asset'
  }, config);
}

// Explicit column list for the CSV trade export. convertToCSV emits every
// selected column via String(value), so JSONB columns (executions,
// news_events, quality_metrics, take_profit_targets, risk_level_history,
// target_hit_analysis, updated_targets, classification_metadata) could only
// ever serialize as "[object Object]" noise -- they are excluded so the export
// query stops dragging large JSONB blobs it cannot render. The JSON export
// format keeps SELECT * because it emits those fields faithfully.
const CSV_EXPORT_COLUMNS = [
  'id', 'user_id', 'symbol', 'trade_date', 'entry_time', 'exit_time',
  'entry_price', 'exit_price', 'quantity', 'side', 'commission', 'fees',
  'pnl', 'pnl_percent', 'notes', 'is_public', 'broker', 'strategy', 'setup',
  'tags', 'created_at', 'updated_at', 'mae', 'mfe', 'split_adjusted',
  'original_quantity', 'original_entry_price', 'original_exit_price',
  'confidence', 'strategy_confidence', 'classification_method',
  'manual_override', 'enrichment_status', 'enrichment_completed_at',
  'round_trip_id', 'has_news', 'news_sentiment', 'news_checked_at',
  'instrument_type', 'strike_price', 'expiration_date', 'option_type',
  'contract_size', 'underlying_symbol', 'contract_month', 'contract_year',
  'tick_size', 'point_value', 'underlying_asset', 'heart_rate', 'sleep_score',
  'sleep_hours', 'stress_level', 'auto_closed', 'auto_close_reason',
  'import_id', 'original_currency', 'exchange_rate',
  'original_entry_price_currency', 'original_exit_price_currency',
  'original_pnl_currency', 'original_commission_currency',
  'original_fees_currency', 'entry_commission', 'exit_commission',
  'stop_loss', 'take_profit', 'r_value', 'quality_grade', 'quality_score',
  'chart_url', 'broker_connection_id', 'account_identifier', 'management_r',
  'conid', 'manual_target_hit_first', 'post_exit_mae', 'post_exit_mfe',
  'post_exit_window_override_minutes', 'post_exit_window_minutes',
  'post_exit_window_source', 'post_exit_window_end', 'post_exit_calculated_at',
  'position_group_id'
].join(', ');

// Resolves whether the requesting user is Pro. Self-hosted installs (billing
// disabled) always resolve to Pro inside TierService.getUserTier.
async function isProUser(req) {
  const TierService = require('../services/tierService');
  return TierService.isProUser(req.user.id);
}

// Advanced overview metrics (SQN, Kelly %, K-Ratio, MAE/MFE) are Pro-only. Free users
// still receive the rest of the overview so the free dashboard keeps working.
// Returns a copy so cached/in-flight payloads shared with Pro requests are
// never mutated.
const PRO_OVERVIEW_METRICS = ['sqn', 'kelly_percentage', 'k_ratio', 'avg_mae', 'avg_mfe'];
function stripProOverviewMetrics(payload) {
  if (!payload || !payload.overview) return payload;
  const overview = { ...payload.overview };
  for (const key of PRO_OVERVIEW_METRICS) overview[key] = null;
  return { ...payload, overview };
}

// Day-of-week performance (time_analysis) is Pro-only; free users get an
// empty series so chart consumers render an empty/locked state.
function stripProChartData(data) {
  if (!data || typeof data !== 'object') return data;
  return { ...data, dayOfWeek: [] };
}

const analyticsController = {
  async getOverview(req, res, next) {
    try {
      const filterData = await buildFilterConditions(req.query, req.user.id);

      // Get user's preference for average vs median calculations
      const User = require('../models/User');
      let useMedian = false;
      let breakevenConfig = { mode: 'ticks', default: 0, byUnderlying: {} };
      // Whole-trade win rate (issue #339): a global profile setting. When on,
      // the completed_trades CTE collapses each multi-leg position (e.g. an
      // option spread) into a single synthetic trade so win rate, counts, avg,
      // and profit factor are measured per position instead of per leg. Total
      // P&L is unchanged (sum of legs == sum of groups).
      let groupByPosition = false;
      try {
        const userSettings = await User.getSettings(req.user.id);
        useMedian = userSettings?.statistics_calculation === 'median';
        groupByPosition = userSettings?.analytics_position_grouping === true;
        breakevenConfig = configFromSettings(userSettings);
      } catch (error) {
        console.warn('Could not fetch user settings for analytics, using default (average):', error.message);
        useMedian = false;
      }

      // Breakeven predicate over the completed_trades CTE (SELECT * from trades).
      // In position-grouping mode, tick tolerance preserves the historical
      // exact-net rule while dollar tolerance uses combined gross P&L.
      const be = groupByPosition
        ? groupedBreakevenPredicate({
            gross: '(COALESCE(pnl, 0) + COALESCE(commission, 0) + COALESCE(fees, 0))',
            net: 'pnl'
          }, breakevenConfig)
        : breakevenPredicate({
            gross: '(COALESCE(pnl, 0) + COALESCE(commission, 0) + COALESCE(fees, 0))',
            tickSize: 'tick_size',
            pointValue: 'point_value',
            quantity: 'quantity',
            underlying: 'underlying_asset'
          }, breakevenConfig);

      // Include filter hash in cache key to handle different filter combinations.
      // Tolerance config is part of the key so changing it yields fresh results.
      const normalizedFiltersForCache = convertQueryToTradeFilters(req.query);
      const filterHashKey = createFilterHash(normalizedFiltersForCache);
      // Tier is part of the key: advanced trade filters are dropped for free
      // users (TradeQueries._buildWhereClause), so the same query string can
      // describe different trade populations before and after an upgrade.
      const isPro = await isProUser(req);
      const cacheKey = `analytics_overview_${req.user.id}_${filterHashKey}_${useMedian ? 'median' : 'avg'}_be${toleranceCacheKey(breakevenConfig)}_grp${groupByPosition ? 'pos' : 'leg'}_t${isPro ? 'pro' : 'free'}`;

      // Check cache first for faster response
      const cachedData = cache.get(cacheKey);
      if (cachedData) {
        console.log(`[CACHE HIT] Analytics overview returned from cache for user ${req.user.id}`);
        return res.json(await convertForDisplay(req, isPro ? cachedData : stripProOverviewMetrics(cachedData)));
      }
      console.log(`[CACHE MISS] Computing analytics overview for user ${req.user.id}`);

      const payload = await coalesceInFlight(cacheKey, async () => {

        const { filterConditions, params: filterParams } = filterData;
        const params = [req.user.id, ...filterParams];

        // In position-grouping mode each row is one position: legs sharing the
        // same account, underlying (falling back to symbol), and exact entry_time
        // are summed into one synthetic trade. Trades with no entry_time fall back
        // to their own id so they are never merged. Only the columns referenced
        // downstream are projected; the trivial breakeven predicate above means
        // tick_size/point_value/quantity/underlying_asset are not needed here.
        const completedTradesCte = groupByPosition
          ? `completed_trades AS (
              SELECT
                  SUM(${fxUsd('pnl', 't')}) as pnl,
                  SUM(${fxUsd('commission', 't')}) as commission,
                  SUM(${fxUsd('fees', 't')}) as fees,
                  ${weightedRSql('t.r_value', riskAmountSql('t'))} as r_value,
                  MIN(stop_loss) as stop_loss,
                  MIN(trade_date) as trade_date,
                  MIN(entry_time) as entry_time,
                  MAX(exit_time) as exit_time,
                  SUM(COALESCE(quantity, 0)) as quantity
              FROM trades t
              WHERE t.user_id = $1 ${filterConditions}
                  AND exit_price IS NOT NULL
                  AND pnl IS NOT NULL
              GROUP BY ${POSITION_GROUP_KEY}
          )`
          : `completed_trades AS (
              -- Each trade with both entry and exit price is a complete round trip.
              -- Project only the columns needed downstream (avoids materializing TOASTed
              -- JSONB columns like executions/news_events) and normalize FX once per row.
              SELECT
                  pnl,
                  commission,
                  fees,
                  ${fxUsd('pnl', 't')} as pnl_usd,
                  ${fxUsd('commission', 't')} as commission_usd,
                  ${fxUsd('fees', 't')} as fees_usd,
                  r_value,
                  stop_loss,
                  quantity,
                  trade_date,
                  entry_time,
                  exit_time,
                  tick_size,
                  point_value,
                  underlying_asset
              FROM trades t
              WHERE t.user_id = $1 ${filterConditions}
                  AND exit_price IS NOT NULL
                  AND pnl IS NOT NULL
          )`;

        // Grouped mode already normalized pnl/commission/fees to USD inside the CTE;
        // ungrouped mode pre-computed pnl_usd/commission_usd/fees_usd once per row.
        const ovPnlRef = groupByPosition ? 'pnl' : 'pnl_usd';
        const ovCommissionRef = groupByPosition ? 'commission' : 'commission_usd';
        const ovFeesRef = groupByPosition ? 'fees' : 'fees_usd';

        const overviewQuery = `
          WITH ${completedTradesCte}
          SELECT
            COUNT(*)::integer as total_trades,
            -- Breakeven = gross P&L within tolerance (exited ~at entry, ignoring
            -- commissions/fees). Wins/losses use NET P&L among the rest.
            COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::integer as winning_trades,
            COUNT(*) FILTER (WHERE ${be.isNot} AND pnl < 0)::integer as losing_trades,
            COUNT(*) FILTER (WHERE ${be.is})::integer as breakeven_trades,
            COALESCE(SUM(${ovPnlRef}), 0)::numeric as total_pnl,
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}), 0)::numeric as avg_pnl`
              : `COALESCE(AVG(${ovPnlRef}), 0)::numeric as avg_pnl`
            },
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl > 0), 0)::numeric as avg_win`
              : `COALESCE(AVG(${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl > 0), 0)::numeric as avg_win`
            },
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl < 0), 0)::numeric as avg_loss`
              : `COALESCE(AVG(${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl < 0), 0)::numeric as avg_loss`
            },
            ${useMedian
              ? 'COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY r_value) FILTER (WHERE r_value IS NOT NULL AND stop_loss IS NOT NULL), 0)::numeric as avg_r_value'
              : 'COALESCE(AVG(r_value) FILTER (WHERE r_value IS NOT NULL AND stop_loss IS NOT NULL), 0)::numeric as avg_r_value'
            },
            COALESCE(SUM(r_value) FILTER (WHERE r_value IS NOT NULL AND stop_loss IS NOT NULL), 0)::numeric as total_r_value,
            -- R-value specific stats (only trades with stop_loss set)
            COUNT(*) FILTER (WHERE stop_loss IS NOT NULL)::integer as r_total_trades,
            COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0 AND stop_loss IS NOT NULL)::integer as r_winning_trades,
            COUNT(*) FILTER (WHERE ${be.isNot} AND pnl < 0 AND stop_loss IS NOT NULL)::integer as r_losing_trades,
            COUNT(*) FILTER (WHERE ${be.is} AND stop_loss IS NOT NULL)::integer as r_breakeven_trades,
            COALESCE(SUM(${ovPnlRef}) FILTER (WHERE stop_loss IS NOT NULL), 0)::numeric as r_total_pnl,
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}) FILTER (WHERE stop_loss IS NOT NULL), 0)::numeric as r_avg_pnl`
              : `COALESCE(AVG(${ovPnlRef}) FILTER (WHERE stop_loss IS NOT NULL), 0)::numeric as r_avg_pnl`
            },
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl > 0 AND stop_loss IS NOT NULL), 0)::numeric as r_avg_win`
              : `COALESCE(AVG(${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl > 0 AND stop_loss IS NOT NULL), 0)::numeric as r_avg_win`
            },
            ${useMedian
              ? `COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl < 0 AND stop_loss IS NOT NULL), 0)::numeric as r_avg_loss`
              : `COALESCE(AVG(${ovPnlRef}) FILTER (WHERE ${be.isNot} AND pnl < 0 AND stop_loss IS NOT NULL), 0)::numeric as r_avg_loss`
            },
            -- Best/worst trades
            COALESCE(MAX(${ovPnlRef}), 0) as best_trade,
            COALESCE(MIN(${ovPnlRef}), 0) as worst_trade,
            COUNT(*)::integer as total_executions,
            COALESCE(SUM(${ovPnlRef}) FILTER (WHERE pnl > 0), 0) as total_gross_wins,
            COALESCE(ABS(SUM(${ovPnlRef}) FILTER (WHERE pnl < 0)), 0) as total_gross_losses,
            COALESCE(SUM(${ovCommissionRef}), 0) as total_commissions,
            COALESCE(SUM(${ovFeesRef}), 0) as total_fees,
            COALESCE(STDDEV(${ovPnlRef}), 0) as pnl_stddev,
            COALESCE(SUM(quantity), 0)::numeric as total_volume,
            -- Average hold time (minutes) split by outcome, for the stats table
            COALESCE(AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 60.0)
              FILTER (WHERE ${be.isNot} AND pnl > 0 AND entry_time IS NOT NULL AND exit_time IS NOT NULL), 0)::numeric as avg_hold_win_minutes,
            COALESCE(AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 60.0)
              FILTER (WHERE ${be.isNot} AND pnl < 0 AND entry_time IS NOT NULL AND exit_time IS NOT NULL), 0)::numeric as avg_hold_loss_minutes,
            COALESCE(AVG(EXTRACT(EPOCH FROM (exit_time - entry_time)) / 60.0)
              FILTER (WHERE ${be.is} AND entry_time IS NOT NULL AND exit_time IS NOT NULL), 0)::numeric as avg_hold_scratch_minutes
          FROM completed_trades
        `;

        const equityQuery = `
          SELECT
            equity_amount,
            snapshot_date
          FROM equity_snapshots
          WHERE user_id = $1
          ORDER BY snapshot_date ASC
        `;

        const tzParam = `$${params.length + 1}`;
        const streakQuery = `
          WITH daily AS (
            SELECT
              ${tradeDaySql('t', tzParam)} AS trade_day,
              COALESCE(SUM(${fxUsd('pnl', 't')}), 0)::numeric AS day_pnl,
              COUNT(*)::integer AS day_trades
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
              AND pnl IS NOT NULL
              AND exit_price IS NOT NULL
            GROUP BY trade_day
          )
          SELECT
            (SELECT COUNT(*) FROM daily)::integer AS trading_days,
            (SELECT COALESCE(AVG(day_trades), 0)::numeric FROM daily) AS avg_daily_trades,
            (SELECT COALESCE(day_trades, 0)::integer FROM daily
              WHERE trade_day = (NOW() AT TIME ZONE ${tzParam})::date) AS today_trade_count,
            (SELECT COALESCE(day_pnl, 0)::numeric FROM daily
              WHERE trade_day = (NOW() AT TIME ZONE ${tzParam})::date) AS today_pnl
        `;

        // Run the main overview query first so empty accounts or DB failures
        // short-circuit immediately without launching secondary queries.
        const result = await db.query(overviewQuery, params);
        const overview = result.rows[0];
        if (!overview) {
          // Send a valid empty response if overview is missing
          return {
            overview: {
              total_pnl: 0, win_rate: 0, win_rate_excluding_breakeven: 0, total_trades: 0, winning_trades: 0, losing_trades: 0,
              breakeven_trades: 0, avg_pnl: 0, avg_win: 0, avg_loss: 0, best_trade: 0,
              worst_trade: 0, profit_factor: 0, sqn: '0.00', probability_random: 'N/A',
              kelly_percentage: '0.00', k_ratio: '0.00', total_commissions: 0, total_fees: 0,
              avg_mae: 'N/A', avg_mfe: 'N/A',
              total_volume: 0, avg_per_share_pnl: 0, avg_daily_pnl: 0, avg_daily_volume: 0,
              pnl_std_dev: 0, avg_hold_win_minutes: 0, avg_hold_loss_minutes: 0,
              avg_hold_scratch_minutes: 0, max_consecutive_wins: 0, max_consecutive_losses: 0
            }
          };
        }

        // Run the independent secondary queries (K-Ratio equity snapshots,
        // MAE/MFE, daily counts, and win/loss streaks) in parallel.
        const maeTimeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('MAE/MFE calculation timeout')), 5000)
        );
        // The Dashboard computation (loadDashboardAnalytics) supplies the
        // headline numbers; see applyDashboardHeadline.
        const [dashboard, equityOutcome, maeOutcome, streakOutcome, winLossStreaks] = await Promise.all([
          loadDashboardAnalytics(req.user.id, req.query),
          db.query(equityQuery, [req.user.id]).catch((error) => {
            console.error('K-Ratio calculation error:', error);
            return null;
          }),
          Promise.race([
            calculateMAEMFEAsync(req.user.id, filterConditions, params),
            maeTimeout
          ]).catch((error) => {
            console.error('MAE/MFE calculation error:', error);
            return null;
          }),
          getReportTimezone(req.user.id).then(timezone => db.query(streakQuery, [...params, timezone])).catch((streakErr) => {
            console.error('[STREAK] calculation error:', streakErr);
            return null;
          }),
          // Canonical win/loss streaks (services/winLossStreaks.js), shared
          // with the dashboard so the numbers agree everywhere.
          TradeQueries.getStreaks(req.user.id, normalizedFiltersForCache, {
            breakevenConfig,
            groupByPosition
          }).catch((streakErr) => {
            console.error('[STREAK] win/loss streak error:', streakErr);
            return null;
          })
        ]);

        // Convert numeric values to proper format
        overview.total_trades = parseInt(overview.total_trades) || 0;
        overview.winning_trades = parseInt(overview.winning_trades) || 0;
        overview.losing_trades = parseInt(overview.losing_trades) || 0;
        overview.breakeven_trades = parseInt(overview.breakeven_trades) || 0;
        overview.total_executions = parseInt(overview.total_executions) || 0;

        overview.total_pnl = parseFloat(overview.total_pnl) || 0;
        overview.avg_pnl = parseFloat(overview.avg_pnl) || 0;
        overview.avg_win = parseFloat(overview.avg_win) || 0;
        overview.avg_loss = parseFloat(overview.avg_loss) || 0;
        overview.best_trade = parseFloat(overview.best_trade) || 0;
        overview.worst_trade = parseFloat(overview.worst_trade) || 0;
        overview.avg_r_value = parseFloat(overview.avg_r_value) || 0;

        // Volume, per-share, dispersion and hold-time metrics for the stats table
        overview.total_volume = parseFloat(overview.total_volume) || 0;
        overview.pnl_std_dev = parseFloat(overview.pnl_stddev) || 0;
        overview.avg_hold_win_minutes = parseFloat(overview.avg_hold_win_minutes) || 0;
        overview.avg_hold_loss_minutes = parseFloat(overview.avg_hold_loss_minutes) || 0;
        overview.avg_hold_scratch_minutes = parseFloat(overview.avg_hold_scratch_minutes) || 0;
        // Per-share P&L divides closed-trade P&L by closed-trade volume, so it
        // is taken before the headline total (which adds partial exits).
        overview.avg_per_share_pnl = overview.total_volume > 0
          ? overview.total_pnl / overview.total_volume
          : 0;

        // Total P&L, counts, win rate, averages, best/worst, profit factor,
        // total R and max drawdown: the Dashboard's numbers, not a second
        // computation. SQN, Kelly and the daily averages below derive from them.
        applyDashboardHeadline(overview, dashboard.summary);

        // Max consecutive wins/losses: canonical by-trade runs (breakeven
        // trades are skipped - they neither extend nor end a run).
        overview.max_consecutive_wins = winLossStreaks?.byTrade?.longestWin?.length || 0;
        overview.max_consecutive_losses = winLossStreaks?.byTrade?.longestLoss?.length || 0;

        // Win rate (with and without breakevens) and profit factor were set by
        // applyDashboardHeadline above.

        // Calculate advanced trading metrics

        // 2. System Quality Number (ratio) - Measures trading system quality
        // SQN = (Average Trade / Standard Deviation) * sqrt(Number of Trades)
        const stdDev = parseFloat(overview.pnl_stddev) || 0;
        // The mean, even when avg_pnl shows the user's preferred median.
        const avgTrade = Number(dashboard.summary.expectancy ?? overview.avg_pnl) || 0;
        const sqrtTrades = Math.sqrt(overview.total_trades);

        if (stdDev > 0 && overview.total_trades > 0) {
          overview.sqn = ((avgTrade / stdDev) * sqrtTrades).toFixed(2);
        } else {
          overview.sqn = '0.00';
        }

        // 3. Kelly Percentage (% of capital) - Optimal position size for maximum growth
        // Kelly % = (Win Rate × Avg Win/Avg Loss - Loss Rate) / (Avg Win/Avg Loss)
        // Win and loss rates are shares of the trades that won or lost. A
        // breakeven trade risks nothing in the formula, so it must not shrink
        // the result. Without a winner there is no edge to size.
        const decidedTrades = overview.winning_trades + overview.losing_trades;
        const winRate = overview.winning_trades / decidedTrades;
        const lossRate = overview.losing_trades / decidedTrades;
        const winLossRatio = Number(dashboard.summary.payoff_ratio) || 0;

        if (winLossRatio > 0) {
          const kellyDecimal = (winRate * winLossRatio - lossRate) / winLossRatio;
          overview.kelly_percentage = (kellyDecimal * 100).toFixed(2);
        } else {
          overview.kelly_percentage = '0.00';
        }

        // Preserve the overview's existing missing-data display convention.
        const equity_stats = equityStatistics(equityOutcome?.rows || []);
        overview.k_ratio = equity_stats?.k_ratio?.toFixed(2) ?? '0.00';

        // 5. Probability of Random Chance (probability) - Statistical significance of results
        // Uses chi-square test based on win rate deviation from 50%, over
        // decided trades only: a breakeven is not evidence either way.
        if (decidedTrades > 0) {
          const expectedWins = decidedTrades * 0.5;
          const chiSquare = Math.pow(overview.winning_trades - expectedWins, 2) / expectedWins +
                           Math.pow(overview.losing_trades - expectedWins, 2) / expectedWins;

          // Convert chi-square to probability (simplified)
          // For df=1, critical value at 95% confidence is 3.841
          if (chiSquare > 3.841) {
            overview.probability_random = '< 5%';
          } else if (chiSquare > 2.706) {
            overview.probability_random = '< 10%';
          } else if (chiSquare > 1.642) {
            overview.probability_random = '< 20%';
          } else {
            overview.probability_random = '> 20%';
          }
        } else {
          overview.probability_random = 'N/A';
        }

        // 6. Total Commissions and Fees (USD) - Total trading costs
        overview.total_commissions = parseFloat(overview.total_commissions) || 0;
        overview.total_fees = parseFloat(overview.total_fees) || 0;

        // 7. Average Position MAE and MFE (computed in parallel above)
        overview.avg_mae = maeOutcome ? maeOutcome.avgMAE : 'N/A';
        overview.avg_mfe = maeOutcome ? maeOutcome.avgMFE : 'N/A';

        // Streak & momentum metrics (computed in parallel above)
        if (streakOutcome) {
          const streak = streakOutcome.rows[0] || {};

          overview.trading_days = parseInt(streak.trading_days) || 0;
          overview.avg_daily_trades = parseFloat(streak.avg_daily_trades) || 0;
          overview.today_trade_count = parseInt(streak.today_trade_count) || 0;
          overview.today_pnl = parseFloat(streak.today_pnl) || 0;
        } else {
          overview.trading_days = 0;
          overview.avg_daily_trades = 0;
          overview.today_trade_count = 0;
          overview.today_pnl = 0;
        }
        // Day streaks: canonical by-day runs. Positive = winning streak,
        // negative = losing streak, 0 = none.
        const dayRun = winLossStreaks?.byDay?.current;
        overview.current_streak = dayRun?.type === 'win' ? dayRun.length
          : dayRun?.type === 'loss' ? -dayRun.length
          : 0;
        overview.best_win_streak = winLossStreaks?.byDay?.longestWin?.length || 0;
        overview.worst_loss_streak = winLossStreaks?.byDay?.longestLoss?.length || 0;

        // Daily averages use the Dashboard's trading days: days with realized
        // P&L in the user's timezone, matching the headline total.
        overview.trading_days = parseInt(dashboard.summary.tradingDays) || 0;
        overview.avg_daily_pnl = overview.trading_days > 0
          ? overview.total_pnl / overview.trading_days
          : 0;
        overview.avg_daily_volume = overview.trading_days > 0
          ? overview.total_volume / overview.trading_days
          : 0;

        // Clean up temporary fields
        delete overview.pnl_array;
        delete overview.pnl_stddev;
        delete overview.total_gross_wins;
        delete overview.total_gross_losses;

        // Debug logging before sending response
        console.log('Final overview object keys:', Object.keys(overview));
        console.log('Advanced metrics values:', {
          sqn: overview.sqn,
          k_ratio: overview.k_ratio,
          kelly_percentage: overview.kelly_percentage,
          probability_random: overview.probability_random,
          avg_mae: overview.avg_mae,
          avg_mfe: overview.avg_mfe
        });

        // Surface whether these numbers are grouped per position (issue #339) so
        // the UI can label the win rate as "whole trade".
        overview.position_grouping = groupByPosition;

        // Cache until invalidated by trade mutations (24h fallback TTL)
        const cacheTTL = 24 * 60 * 60 * 1000;
        cache.set(cacheKey, { overview }, cacheTTL);
        return { overview };
      });

      res.json(await convertForDisplay(req, isPro ? payload : stripProOverviewMetrics(payload)));
    } catch (error) {
      console.error('Analytics overview error:', error);
      next(error);
    }
  },

  async getMonteCarlo(req, res, next) {
    try {
      const filters = convertQueryToTradeFilters(req.query);
      const simulation = await MonteCarloService.simulateEquity(req.user.id, filters, {
        startingBalance: req.query.starting_balance,
        horizon: req.query.horizon,
        simulations: req.query.simulations,
        ruinPct: req.query.ruin_pct,
        sizeMultiplier: req.query.size_multiplier,
        seed: req.query.seed
      });
      res.json(simulation);
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      next(error);
    }
  },

  async getMAEMFE(req, res, next) {
    try {
      const { startDate, endDate } = req.query;

      let dateFilter = '';
      const params = [req.user.id];

      if (startDate) {
        dateFilter += ' AND trade_date >= $2';
        params.push(startDate);
      }

      if (endDate) {
        dateFilter += ` AND trade_date <= $${params.length + 1}`;
        params.push(endDate);
      }

      const estimates = await calculateMAEMFEAsync(req.user.id, dateFilter, params);

      res.json(await convertForDisplay(req, {
        success: true,
        data: estimates
      }));
    } catch (error) {
      console.error('Error getting MAE/MFE:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to calculate MAE/MFE'
      });
    }
  },

  async getMAEMFETrades(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];
      const userSettings = await User.getSettings(req.user.id).catch(() => null);
      const breakevenConfig = configFromSettings(userSettings);

      const query = `
        SELECT
          id,
          symbol,
          side,
          pnl,
          r_value,
          mae,
          mfe,
          post_exit_mae,
          post_exit_mfe,
          post_exit_window_minutes,
          post_exit_window_source,
          post_exit_window_end,
          stop_loss,
          entry_price,
          exit_price,
          quantity,
          executions,
          instrument_type,
          contract_size,
          point_value,
          tick_size,
          underlying_asset,
          t.original_currency,
          t.exchange_rate,
          t.original_entry_price_currency
        FROM trades t
        WHERE t.user_id = $1 ${filterConditions}
          AND exit_time IS NOT NULL
          AND mae IS NOT NULL
          AND mfe IS NOT NULL
        ORDER BY trade_date DESC
        LIMIT 2000
      `;

      const result = await db.query(query, params);
      await normalizeTradeRowsToUsd(result.rows);
      const trades = result.rows.map(t => {
        const riskAmount = Trade.calculateRiskAmount(
          t.entry_price,
          t.stop_loss,
          t.quantity,
          t.side,
          t.instrument_type || 'stock',
          t.contract_size,
          t.point_value,
          t.symbol,
          t.underlying_asset
        );

        const executions = Array.isArray(t.executions)
          ? t.executions
          : (typeof t.executions === 'string' ? (() => {
              try { return JSON.parse(t.executions); } catch { return []; }
            })() : []);
        const pnl = parseFloat(t.pnl) || 0;
        const metrics = buildExcursionMetrics({
          ...t,
          executions
        }, riskAmount, breakevenConfig);

        return {
          id: t.id,
          symbol: t.symbol,
          side: t.side,
          pnl,
          r_value: t.r_value != null ? parseFloat(t.r_value) : null,
          mae: metrics.mae,
          mfe: metrics.mfe,
          post_exit_mae: metrics.post_exit_mae,
          post_exit_mfe: metrics.post_exit_mfe,
          captured_move: metrics.captured_move,
          best_mfe: metrics.best_mfe,
          post_exit_mfe_delta: metrics.post_exit_mfe_delta,
          missed_after_exit: metrics.missed_after_exit,
          exit_efficiency: metrics.exit_efficiency,
          gross_pnl: metrics.gross_pnl,
          mae_points: metrics.mae_points,
          mfe_points: metrics.mfe_points,
          post_exit_mae_points: metrics.post_exit_mae_points,
          post_exit_mfe_points: metrics.post_exit_mfe_points,
          captured_move_points: metrics.captured_move_points,
          best_mfe_points: metrics.best_mfe_points,
          post_exit_mfe_delta_points: metrics.post_exit_mfe_delta_points,
          missed_after_exit_points: metrics.missed_after_exit_points,
          mae_r: metrics.mae_r,
          mfe_r: metrics.mfe_r,
          post_exit_mae_r: metrics.post_exit_mae_r,
          post_exit_mfe_r: metrics.post_exit_mfe_r,
          captured_move_r: metrics.captured_move_r,
          best_mfe_r: metrics.best_mfe_r,
          post_exit_mfe_delta_r: metrics.post_exit_mfe_delta_r,
          missed_after_exit_r: metrics.missed_after_exit_r,
          post_exit_window_minutes: t.post_exit_window_minutes,
          post_exit_window_source: t.post_exit_window_source,
          post_exit_window_end: t.post_exit_window_end,
          risk_amount: riskAmount != null ? parseFloat(riskAmount.toFixed(2)) : null,
          quantity: t.quantity != null ? parseFloat(t.quantity) : null,
          instrument_type: t.instrument_type || 'stock',
          point_value: t.point_value != null ? parseFloat(t.point_value) : null,
          tick_size: t.tick_size != null ? parseFloat(t.tick_size) : null,
          is_winner: metrics.is_winner,
          outcome: metrics.outcome
        };
      });

      const winners = trades.filter(t => t.is_winner);
      const losers = trades.filter(t => !t.is_winner);

      const avg = (arr, key) => arr.length > 0
        ? arr.reduce((s, t) => s + (t[key] || 0), 0) / arr.length
        : null;

      const winnersAvgMae = avg(winners, 'mae');
      const losersAvgMfe = avg(losers, 'mfe');
      const avgProfitLeft = winners.length > 0
        ? winners.reduce((s, t) => s + (t.best_mfe != null && t.captured_move != null ? Math.max(0, t.best_mfe - t.captured_move) : 0), 0) / winners.length
        : null;
      const avgMfeVsPnlGap = trades.length > 0
        ? trades.reduce((s, t) => s + (t.best_mfe != null && t.captured_move != null ? t.best_mfe - t.captured_move : 0), 0) / trades.length
        : null;
      const postExitTrades = trades.filter(t => t.post_exit_mfe != null);
      const avgPostExitMfe = avg(postExitTrades, 'post_exit_mfe');
      const avgPostExitMfeDelta = avg(postExitTrades, 'post_exit_mfe_delta');
      const avgMissedAfterExit = avg(postExitTrades, 'missed_after_exit');
      const avgExitEfficiency = winners.length > 0
        ? avg(winners.filter(t => t.exit_efficiency != null), 'exit_efficiency')
        : null;

      res.json(await convertForDisplay(req, {
        success: true,
        trades,
        stats: {
          trades_with_data: trades.length,
          winners_avg_mae: winnersAvgMae != null ? parseFloat(winnersAvgMae.toFixed(2)) : null,
          losers_avg_mfe: losersAvgMfe != null ? parseFloat(losersAvgMfe.toFixed(2)) : null,
          avg_profit_left: avgProfitLeft != null ? parseFloat(avgProfitLeft.toFixed(2)) : null,
          avg_mfe_vs_pnl_gap: avgMfeVsPnlGap != null ? parseFloat(avgMfeVsPnlGap.toFixed(2)) : null,
          trades_with_post_exit_data: postExitTrades.length,
          avg_post_exit_mfe: avgPostExitMfe != null ? parseFloat(avgPostExitMfe.toFixed(2)) : null,
          avg_post_exit_mfe_delta: avgPostExitMfeDelta != null ? parseFloat(avgPostExitMfeDelta.toFixed(2)) : null,
          avg_missed_after_exit: avgMissedAfterExit != null ? parseFloat(avgMissedAfterExit.toFixed(2)) : null,
          avg_exit_efficiency: avgExitEfficiency != null ? parseFloat(avgExitEfficiency.toFixed(2)) : null
        }
      }));
    } catch (error) {
      next(error);
    }
  },

  async getPerformance(req, res, next) {
    try {
      const { period = 'daily' } = req.query;

      const allowedPeriods = ['daily', 'weekly', 'monthly'];
      const sanitizedPeriod = allowedPeriods.includes(period) ? period : 'daily';
      const bucket = sanitizedPeriod === 'weekly'
        ? weekStartOf
        : sanitizedPeriod === 'monthly' ? monthStartOf : null;

      const filters = convertQueryToTradeFilters(req.query);
      // Whole-trade win rate (issue #339): P&L sums are identical either way;
      // only the trade/position counts change when grouping is on.
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);

      return await sendCachedAnalytics(req, res, 'performance', {
        query: req.query,
        period: sanitizedPeriod,
        grp: groupByPosition
      }, async () => {
        // Built from the Dashboard's realized series: each exit's P&L (partial
        // exits included) on its local exit day, rolled up to Monday weeks or
        // calendar months. The last cumulative value equals the Dashboard total.
        const rows = await TradeQueries.getRealizedPnlSeries(req.user.id, filters, { bucket });
        return {
          performance: rows.map(row => ({
            period: row.trade_date,
            trades: row.trade_count,
            pnl: row.daily_pnl,
            cumulative_pnl: row.cumulative_pnl,
            r_value: row.r_value,
            cumulative_r_value: row.cumulative_r_value,
            trades_with_r: row.r_trade_count
          }))
        };
      });
    } catch (error) {
      next(error);
    }
  },

  async getSymbolStats(req, res, next) {
    try {
      const { limit = 10 } = req.query;

      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      // Validate and sanitize limit parameter
      const sanitizedLimit = parseInt(limit);
      if (isNaN(sanitizedLimit) || sanitizedLimit < 1 || sanitizedLimit > 100) {
        return res.status(400).json({ error: 'Invalid limit parameter. Must be between 1 and 100' });
      }

      params.push(sanitizedLimit);

      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      return await sendCachedAnalytics(req, res, 'symbols', {
        query: req.query,
        limit: sanitizedLimit,
        grp: groupByPosition,
        be: be.is
      }, async () => {
        // Return losing + breakeven counts so the dashboard symbol list can show
        // an "excl. BE" win-rate line beneath the inclusive rate, matching the
        // overview and per-tag/strategy/hour tables.
        const symbolQuery = groupByPosition
          ? `
          WITH positions AS (
            SELECT
              COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol,
              SUM(${fxUsd('pnl', 't')}) as pnl,
              SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl,
              COALESCE(AVG(pnl_percent), 0) as pnl_percent
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
            GROUP BY COALESCE(NULLIF(underlying_symbol, ''), symbol), ${POSITION_GROUP_KEY}
          )
          SELECT
            symbol,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(AVG(pnl), 0) as avg_pnl,
            COALESCE(AVG(pnl_percent), 0) as avg_pnl_percent
          FROM positions
          GROUP BY symbol
          ORDER BY total_pnl DESC
          LIMIT $${params.length}
        `
          : `
          SELECT
            symbol,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
            COALESCE(AVG(pnl_percent), 0) as avg_pnl_percent
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
          GROUP BY symbol
          ORDER BY total_pnl DESC
          LIMIT $${params.length}
        `;

        const result = await db.query(symbolQuery, params);

        return { symbols: result.rows };
      });
    } catch (error) {
      next(error);
    }
  },

  async getTagStats(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      return await sendCachedAnalytics(req, res, 'tags', {
        query: req.query,
        grp: groupByPosition,
        be: be.is
      }, async () => {
        // Mirror the overview/monthly pattern: classify trades as wins/losses/BE
        // using the breakeven predicate, then expose both inclusive and exclusive
        // win rates so the frontend can show "X% incl. BE" with "Y% excl. BE".
        const tagQuery = groupByPosition
          ? `
          WITH leg_tags AS (
            SELECT
              UNNEST(tags) as tag,
              account_identifier,
              underlying_symbol,
              symbol,
              position_group_id,
              entry_time,
              id,
              executions, -- POSITION_GROUP_KEY reads it (brokerage order check)
              ${fxUsd('pnl', 't')} as pnl,
              ${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0) as gross_pnl,
              r_value,
              stop_loss,
              ${riskAmountSql('t')} as risk_amount
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL} AND tags IS NOT NULL
          ),
          positions AS (
            SELECT
              tag,
              SUM(pnl) as pnl,
              SUM(gross_pnl) as gross_pnl,
              ${weightedRSql('r_value', 'risk_amount')} as r_value,
              MIN(stop_loss) as stop_loss
            FROM leg_tags
            GROUP BY tag, ${POSITION_GROUP_KEY}
          )
          SELECT
            tag,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(AVG(pnl), 0) as avg_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM positions
          GROUP BY tag
          ORDER BY total_trades DESC
        `
          : `
          SELECT
            UNNEST(tags) as tag,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL} AND tags IS NOT NULL
          GROUP BY tag
          ORDER BY total_trades DESC
        `;

        const result = await db.query(tagQuery, params);

        return { tags: result.rows };
      });
    } catch (error) {
      next(error);
    }
  },

  async getStrategyStats(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      return await sendCachedAnalytics(req, res, 'strategies', {
        query: req.query,
        grp: groupByPosition,
        be: be.is
      }, async () => {

        // In position-grouping mode, collapse legs into positions (within each
        // strategy) first, then aggregate the win/loss counts per strategy.
        const strategyQuery = groupByPosition
          ? `
          WITH grouped_legs AS (
            SELECT
              position_group_id,
              MIN(NULLIF(strategy, '')) as leg_strategy,
              SUM(${fxUsd('pnl', 't')}) as pnl,
              SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl,
              ${weightedRSql('t.r_value', riskAmountSql('t'))} as r_value,
              MIN(stop_loss) as stop_loss
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
              AND (strategy IS NOT NULL OR position_group_id IS NOT NULL)
            GROUP BY position_group_id, ${POSITION_GROUP_KEY}
          ),
          positions AS (
            SELECT
              COALESCE(tpg.detected_strategy, grouped_legs.leg_strategy) as strategy,
              grouped_legs.pnl,
              grouped_legs.gross_pnl,
              grouped_legs.r_value,
              grouped_legs.stop_loss
            FROM grouped_legs
            LEFT JOIN trade_position_groups tpg ON tpg.id = grouped_legs.position_group_id
            WHERE COALESCE(tpg.detected_strategy, grouped_legs.leg_strategy) IS NOT NULL
              AND COALESCE(tpg.detected_strategy, grouped_legs.leg_strategy) != ''
          )
          SELECT
            strategy,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(AVG(pnl), 0) as avg_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM positions
          GROUP BY strategy
          ORDER BY total_trades DESC
        `
          : `
          SELECT
            strategy,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL} AND strategy IS NOT NULL AND strategy != ''
          GROUP BY strategy
          ORDER BY total_trades DESC
        `;

        const result = await db.query(strategyQuery, params);

        return { strategies: result.rows };
      });
    } catch (error) {
      next(error);
    }
  },

  async getHourOfDayStats(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      // Get user timezone for proper hour calculation
      const { getUserTimezone } = require('../utils/timezone');
      const userTimezone = await getUserTimezone(req.user.id);

      // Timezone is appended after user_id ($1) and all filter params, so its
      // placeholder index depends on how many filters are active.
      const tzParam = params.length + 1;
      const hourParams = params.concat([userTimezone]);

      // Convert entry_time from UTC to user's timezone for hour extraction
      // For timestamptz columns, "AT TIME ZONE 'tz'" converts the UTC time to that timezone
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      return await sendCachedAnalytics(req, res, 'hours', {
        query: req.query,
        v: 4, // v4 adds avg win/loss and top-2 P&L and R per hour; keeps old-shape cache entries from being served
        grp: groupByPosition,
        be: be.is,
        tz: userTimezone
      }, async () => {
        const hourQuery = groupByPosition
          ? `
          WITH positions AS (
            SELECT
              EXTRACT(HOUR FROM (MIN(entry_time) AT TIME ZONE $${tzParam})) as hour,
              SUM(${fxUsd('pnl', 't')}) as pnl,
              SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl,
              ${weightedRSql('t.r_value', riskAmountSql('t'))} as r_value,
              MIN(stop_loss) as stop_loss
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
              AND entry_time IS NOT NULL
            GROUP BY ${POSITION_GROUP_KEY}
          )
          SELECT
            hour,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(AVG(pnl), 0) as avg_pnl,
            STDDEV_SAMP(pnl) as pnl_stddev,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY pnl) as median_pnl,
            MAX(pnl) as max_pnl,
            MIN(pnl) as min_pnl,
            AVG(pnl) FILTER (WHERE ${be.isNot} AND pnl > 0) as avg_win_pnl,
            AVG(pnl) FILTER (WHERE ${be.isNot} AND pnl < 0) as avg_loss_pnl,
            (SELECT SUM(x) FROM unnest((array_agg(pnl ORDER BY pnl DESC NULLS LAST))[1:2]) x) as top2_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            STDDEV_SAMP(r_value) FILTER (WHERE stop_loss IS NOT NULL) as r_stddev,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY r_value) FILTER (WHERE stop_loss IS NOT NULL) as median_r,
            MAX(r_value) FILTER (WHERE stop_loss IS NOT NULL) as max_r,
            MIN(r_value) FILTER (WHERE stop_loss IS NOT NULL) as min_r,
            AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL AND ${be.isNot} AND pnl > 0) as avg_win_r,
            AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL AND ${be.isNot} AND pnl < 0) as avg_loss_r,
            (SELECT SUM(x) FROM unnest((array_agg(r_value ORDER BY r_value DESC NULLS LAST) FILTER (WHERE stop_loss IS NOT NULL AND r_value IS NOT NULL))[1:2]) x) as top2_r,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM positions
          GROUP BY hour
          ORDER BY hour
        `
          : `
          SELECT
            EXTRACT(HOUR FROM (entry_time AT TIME ZONE $${tzParam})) as hour,
            COUNT(*) as total_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades,
            COUNT(CASE WHEN ${be.isNot} AND pnl < 0 THEN 1 END) as losing_trades,
            COUNT(CASE WHEN ${be.is} THEN 1 END) as breakeven_trades,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
            STDDEV_SAMP(${fxUsd('pnl', 't')}) as pnl_stddev,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY ${fxUsd('pnl', 't')}) as median_pnl,
            MAX(${fxUsd('pnl', 't')}) as max_pnl,
            MIN(${fxUsd('pnl', 't')}) as min_pnl,
            AVG(${fxUsd('pnl', 't')}) FILTER (WHERE ${be.isNot} AND ${fxUsd('pnl', 't')} > 0) as avg_win_pnl,
            AVG(${fxUsd('pnl', 't')}) FILTER (WHERE ${be.isNot} AND ${fxUsd('pnl', 't')} < 0) as avg_loss_pnl,
            (SELECT SUM(x) FROM unnest((array_agg(${fxUsd('pnl', 't')} ORDER BY ${fxUsd('pnl', 't')} DESC NULLS LAST))[1:2]) x) as top2_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COALESCE(AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as avg_r_value,
            STDDEV_SAMP(r_value) FILTER (WHERE stop_loss IS NOT NULL) as r_stddev,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY r_value) FILTER (WHERE stop_loss IS NOT NULL) as median_r,
            MAX(r_value) FILTER (WHERE stop_loss IS NOT NULL) as max_r,
            MIN(r_value) FILTER (WHERE stop_loss IS NOT NULL) as min_r,
            AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL AND ${be.isNot} AND pnl > 0) as avg_win_r,
            AVG(r_value) FILTER (WHERE stop_loss IS NOT NULL AND ${be.isNot} AND pnl < 0) as avg_loss_r,
            (SELECT SUM(x) FROM unnest((array_agg(r_value ORDER BY r_value DESC NULLS LAST) FILTER (WHERE stop_loss IS NOT NULL AND r_value IS NOT NULL))[1:2]) x) as top2_r,
            COUNT(CASE WHEN stop_loss IS NOT NULL THEN 1 END) as trades_with_r
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
            AND entry_time IS NOT NULL
          GROUP BY EXTRACT(HOUR FROM (entry_time AT TIME ZONE $${tzParam}))
          ORDER BY hour
        `;

        const result = await db.query(hourQuery, hourParams);

        return { hours: result.rows };
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Statistical assessment of which hours to avoid / focus on (bootstrap of the
   * trimmed mean + Benjamini-Hochberg + split-half stability; see
   * services/hourOfDayStatsService.js). Same filters, timezone, position
   * grouping and breakeven handling as getHourOfDayStats. Both the P&L and the
   * R-value assessment are returned so the R toggle needs no refetch.
   *
   * Currency: the SQL already converts each trade's pnl to USD (fxUsd) and the
   * statistics are computed in USD; the generic display converter then scales
   * only the money fields. Its name heuristics treat every number inside a key
   * called `pnl` as money (would scale n and p-values), so the response avoids
   * that name: each row is { hour, money: {...counts, probabilities, verdicts,
   * dollars: {money}}, r: {..., values: {R multiples}} } and only the
   * `dollars` object is declared money via moneyParentKeys.
   */
  async getHourOfDayAssessment(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const { getUserTimezone } = require('../utils/timezone');
      const userTimezone = await getUserTimezone(req.user.id);
      const tzParam = params.length + 1;
      const hourParams = params.concat([userTimezone]);

      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      return await sendCachedAnalytics(req, res, 'hours-assessment', {
        query: req.query,
        v: 1,
        grp: groupByPosition,
        be: be.is,
        tz: userTimezone
      }, async () => {
        const rowsQuery = groupByPosition
          ? `
          WITH positions AS (
            SELECT
              MIN(entry_time) as entry_time,
              SUM(${fxUsd('pnl', 't')}) as pnl,
              SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl,
              ${weightedRSql('t.r_value', riskAmountSql('t'))} as r_value,
              MIN(stop_loss) as stop_loss
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
              AND entry_time IS NOT NULL
            GROUP BY ${POSITION_GROUP_KEY}
          )
          SELECT
            EXTRACT(HOUR FROM (entry_time AT TIME ZONE $${tzParam})) as hour,
            entry_time,
            pnl,
            r_value,
            (stop_loss IS NOT NULL) as has_stop,
            (${be.is}) as is_breakeven
          FROM positions
        `
          : `
          SELECT
            EXTRACT(HOUR FROM (entry_time AT TIME ZONE $${tzParam})) as hour,
            entry_time,
            ${fxUsd('pnl', 't')} as pnl,
            r_value,
            (stop_loss IS NOT NULL) as has_stop,
            (${be.is}) as is_breakeven
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
            AND entry_time IS NOT NULL
        `;

        const result = await db.query(rowsQuery, hourParams);
        const byHour = new Map();
        for (const row of result.rows) {
          const hour = Number(row.hour);
          if (!byHour.has(hour)) byHour.set(hour, []);
          byHour.get(hour).push({
            time: row.entry_time,
            pnl: row.pnl === null ? null : Number(row.pnl),
            r: row.r_value === null ? null : Number(row.r_value),
            hasStop: Boolean(row.has_stop),
            isBreakeven: Boolean(row.is_breakeven)
          });
        }

        const money = assessHours(byHour, { rValueMode: false, amountsKey: 'dollars' });
        const r = assessHours(byHour, { rValueMode: true, amountsKey: 'values' });
        const rByHour = new Map(r.hours.map(h => [h.hour, h]));
        const hours = money.hours.map(h => ({ hour: h.hour, money: h, r: rByHour.get(h.hour) }));
        return { hours, meta: money.meta };
      }, { moneyParentKeys: new Set(['dollars']) });
    } catch (error) {
      next(error);
    }
  },

  async getCalendarData(req, res, next) {
    try {
      const { year } = req.query;

      // Require year parameter for performance - fetch only one year at a time
      if (!year) {
        return res.status(400).json({ error: 'Year parameter is required' });
      }

      const sanitizedYear = parseInt(year);
      if (isNaN(sanitizedYear) || sanitizedYear < 1900 || sanitizedYear > 2100) {
        return res.status(400).json({ error: 'Invalid year parameter' });
      }

      const startDate = `${sanitizedYear}-01-01`;
      const endDate = `${sanitizedYear}-12-31`;

      // Bucket trades by the user's configured timezone so cross-midnight UTC
      // trades land on the correct calendar day from the user's perspective.
      const userTz = await getReportTimezone(req.user.id);

      // Build filter conditions without date range - dates are handled explicitly in each CTE
      // Using req.query directly avoids adding trade_date filters that exclude trades whose
      // trade_date moved to a different year (e.g. partial exits spanning calendar years)
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      return await sendCachedAnalytics(req, res, 'calendar', {
        query: req.query,
        year: sanitizedYear,
        tz: userTz
      }, async () => {

        // Execution-level calendar: aggregate yearly rows with the same execution
        // reconstruction logic used by the day-detail modal so historical legacy
        // trades stay consistent even when stored trade P&L is stale.
        const paramOffset = params.length;
        const tableAlias = 't';
        // Local exit day, falling back to trade_date for closed trades stored
        // without an exit timestamp (the Dashboard series does the same).
        const tradeDay = tradeDaySql(tableAlias, `$${paramOffset + 3}`);
        // The canonical fragment already references the trades table as `t`,
        // which is this query's alias, so no rewriting is needed.
        const fc = filterConditions;
        // Note: do NOT require trade.pnl IS NOT NULL here. Open positions with partial
        // closes have realized P&L in their executions JSONB but trade.pnl stays NULL
        // until the position is fully closed (see csvParser.js IBKR open-position branch).
        // The execution-level aggregator handles those rows correctly.
        const calendarTradesQuery = `
          SELECT
            ${tableAlias}.id AS trade_id,
            ${tableAlias}.symbol,
            ${tableAlias}.side,
            ${tableAlias}.pnl,
            ${tableAlias}.commission,
            ${tableAlias}.fees,
            ${tableAlias}.r_value,
            ${tableAlias}.stop_loss,
            ${tableAlias}.entry_price,
            ${tableAlias}.quantity,
            ${tableAlias}.instrument_type,
            ${tableAlias}.contract_size,
            ${tableAlias}.point_value,
            ${tableAlias}.underlying_asset,
            ${tableAlias}.exit_time,
            ${tableAlias}.exit_price,
            ${tableAlias}.trade_date,
            ${tableAlias}.executions,
            ${tableAlias}.original_currency,
            ${tableAlias}.exchange_rate,
            ${tableAlias}.original_entry_price_currency
          FROM trades ${tableAlias}
          WHERE ${tableAlias}.user_id = $1
            AND (
              (
                ${tableAlias}.pnl IS NOT NULL
                AND ${tradeDay} >= $${paramOffset + 1}::date
                AND ${tradeDay} <= $${paramOffset + 2}::date
              )
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(COALESCE(${tableAlias}.executions, '[]'::jsonb)) AS arr(exec)
                WHERE (exec->>'quantity') IS NOT NULL
                  AND COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime') IS NOT NULL
                  AND (
                    exec->>'exitTime' IS NOT NULL
                    OR exec->>'exit_time' IS NOT NULL
                    OR exec->>'exitPrice' IS NOT NULL
                    OR exec->>'exit_price' IS NOT NULL
                    OR (
                      ${tableAlias}.side IN ('long', 'buy')
                      AND (
                        (exec->>'action') IN ('sell', 'short')
                        OR (exec->>'type') IN ('sell', 'short', 'exit')
                      )
                    )
                    OR (
                      ${tableAlias}.side IN ('short', 'sell')
                      AND (
                        (exec->>'action') IN ('buy', 'long')
                        OR (exec->>'type') IN ('buy', 'long', 'exit')
                      )
                    )
                  )
                  AND ((COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime'))::timestamptz AT TIME ZONE $${paramOffset + 3})::date >= $${paramOffset + 1}::date
                  AND ((COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime'))::timestamptz AT TIME ZONE $${paramOffset + 3})::date <= $${paramOffset + 2}::date
              )
            )
            ${fc}
          ORDER BY ${tableAlias}.id
        `;

        // Add start date, end date, and user timezone to params
        const finalParams = [...params, startDate, endDate, userTz];
        const calendarTradesResult = await db.query(calendarTradesQuery, finalParams);

        await normalizeTradeRowsToUsd(calendarTradesResult.rows);
        const calendarResultRows = buildCalendarOverviewRows(
          calendarTradesResult.rows,
          startDate,
          endDate,
          userTz
        );
        const riskMetricsByDate = buildCalendarRiskMetrics(calendarTradesResult.rows, userTz);
        const calendarRows = calendarResultRows.map((row) => {
          const riskMetrics = riskMetricsByDate.get(row.trade_date) || {
            dailyRValue: 0,
            dailyRiskAmount: 0,
            riskTradeCount: 0
          };

          return {
            ...row,
            daily_r_value: riskMetrics.dailyRValue,
            daily_risk_amount: riskMetrics.dailyRiskAmount,
            risk_trade_count: riskMetrics.riskTradeCount
          };
        });

        return { calendar: calendarRows };
      });
    } catch (error) {
      console.error('Calendar data error:', error);
      next(error);
    }
  },

  /**
   * Get execution-level contributions for a single calendar day (for day detail modal).
   * Returns each exit execution that occurred on the given date so the calendar detail
   * shows the same symbols/P&L as the execution-based calendar.
   */
  async getCalendarDayDetail(req, res, next) {
    try {
      const { date } = req.query;
      if (!date) {
        return res.status(400).json({ error: 'Date parameter is required (YYYY-MM-DD)' });
      }
      const dateStr = String(date).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
      }

      // Bucket trades by the user's configured timezone so the day modal matches
      // the calendar overview's cross-midnight handling.
      const userTz = await getReportTimezone(req.user.id);
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams, dateStr, userTz];
      const dateParam = params.length - 1;
      const tzParam = params.length;
      // The canonical fragment already references the trades table as `t`,
      // which is this query's alias, so no rewriting is needed.
      const fc = filterConditions;

      // Note: do NOT require trade.pnl IS NOT NULL here. Open positions with partial
      // closes have realized P&L in their executions JSONB but trade.pnl stays NULL
      // until the position is fully closed.
      const dayQuery = `
        SELECT
          t.id AS trade_id,
          t.symbol,
          t.side,
          t.pnl,
          t.commission,
          t.fees,
          t.r_value,
          t.stop_loss,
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
          t.original_currency,
          t.exchange_rate,
          t.original_entry_price_currency
        FROM trades t
        WHERE t.user_id = $1
          AND (
            (t.pnl IS NOT NULL AND ${tradeDaySql('t', `$${tzParam}`)} = $${dateParam}::date)
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(COALESCE(t.executions, '[]'::jsonb)) AS arr(exec)
              WHERE (exec->>'quantity') IS NOT NULL
                AND COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime') IS NOT NULL
                AND (
                  exec->>'exitTime' IS NOT NULL
                  OR exec->>'exit_time' IS NOT NULL
                  OR exec->>'exitPrice' IS NOT NULL
                  OR exec->>'exit_price' IS NOT NULL
                  OR (
                    t.side IN ('long', 'buy')
                    AND (
                      (exec->>'action') IN ('sell', 'short')
                      OR (exec->>'type') IN ('sell', 'short')
                    )
                  )
                  OR (
                    t.side IN ('short', 'sell')
                    AND (
                      (exec->>'action') IN ('buy', 'long')
                      OR (exec->>'type') IN ('buy', 'long')
                    )
                  )
                )
                AND ((COALESCE(exec->>'exitTime', exec->>'exit_time', exec->>'datetime'))::timestamptz AT TIME ZONE $${tzParam})::date = $${dateParam}::date
            )
          )
          ${fc}
        ORDER BY t.id
      `;
      const tradeResult = await db.query(dayQuery, params);
      await normalizeTradeRowsToUsd(tradeResult.rows);
      const contributions = buildCalendarDayContributions(tradeResult.rows, dateStr, userTz);
      res.json(await convertForDisplay(req, { date: dateStr, contributions }));
    } catch (error) {
      console.error('Calendar day detail error:', error);
      next(error);
    }
  },

  async exportData(req, res, next) {
    try {
      const { format = 'csv' } = req.query;

      // Validate format parameter
      const allowedFormats = ['csv', 'json'];
      const sanitizedFormat = allowedFormats.includes(format) ? format : 'csv';

      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const exportQuery = `
        SELECT ${sanitizedFormat === 'csv' ? CSV_EXPORT_COLUMNS : '*'} FROM trades t
        WHERE t.user_id = $1 ${filterConditions}
        ORDER BY trade_date DESC, entry_time DESC
      `;

      const result = await db.query(exportQuery, params);

      if (sanitizedFormat === 'csv') {
        const csv = convertToCSV(result.rows);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="trades.csv"');
        res.send(csv);
      } else {
        res.json({ trades: result.rows });
      }
    } catch (error) {
      next(error);
    }
  },

  async getChartData(req, res, next) {
    try {
      // Include filter hash in cache key to handle different filter combinations
      const normalizedForCache = convertQueryToTradeFilters(req.query);
      const filterHashKey = createFilterHash(normalizedForCache);
      const isPro = await isProUser(req);
      const cacheKey = `analytics_chart_data_${req.user.id}_${filterHashKey}_t${isPro ? 'pro' : 'free'}`;
      const cachedData = cache.get(cacheKey);

      if (cachedData) {
        return res.json(await convertForDisplay(req, isPro ? cachedData : stripProChartData(cachedData), {
          moneyArrayKeys: CHART_MONEY_ARRAYS,
          moneyLabelKeys: CHART_MONEY_LABELS
        }));
      }

      const responseData = await coalesceInFlight(cacheKey, async () => {
        const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
        const params = [req.user.id, ...filterParams];

        // Trade Distribution by Price
        const tradeDistributionQuery = `
          WITH price_ranges AS (
            SELECT
              CASE
                WHEN ${fxUsd('entry_price', 't')} < 2 THEN '< $2'
                WHEN ${fxUsd('entry_price', 't')} < 5 THEN '$2-4.99'
                WHEN ${fxUsd('entry_price', 't')} < 10 THEN '$5-9.99'
                WHEN ${fxUsd('entry_price', 't')} < 20 THEN '$10-19.99'
                WHEN ${fxUsd('entry_price', 't')} < 50 THEN '$20-49.99'
                WHEN ${fxUsd('entry_price', 't')} < 100 THEN '$50-99.99'
                WHEN ${fxUsd('entry_price', 't')} < 200 THEN '$100-199.99'
                ELSE '$200+'
              END as price_range,
              CASE
                WHEN ${fxUsd('entry_price', 't')} < 2 THEN 1
                WHEN ${fxUsd('entry_price', 't')} < 5 THEN 2
                WHEN ${fxUsd('entry_price', 't')} < 10 THEN 3
                WHEN ${fxUsd('entry_price', 't')} < 20 THEN 4
                WHEN ${fxUsd('entry_price', 't')} < 50 THEN 5
                WHEN ${fxUsd('entry_price', 't')} < 100 THEN 6
                WHEN ${fxUsd('entry_price', 't')} < 200 THEN 7
                ELSE 8
              END as range_order
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
          )
          SELECT price_range, COUNT(*) as trade_count
          FROM price_ranges
          GROUP BY price_range, range_order
          ORDER BY range_order
        `;

        // Performance by Price
        const performanceByPriceQuery = `
          WITH price_ranges AS (
            SELECT
              CASE
                WHEN ${fxUsd('entry_price', 't')} < 2 THEN '< $2'
                WHEN ${fxUsd('entry_price', 't')} < 5 THEN '$2-4.99'
                WHEN ${fxUsd('entry_price', 't')} < 10 THEN '$5-9.99'
                WHEN ${fxUsd('entry_price', 't')} < 20 THEN '$10-19.99'
                WHEN ${fxUsd('entry_price', 't')} < 50 THEN '$20-49.99'
                WHEN ${fxUsd('entry_price', 't')} < 100 THEN '$50-99.99'
                WHEN ${fxUsd('entry_price', 't')} < 200 THEN '$100-199.99'
                ELSE '$200+'
              END as price_range,
              CASE
                WHEN ${fxUsd('entry_price', 't')} < 2 THEN 1
                WHEN ${fxUsd('entry_price', 't')} < 5 THEN 2
                WHEN ${fxUsd('entry_price', 't')} < 10 THEN 3
                WHEN ${fxUsd('entry_price', 't')} < 20 THEN 4
                WHEN ${fxUsd('entry_price', 't')} < 50 THEN 5
                WHEN ${fxUsd('entry_price', 't')} < 100 THEN 6
                WHEN ${fxUsd('entry_price', 't')} < 200 THEN 7
                ELSE 8
              END as range_order,
              ${fxUsd('pnl', 't')} as pnl,
              r_value,
              stop_loss
              FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
          )
          SELECT
            price_range,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value
          FROM price_ranges
          GROUP BY price_range, range_order
          ORDER BY range_order
        `;

        // Performance by Volume
        const performanceByVolumeQuery = `
          WITH trade_volumes AS (
            SELECT
              CASE
                WHEN executions IS NOT NULL AND jsonb_array_length(executions) > 0 THEN
                  (
                    SELECT COALESCE(SUM((exec->>'quantity')::numeric), 0)
                    FROM jsonb_array_elements(executions) AS exec
                  )
                ELSE quantity  -- Fractional quantities (crypto) require numeric, not integer
              END as total_volume,
              ${fxUsd('pnl', 't')} as pnl,
              r_value,
              stop_loss
              FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
          ),
          volume_ranges AS (
            SELECT
              CASE
                WHEN total_volume BETWEEN 2 AND 4 THEN '2-4'
                WHEN total_volume BETWEEN 5 AND 9 THEN '5-9'
                WHEN total_volume BETWEEN 10 AND 19 THEN '10-19'
                WHEN total_volume BETWEEN 20 AND 49 THEN '20-49'
                WHEN total_volume BETWEEN 50 AND 99 THEN '50-99'
                WHEN total_volume BETWEEN 100 AND 499 THEN '100-500'
                WHEN total_volume BETWEEN 500 AND 999 THEN '500-999'
                WHEN total_volume BETWEEN 1000 AND 1999 THEN '1K-2K'
                WHEN total_volume BETWEEN 2000 AND 2999 THEN '2K-3K'
                WHEN total_volume BETWEEN 3000 AND 4999 THEN '3K-5K'
                WHEN total_volume BETWEEN 5000 AND 9999 THEN '5K-10K'
                WHEN total_volume BETWEEN 10000 AND 19999 THEN '10K-20K'
                WHEN total_volume >= 20000 THEN '20K+'
                ELSE 'Other'
              END as volume_range,
              CASE
                WHEN total_volume BETWEEN 2 AND 4 THEN 1
                WHEN total_volume BETWEEN 5 AND 9 THEN 2
                WHEN total_volume BETWEEN 10 AND 19 THEN 3
                WHEN total_volume BETWEEN 20 AND 49 THEN 4
                WHEN total_volume BETWEEN 50 AND 99 THEN 5
                WHEN total_volume BETWEEN 100 AND 499 THEN 6
                WHEN total_volume BETWEEN 500 AND 999 THEN 7
                WHEN total_volume BETWEEN 1000 AND 1999 THEN 8
                WHEN total_volume BETWEEN 2000 AND 2999 THEN 9
                WHEN total_volume BETWEEN 3000 AND 4999 THEN 10
                WHEN total_volume BETWEEN 5000 AND 9999 THEN 11
                WHEN total_volume BETWEEN 10000 AND 19999 THEN 12
                WHEN total_volume >= 20000 THEN 13
                ELSE 14
              END as range_order,
              pnl,
              r_value,
              stop_loss
            FROM trade_volumes
          )
          SELECT
            volume_range,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COUNT(*) as trade_count
          FROM volume_ranges
          GROUP BY volume_range, range_order
          ORDER BY range_order
        `;

        // Performance by Position Size - Consistent dynamic ranges based on actual data
        const performanceByPositionSizeQuery = `
          WITH position_sizes AS (
            SELECT
              ABS(${fxUsd('entry_price', 't')} * t.quantity * ${tradeMultiplierSql('t')}) as position_size,
              ${fxUsd('pnl', 't')} as pnl,
              r_value,
              stop_loss
              FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
          ),
          stats AS (
            SELECT
              -- Determine increment based on max position size
              CASE
                WHEN MAX(position_size) <= 1000 THEN 100
                WHEN MAX(position_size) <= 5000 THEN 500
                WHEN MAX(position_size) <= 10000 THEN 1000
                WHEN MAX(position_size) <= 50000 THEN 5000
                WHEN MAX(position_size) <= 100000 THEN 10000
                WHEN MAX(position_size) <= 500000 THEN 50000
                ELSE 100000
              END as increment
            FROM position_sizes
            WHERE position_size > 0
          ),
          bucketed_trades AS (
            SELECT FLOOR(ps.position_size / s.increment) * s.increment AS range_start,
              s.increment, ps.pnl, ps.r_value, ps.stop_loss
            FROM position_sizes ps CROSS JOIN stats s
            WHERE ps.position_size > 0
          )
          SELECT
            range_start, range_start + increment AS range_end,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COUNT(*) as trade_count
          FROM bucketed_trades
          GROUP BY range_start, increment
          ORDER BY range_start
        `;

        // Performance by Hold Time
        const performanceByHoldTimeQuery = `
          WITH hold_time_analysis AS (
            SELECT
              CASE
                WHEN entry_time IS NULL OR exit_time IS NULL THEN 'Open Position'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 60 THEN '< 1 min'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 300 THEN '1-5 min'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 900 THEN '5-15 min'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 1800 THEN '15-30 min'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 3600 THEN '30-60 min'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 7200 THEN '1-2 hours'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 14400 THEN '2-4 hours'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 86400 THEN '4-24 hours'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 604800 THEN '1-7 days'
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 2592000 THEN '1-4 weeks'
                ELSE '1+ months'
              END as hold_time_range,
              CASE
                WHEN entry_time IS NULL OR exit_time IS NULL THEN 0
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 60 THEN 1
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 300 THEN 2
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 900 THEN 3
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 1800 THEN 4
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 3600 THEN 5
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 7200 THEN 6
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 14400 THEN 7
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 86400 THEN 8
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 604800 THEN 9
                WHEN EXTRACT(EPOCH FROM (exit_time::timestamp - entry_time::timestamp)) < 2592000 THEN 10
                ELSE 11
              END as range_order,
              ${fxUsd('pnl', 't')} as pnl,
              r_value,
              stop_loss,
              CASE WHEN pnl > 0 THEN 1 ELSE 0 END as is_winner
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND pnl IS NOT NULL
          )
          SELECT
            hold_time_range,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value,
            COUNT(*) as trade_count,
            SUM(is_winner) as winning_trades
          FROM hold_time_analysis
          GROUP BY hold_time_range, range_order
          ORDER BY range_order
        `;

        const [tradeDistResult, perfByPriceResult, perfByVolumeResult, perfByPositionSizeResult, perfByHoldTimeResult] = await Promise.all([
          db.query(tradeDistributionQuery, params),
          db.query(performanceByPriceQuery, params),
          db.query(performanceByVolumeQuery, params),
          db.query(performanceByPositionSizeQuery, params),
          db.query(performanceByHoldTimeQuery, params)
        ]);

        console.log('Chart data query results:', {
          tradeDistribution: tradeDistResult.rows,
          performanceByPrice: perfByPriceResult.rows,
          performanceByVolume: perfByVolumeResult.rows,
          performanceByPositionSize: perfByPositionSizeResult.rows,
          performanceByHoldTime: perfByHoldTimeResult.rows
        });

        // Process data into arrays matching the chart labels
        const priceLabels = ['< $2', '$2-4.99', '$5-9.99', '$10-19.99', '$20-49.99', '$50-99.99', '$100-199.99', '$200+'];
        const volumeLabels = ['2-4', '5-9', '10-19', '20-49', '50-99', '100-500', '500-999', '1K-2K', '2K-3K', '3K-5K', '5K-10K', '10K-20K', '20K+'];
        const holdTimeLabels = ['< 1 min', '1-5 min', '5-15 min', '15-30 min', '30-60 min', '1-2 hours', '2-4 hours', '4-24 hours', '1-7 days', '1-4 weeks', '1+ months'];

        const tradeDistribution = priceLabels.map(label => {
          const found = tradeDistResult.rows.find(row => row.price_range === label);
          return found ? parseInt(found.trade_count) : 0;
        });

        const performanceByPrice = priceLabels.map(label => {
          const found = perfByPriceResult.rows.find(row => row.price_range === label);
          return found ? parseFloat(found.total_pnl) : 0;
        });

        const performanceByPriceR = priceLabels.map(label => {
          const found = perfByPriceResult.rows.find(row => row.price_range === label);
          return found ? parseFloat(found.total_r_value) : 0;
        });

        const performanceByPriceCounts = priceLabels.map(label => {
          const found = tradeDistResult.rows.find(row => row.price_range === label);
          return found ? parseInt(found.trade_count) : 0;
        });

        // Dynamic volume categories - only include categories with data
        const volumeDataMap = new Map();
        const volumeRDataMap = new Map();
        const volumeCountMap = new Map();
        const volumeOrderMap = {
          '2-4': 1, '5-9': 2, '10-19': 3, '20-49': 4, '50-99': 5, '100-500': 6,
          '500-999': 7, '1K-2K': 8, '2K-3K': 9, '3K-5K': 10, '5K-10K': 11,
          '10K-20K': 12, '20K+': 13
        };

        // Collect data and filter out empty categories
        perfByVolumeResult.rows.forEach(row => {
          if (row.volume_range && row.volume_range !== 'Other' && parseFloat(row.total_pnl) !== 0) {
            volumeDataMap.set(row.volume_range, parseFloat(row.total_pnl));
            volumeRDataMap.set(row.volume_range, parseFloat(row.total_r_value || 0));
            volumeCountMap.set(row.volume_range, parseInt(row.trade_count || 0));
          }
        });

        // Sort by order and create arrays
        const sortedVolumeEntries = Array.from(volumeDataMap.entries())
          .sort((a, b) => (volumeOrderMap[a[0]] || 999) - (volumeOrderMap[b[0]] || 999));

        const dynamicVolumeLabels = sortedVolumeEntries.map(([label]) => label);
        const performanceByVolume = sortedVolumeEntries.map(([, pnl]) => pnl);
        const performanceByVolumeR = sortedVolumeEntries.map(([label]) => volumeRDataMap.get(label) || 0);
        const performanceByVolumeCounts = sortedVolumeEntries.map(([label]) => volumeCountMap.get(label) || 0);

        // Use the SQL bucket boundaries. The width depends on the largest
        // position in the result, and a rounded label must never merge rows.
        const formatBoundary = value => {
          const amount = Number(value);
          if (amount >= 1e6) return `$${(amount / 1e6).toFixed(1)}M`;
          if (amount >= 1000) return `$${amount / 1000}K`;
          return `$${amount}`;
        };
        const buckets = perfByPositionSizeResult.rows;
        const dynamicPositionSizeLabels = buckets.map(row =>
          `${formatBoundary(row.range_start)}-${formatBoundary(row.range_end)}`);
        const performanceByPositionSize = buckets.map(row => Number(row.total_pnl));
        const performanceByPositionSizeR = buckets.map(row => Number(row.total_r_value));
        const performanceByPositionSizeCounts = buckets.map(row => Number(row.trade_count));

        const performanceByHoldTime = holdTimeLabels.map(label => {
          const found = perfByHoldTimeResult.rows.find(row => row.hold_time_range === label);
          return found ? parseFloat(found.total_pnl) : 0;
        });

        const performanceByHoldTimeR = holdTimeLabels.map(label => {
          const found = perfByHoldTimeResult.rows.find(row => row.hold_time_range === label);
          return found ? parseFloat(found.total_r_value) : 0;
        });

        const performanceByHoldTimeCounts = holdTimeLabels.map(label => {
          const found = perfByHoldTimeResult.rows.find(row => row.hold_time_range === label);
          return found ? parseInt(found.trade_count) : 0;
        });

        // Day of Week Performance (timezone-aware and excluding weekends)
        // Convert entry_time from UTC to user's timezone for day extraction
        const { getUserTimezone } = require('../utils/timezone');
        const userTimezone = await getUserTimezone(req.user.id);

        // Timezone is appended after user_id ($1) and all filter params, so its
        // placeholder index depends on how many filters are active.
        const dowTzParam = params.length + 1;
        const dayOfWeekParams = params.concat([userTimezone]);

        const dayOfWeekQuery = `
          SELECT
            EXTRACT(DOW FROM (entry_time AT TIME ZONE $${dowTzParam})) as day_of_week,
            COUNT(*) as trade_count,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COALESCE(SUM(r_value) FILTER (WHERE stop_loss IS NOT NULL), 0) as total_r_value
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions}
            AND EXTRACT(DOW FROM (entry_time AT TIME ZONE $${dowTzParam})) NOT IN (0, 6) -- Exclude weekends
          GROUP BY EXTRACT(DOW FROM (entry_time AT TIME ZONE $${dowTzParam}))
          ORDER BY EXTRACT(DOW FROM (entry_time AT TIME ZONE $${dowTzParam}))
        `;

        const dayOfWeekResult = await db.query(dayOfWeekQuery, dayOfWeekParams);

        // Process day of week data - only weekdays (1=Monday, ..., 5=Friday)
        // Skip weekends entirely since stock markets are closed
        const dayOfWeekData = [];
        for (let i = 1; i <= 5; i++) { // Only weekdays: 1=Monday through 5=Friday
          const found = dayOfWeekResult.rows.find(row => parseInt(row.day_of_week) === i);
          dayOfWeekData.push({
            total_pnl: found ? parseFloat(found.total_pnl) : 0,
            total_r_value: found ? parseFloat(found.total_r_value) : 0,
            trade_count: found ? parseInt(found.trade_count) : 0
          });
        }

        // Daily Volume Data - Calculate from executions for accurate trading volume
        const dailyVolumeQuery = `
          WITH execution_volumes AS (
            SELECT
              trade_date,
              CASE
                WHEN executions IS NOT NULL AND jsonb_array_length(executions) > 0 THEN
                  (
                    SELECT COALESCE(SUM((exec->>'quantity')::numeric), 0)
                    FROM jsonb_array_elements(executions) AS exec
                  )
                ELSE quantity  -- Fractional quantities (crypto) require numeric, not integer
              END as trade_volume
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions}
          )
          SELECT
            trade_date,
            COALESCE(SUM(trade_volume), 0) as total_volume,
            COUNT(*) as trade_count
          FROM execution_volumes
          GROUP BY trade_date
          ORDER BY trade_date
        `;

        const dailyVolumeResult = await db.query(dailyVolumeQuery, params);

        const responseData = {
          tradeDistribution,
          performanceByPrice,
          performanceByPriceR,
          performanceByPriceCounts,
          performanceByVolume,
          performanceByVolumeR,
          performanceByVolumeCounts,
          performanceByPositionSize,
          performanceByPositionSizeR,
          performanceByPositionSizeCounts,
          performanceByHoldTime,
          performanceByHoldTimeR,
          performanceByHoldTimeCounts,
          dayOfWeek: dayOfWeekData,
          dailyVolume: dailyVolumeResult.rows,
          // Include dynamic labels for charts
          labels: {
            volume: dynamicVolumeLabels,
            price: priceLabels,
            positionSize: dynamicPositionSizeLabels,
            holdTime: holdTimeLabels
          }
        };

        // Cache until invalidated by trade mutations (24h fallback TTL)
        const cacheTTL = 24 * 60 * 60 * 1000;
        cache.set(cacheKey, responseData, cacheTTL);

        return responseData;
      });

      res.json(await convertForDisplay(req, isPro ? responseData : stripProChartData(responseData), {
        moneyArrayKeys: CHART_MONEY_ARRAYS,
        moneyLabelKeys: CHART_MONEY_LABELS
      }));
    } catch (error) {
      next(error);
    }
  },

  async getProfitLoss(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Profit/loss analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getWinRate(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Win rate analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getMonthlySummary(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Monthly summary analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getDailyAnalytics(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Daily analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getWeeklyAnalytics(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Weekly analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getMonthlyAnalytics(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Monthly analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getYearlyAnalytics(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Yearly analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getDrawdownAnalysis(req, res, next) {
    try {
      const filters = convertQueryToTradeFilters(req.query);
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);

      return await sendCachedAnalytics(req, res, 'drawdown_realized', {
        query: req.query,
        grp: groupByPosition
      }, async () => {
        // Same realized-by-local-exit-day series and peak-from-zero rule as the
        // Dashboard's Max Drawdown tile, which links here.
        const rows = await TradeQueries.getRealizedPnlSeries(req.user.id, filters);
        const { series, maxDrawdown } = TradeQueries.drawdownSeries(rows);
        return { drawdown: series, max_drawdown: maxDrawdown };
      });
    } catch (error) {
      next(error);
    }
  },

  async getRiskMetrics(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Risk metrics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getTradeDistribution(req, res, next) {
    try {
      return sendV1NotImplemented(res, 'Trade distribution analytics are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async getRecommendations(req, res, next) {
    try {
      console.log('[AI] Recommendations request started');

      // AI insights (full and dashboard summary) are Pro-only. Self-hosted
      // installs resolve every user to Pro.
      if (!(await isProUser(req))) {
        const { sendProTierRequired } = require('../middleware/tierAuth');
        return sendProTierRequired(res, 'free', 'AI insights require a Pro subscription');
      }

      // Dashboard summary mode — short, single insight for the AiInsightCard.
      // Cheaper than the full recommendation flow; works even when AI is not
      // configured (falls back to a deterministic insight derived from data).
      if (req.query.summary === 'true' || req.query.summary === '1') {
        return analyticsController.getRecommendationSummary(req, res, next);
      }

      const userSettings = await aiService.getUserSettings(req.user.id);

      if (!aiService.isProviderConfigured(userSettings)) {
        console.error('[AI] Recommendations provider configuration is incomplete');
        return sendAIUnavailable(res);
      }

      console.log(`[OK] AI provider configured: ${userSettings.provider}`);

      // Use buildFilterConditions for consistency
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const { startDate, endDate } = req.query;

      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);

      // Overview metrics: the same headline numbers as the Dashboard and the
      // Performance page (closed trades only for win rate and averages, USD
      // normalized, partial exits in total P&L, real profit factor).
      console.log('[DATA] Fetching trade metrics...');
      const dashboard = await loadDashboardAnalytics(req.user.id, req.query);
      const metrics = applyDashboardHeadline({}, dashboard.summary);
      // The prompt prints profit factor; don't hand the model 999.99 as data.
      if (Number(metrics.profit_factor) >= 999.99) {
        metrics.profit_factor = 'not defined (no losing trades)';
      }
      console.log(`[INFO] Found ${metrics.total_trades} trades for analysis`);

      // Get recent trade data for pattern analysis
      const tradesQuery = `
        SELECT
          symbol, entry_time, exit_time, entry_price, exit_price,
          quantity, side, pnl, pnl_percent, commission, fees, broker,
          trade_date, strategy, tags, notes
        FROM trades t
        WHERE t.user_id = $1 ${filterConditions}
        ORDER BY trade_date DESC, entry_time DESC
        LIMIT 100
      `;

      const tradesResult = await db.query(tradesQuery, params);
      await normalizeTradeRowsToUsd(tradesResult.rows);
      const trades = tradesResult.rows;

      // Get user's trading profile for personalized recommendations
      console.log('[USER] Fetching user trading profile...');
      let userProfileSettings = null;
      let tradingProfile = null;

      try {
        userProfileSettings = await User.getSettings(req.user.id);
        console.log('[CONFIG] User settings found:', !!userProfileSettings);

        if (userProfileSettings) {
          // Check if trading profile columns exist before accessing them
          tradingProfile = {
            tradingStrategies: userProfileSettings.trading_strategies || [],
            tradingStyles: userProfileSettings.trading_styles || [],
            riskTolerance: userProfileSettings.risk_tolerance || 'moderate',
            primaryMarkets: userProfileSettings.primary_markets || [],
            experienceLevel: userProfileSettings.experience_level || 'intermediate',
            averagePositionSize: userProfileSettings.average_position_size || 'medium',
            tradingGoals: userProfileSettings.trading_goals || [],
            preferredSectors: userProfileSettings.preferred_sectors || []
          };
          console.log('[PROFILE] Trading profile loaded with strategies:', tradingProfile.tradingStrategies.length);
        }
      } catch (settingsError) {
        console.warn('[WARNING] Failed to load user settings, continuing without trading profile:', settingsError.message);
        console.warn('This might be because trading profile columns do not exist in database yet');
        tradingProfile = null;
      }

      // Get sector performance data for AI analysis
      console.log('[SECTOR] Fetching sector performance for AI analysis...');
      let sectorData = null;
      try {
        // Get symbols and their P&L
        const symbolQuery = groupByPosition
          ? `
          WITH positions AS (
            SELECT
              COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol,
              SUM(${fxUsd('pnl', 't')}) as pnl,
              SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl
            FROM trades t
            WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
            GROUP BY COALESCE(NULLIF(underlying_symbol, ''), symbol), ${POSITION_GROUP_KEY}
          )
          SELECT
            symbol,
            COUNT(*) as total_trades,
            COALESCE(SUM(pnl), 0) as total_pnl,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
          FROM positions
          GROUP BY symbol
          HAVING COUNT(*) > 0
          ORDER BY total_pnl DESC
          LIMIT 15
        `
          : `
          SELECT
            symbol,
            COUNT(*) as total_trades,
            COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
            COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
          GROUP BY symbol
          HAVING COUNT(*) > 0
          ORDER BY total_pnl DESC
          LIMIT 15
        `;

        const symbolResult = await db.query(symbolQuery, params);
        const symbolData = symbolResult.rows;

        if (symbolData.length > 0) {
          console.log(`[ANALYSIS] Analyzing ${symbolData.length} symbols for sector data...`);

          // Read industries from symbol_categories table (populated by SymbolCategoryScheduler)
          const symbolList = symbolData.map(s => s.symbol);
          const catResult = await db.query(
            `SELECT symbol, finnhub_industry FROM symbol_categories WHERE symbol = ANY($1::text[])`,
            [symbolList]
          );
          const categories = new Map(catResult.rows.map(row => [row.symbol, row]));
          const { sectorMap } = sectorBreakdown(symbolData, categories);

          // Convert to array with calculated metrics
          sectorData = Array.from(sectorMap.values()).map(sector => ({
            ...sector,
            symbols: sector.symbols.map(row => row.symbol),
            win_rate: sector.total_trades > 0 ? ((sector.winning_trades / sector.total_trades) * 100).toFixed(1) : 0,
            avg_pnl: sector.total_trades > 0 ? (sector.total_pnl / sector.total_trades).toFixed(2) : 0
          })).sort((a, b) => b.total_pnl - a.total_pnl);

          console.log(`[COMPLETE] Sector analysis complete: ${sectorData.length} sectors identified`);
        } else {
          console.log('[SKIP] Skipping sector analysis - insufficient data');
        }
      } catch (error) {
        console.warn('[WARNING] Failed to fetch sector data for AI analysis:', error.message);
        sectorData = null;
      }

      // Generate AI recommendations with sector data
      console.log('[AI] Generating AI recommendations with sector analysis...');
      let recommendations;
      try {
        const dossierText = await AITraderContext.render(req.user.id, {
          sections: ['profile', 'observed', 'behavior', 'personality', 'edge', 'playbooks', 'risk']
        });
        recommendations = await aiService.generateResponse(req.user.id, analyticsController.buildRecommendationPrompt(metrics, trades, tradingProfile, sectorData, dossierText) + instructionsForPrompt(userProfileSettings?.ai_analysis_instructions));
        if (!recommendations) {
          throw new Error('AI service returned undefined recommendations');
        }
      } catch (aiError) {
        console.error('[ERROR] AI service error:', aiError.message);
        return sendAIUnavailable(res);
      }
      console.log('[SUCCESS] AI recommendations generated successfully');
      console.log('[DEBUG] Recommendations type:', typeof recommendations);
      console.log('[DEBUG] Recommendations content preview:', recommendations ? recommendations.substring(0, 100) + '...' : 'undefined');

      const response = {
        recommendations,
        analysisDate: new Date().toISOString(),
        tradesAnalyzed: trades.length,
        dateRange: {
          startDate: startDate || null,
          endDate: endDate || null
        }
      };

      console.log('[RESPONSE] Sending response with keys:', Object.keys(response));
      res.json(response);

    } catch (error) {
      console.error('Error generating recommendations:', error);
      return sendAIUnavailable(res);
    }
  },

  async getSectorPerformance(req, res, next) {
    try {
      console.log('[SECTOR] Starting sector performance analysis...');

      // Use buildFilterConditions for consistency
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const { startDate, endDate } = req.query;

      console.log('Sector performance request - Filters:', req.query);
      console.log('Sector performance - Query params:', params);

      // Get all symbols and their P&L from trades
      console.log('[QUERY] Fetching symbols and P&L from trades...');
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);
      const symbolQuery = groupByPosition
        ? `
        WITH positions AS (
            SELECT
            COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol,
            SUM(${fxUsd('pnl', 't')}) as pnl,
            SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
          GROUP BY COALESCE(NULLIF(underlying_symbol, ''), symbol), ${POSITION_GROUP_KEY}
        )
        SELECT
          symbol,
          COUNT(*) as total_trades,
          COALESCE(SUM(pnl), 0) as total_pnl,
          COALESCE(AVG(pnl), 0) as avg_pnl,
          COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
        FROM positions
        GROUP BY symbol
        HAVING COUNT(*) > 0
        ORDER BY total_pnl DESC
      `
        : `
        SELECT
          symbol,
          COUNT(*) as total_trades,
          COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
          COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
          COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
        FROM trades t
        WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
        GROUP BY symbol
        HAVING COUNT(*) > 0
        ORDER BY total_pnl DESC
      `;

      const symbolResult = await db.query(symbolQuery, params);
      const symbolData = symbolResult.rows;

      console.log(`[INFO] Found ${symbolData.length} unique symbols to analyze`);

      if (symbolData.length === 0) {
        return res.json({
          sectors: [],
          message: 'No trading data found for the selected date range'
        });
      }

      // Get industry data from permanent storage first (fast)
      console.log('[STORAGE] Fetching industry data from permanent storage...');
      const symbols = symbolData.map(s => s.symbol);

      // Get all categories from storage (including those that failed categorization)
      const storedQuery = `
        SELECT symbol, finnhub_industry, company_name
        FROM symbol_categories
        WHERE symbol = ANY($1::text[])
      `;
      const storedResult = await db.query(storedQuery, [symbols]);
      const storedCategories = new Map();

      for (const row of storedResult.rows) {
        storedCategories.set(row.symbol, row);
      }

      console.log(`[DATA] Found ${storedCategories.size} stored symbols in permanent storage`);

      const { sectorMap, categorizedCount, failedSymbols, uncategorizedSymbols } =
        sectorBreakdown(symbolData, storedCategories);

      // Convert map to array and calculate additional metrics
      const sectors = Array.from(sectorMap.values()).map(sector => ({
        ...sector,
        win_rate: sector.total_trades > 0 ? ((sector.winning_trades / sector.total_trades) * 100).toFixed(2) : 0,
        avg_pnl: sector.total_trades > 0 ? (sector.total_pnl / sector.total_trades).toFixed(2) : 0,
        symbol_count: sector.symbols.length
      })).sort((a, b) => b.total_pnl - a.total_pnl);

      console.log(`[RETURN] Returning ${sectors.length} sectors immediately`);

      const resultData = {
        sectors,
        analysisDate: new Date().toISOString(),
        symbolsAnalyzed: categorizedCount,
        totalSymbols: symbolData.length,
        uncategorizedSymbols: uncategorizedSymbols.length,
        failedSymbols: failedSymbols,
        processedSymbols: categorizedCount + failedSymbols,
        dateRange: {
          startDate: startDate || null,
          endDate: endDate || null
        }
      };

      // Uncategorized symbols will be picked up by the symbol category scheduler
      if (uncategorizedSymbols.length > 0) {
        console.log(`[INFO] ${uncategorizedSymbols.length} uncategorized symbols will be processed by the category scheduler`);
      }

      res.json(await convertForDisplay(req, resultData));

    } catch (error) {
      console.error('Error generating sector performance:', error);
      next(error);
    }
  },

  async categorizeSymbols(req, res, next) {
    try {
      console.log('[PROCESS] Starting symbol categorization process...');

      if (!finnhub.isConfigured()) {
        return res.status(400).json({
          error: 'Symbol categorization not available. Finnhub API key not configured.'
        });
      }

      // Run categorization for the current user's trades
      const result = await symbolCategories.categorizeNewSymbols(req.user.id);

      // Get current stats
      const stats = await symbolCategories.getStats();

      res.json({
        success: true,
        result,
        stats,
        message: `Categorized ${result.processed} of ${result.total} new symbols`
      });

    } catch (error) {
      console.error('Error categorizing symbols:', error);
      next(error);
    }
  },

  async getSymbolCategoryStats(req, res, next) {
    try {
      const stats = await symbolCategories.getStats();
      res.json({
        success: true,
        stats
      });
    } catch (error) {
      console.error('Error getting symbol category stats:', error);
      next(error);
    }
  },

  async getAvailableSectors(req, res, next) {
    try {
      const cacheKey = 'global_available_sectors';
      const cached = cache.get(cacheKey);
      if (cached) {
        return res.json({ sectors: cached });
      }

      const query = `
        SELECT DISTINCT finnhub_industry
        FROM symbol_categories
        WHERE finnhub_industry IS NOT NULL
        ORDER BY finnhub_industry
      `;

      const result = await db.query(query);
      const sectors = [...new Set([...result.rows.map(row => row.finnhub_industry), 'Index ETFs', 'Unclassified'])].sort();
      cache.set(cacheKey, sectors, 5 * 60 * 1000);

      res.json({ sectors });
    } catch (error) {
      console.error('Error getting available sectors:', error);
      next(error);
    }
  },

  async getAvailableBrokers(req, res, next) {
    try {
      const cacheKey = `trade_filter_brokers_${req.user.id}`;
      const cached = cache.get(cacheKey);
      if (cached) {
        return res.json({ brokers: cached });
      }

      const query = `
        SELECT DISTINCT broker
        FROM trades
        WHERE user_id = $1
          AND broker IS NOT NULL
          AND broker != ''
        ORDER BY broker
      `;

      const result = await db.query(query, [req.user.id]);
      const brokers = result.rows.map(row => row.broker);
      cache.set(cacheKey, brokers, 60 * 1000);

      res.json({ brokers });
    } catch (error) {
      console.error('Error getting available brokers:', error);
      next(error);
    }
  },

  async refreshSectorPerformance(req, res, next) {
    try {
      console.log('[REFRESH] Refreshing sector performance data...');

      // Use buildFilterConditions for consistency
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];

      const { startDate, endDate } = req.query;

      // Get all symbols and their P&L from trades
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);
      const symbolQuery = groupByPosition
        ? `
        WITH positions AS (
            SELECT
            COALESCE(NULLIF(underlying_symbol, ''), symbol) as symbol,
            SUM(${fxUsd('pnl', 't')}) as pnl,
            SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
          GROUP BY COALESCE(NULLIF(underlying_symbol, ''), symbol), ${POSITION_GROUP_KEY}
        )
        SELECT
          symbol,
          COUNT(*) as total_trades,
          COALESCE(SUM(pnl), 0) as total_pnl,
          COALESCE(AVG(pnl), 0) as avg_pnl,
          COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
        FROM positions
        GROUP BY symbol
        HAVING COUNT(*) > 0
        ORDER BY total_pnl DESC
      `
        : `
        SELECT
          symbol,
          COUNT(*) as total_trades,
          COALESCE(SUM(${fxUsd('pnl', 't')}), 0) as total_pnl,
          COALESCE(AVG(${fxUsd('pnl', 't')}), 0) as avg_pnl,
          COUNT(CASE WHEN ${be.isNot} AND pnl > 0 THEN 1 END) as winning_trades
        FROM trades t
        WHERE t.user_id = $1 ${filterConditions} AND ${CLOSED_TRADE_SQL}
        GROUP BY symbol
        HAVING COUNT(*) > 0
        ORDER BY total_pnl DESC
      `;

      const symbolResult = await db.query(symbolQuery, params);
      const symbolData = symbolResult.rows;

      if (symbolData.length === 0) {
        return res.json({
          sectors: [],
          message: 'No trading data found for the selected date range'
        });
      }

      const symbols = symbolData.map(s => s.symbol);

      // Get all categories from storage (including those that failed categorization)
      const storedQuery = `
        SELECT symbol, finnhub_industry, company_name
        FROM symbol_categories
        WHERE symbol = ANY($1::text[])
      `;
      const storedResult = await db.query(storedQuery, [symbols]);
      const storedCategories = new Map();

      for (const row of storedResult.rows) {
        storedCategories.set(row.symbol, row);
      }

      const { sectorMap, categorizedCount, failedSymbols, uncategorizedSymbols } =
        sectorBreakdown(symbolData, storedCategories);

      // Convert map to array and calculate additional metrics
      const sectors = Array.from(sectorMap.values()).map(sector => ({
        ...sector,
        win_rate: sector.total_trades > 0 ? ((sector.winning_trades / sector.total_trades) * 100).toFixed(2) : 0,
        avg_pnl: sector.total_trades > 0 ? (sector.total_pnl / sector.total_trades).toFixed(2) : 0,
        symbol_count: sector.symbols.length
      })).sort((a, b) => b.total_pnl - a.total_pnl);

      const resultData = {
        sectors,
        analysisDate: new Date().toISOString(),
        symbolsAnalyzed: categorizedCount,
        totalSymbols: symbolData.length,
        uncategorizedSymbols: uncategorizedSymbols.length,
        failedSymbols: failedSymbols,
        processedSymbols: categorizedCount + failedSymbols,
        dateRange: {
          startDate: startDate || null,
          endDate: endDate || null
        }
      };

      res.json(await convertForDisplay(req, resultData));

    } catch (error) {
      console.error('Error refreshing sector performance:', error);
      next(error);
    }
  },

  // Dashboard summary mode: short, single insight for the AiInsightCard.
  // Falls back to deterministic data-driven insight if AI isn't configured
  // (so free users still see a useful card). Caches aggressively per user+filter
  // so the dashboard doesn't burn AI credits on every refresh.
  async getRecommendationSummary(req, res, next) {
    try {
      const { filterConditions, params: filterParams } = await buildFilterConditions(req.query, req.user.id);
      const params = [req.user.id, ...filterParams];
      const filterHashKey = createFilterHash(convertQueryToTradeFilters(req.query));
      const groupByPosition = await isPositionGroupingEnabled(req.user.id);
      const be = await analyticsBreakevenPredicate(req.user.id, groupByPosition);
      const analysis_settings = await User.getSettings(req.user.id);
      const ai_analysis_instructions = analysis_settings?.ai_analysis_instructions || '';
      const summaryCacheKey = `ai_insight_summary_${req.user.id}_${filterHashKey}_grp${groupByPosition ? 'pos' : 'leg'}_be${createFilterHash(be)}_instructions${createFilterHash({ ai_analysis_instructions })}`;

      // The cached payload holds every candidate insight; which ones lead is
      // decided per request so stale observations rotate out on schedule.
      // Cache warmers pass insightWarmup so they do not count as views.
      const rotate = payload => InsightRotation.applyToSummary(req.user.id, payload, { record: !req.insightWarmup });

      const cached = cache.get(summaryCacheKey);
      if (cached) {
        return res.json(await rotate(cached));
      }

      const response = await coalesceInFlight(summaryCacheKey, async () => {
        // Keep the persistent lookup inside the single-flight section so a
        // cold process receiving several dashboard requests performs one DB
        // cache read, not one per waiter.
        const persisted = await AnalyticsCache.get(req.user.id, summaryCacheKey);
        if (persisted) {
          cache.set(summaryCacheKey, persisted, 60 * 60 * 1000);
          return persisted;
        }

        // Pull the analytics we need to derive an insight.
        const completedCte = groupByPosition
          ? `completed AS (
              SELECT
                SUM(${fxUsd('pnl', 't')}) as pnl,
                SUM(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0)) as gross_pnl
              FROM trades t
              WHERE t.user_id = $1 ${filterConditions}
                AND exit_price IS NOT NULL AND pnl IS NOT NULL
              GROUP BY ${POSITION_GROUP_KEY}
            )`
          : `completed AS (
              SELECT ${fxUsd('pnl', 't')} as pnl, ${fxUsd('commission', 't')} as commission, ${fxUsd('fees', 't')} as fees, quantity, tick_size, point_value, underlying_asset
              FROM trades t
              WHERE t.user_id = $1 ${filterConditions}
                AND exit_price IS NOT NULL AND pnl IS NOT NULL
            )`;

        const dataQuery = `
          WITH ${completedCte}
          SELECT
            (SELECT COUNT(*) FROM completed)::integer AS total_trades,
            (SELECT COUNT(*) FROM completed WHERE ${be.isNot} AND pnl > 0)::integer AS winning_trades,
            (SELECT COUNT(*) FROM completed WHERE ${be.isNot} AND pnl < 0)::integer AS losing_trades,
            (SELECT COALESCE(SUM(pnl), 0) FROM completed)::numeric AS total_pnl,
            (SELECT COALESCE(AVG(pnl), 0) FROM completed WHERE ${be.isNot} AND pnl > 0)::numeric AS avg_win,
            (SELECT COALESCE(AVG(pnl), 0) FROM completed WHERE ${be.isNot} AND pnl < 0)::numeric AS avg_loss
        `;
        const dataResult = await db.query(dataQuery, params);
        const m = dataResult.rows[0] || {};
        const totalTrades = parseInt(m.total_trades) || 0;

        // Not enough data yet — return an empty-state insight.
        if (totalTrades < 5) {
          const emptyInsight = {
            type: 'system',
            priority: 10,
            headline: 'Your insights unlock at 10 trades',
            body: totalTrades === 0
              ? 'Import your first trades to unlock AI-powered insights about your edge.'
              : `You've logged ${totalTrades} trade${totalTrades === 1 ? '' : 's'}. Insights become useful around 10+ trades.`,
            source: 'system',
            action_label: 'Import trades',
            action_url: '/import'
          };
          const response = {
            summary: emptyInsight,
            summaries: [emptyInsight],
            analysisDate: new Date().toISOString(),
            tradesAnalyzed: totalTrades
          };
          cache.set(summaryCacheKey, response, 60 * 60 * 1000); // 1h
          await AnalyticsCache.set(req.user.id, summaryCacheKey, response, 60);
          return response;
        }

        // -- Performance edge insights --
        // Judge edge on recent trades so the card reflects how the user is
        // trading now, not a setup that carried them months ago. Widen the
        // window only when the recent sample is too thin to say anything.
        const edgeWindow = await analyticsController.loadEdgeWindow(params, filterConditions, be);
        const edgeInsights = analyticsController.buildEdgeInsights({
          ...edgeWindow,
          baseline: {
            n: totalTrades,
            wins: parseInt(m.winning_trades) || 0
          }
        });

        // -- Open-position context: earnings + news insights --
        const contextInsights = await analyticsController
          .computeOpenPositionInsights(req.user.id)
          .catch(err => {
            console.warn('[AI] open-position insights failed:', err.message);
            return [];
          });

        // -- Trader-dossier insights: tendencies, streaks, discipline --
        const dossierInsights = await analyticsController
          .computeDossierInsights(req.user.id)
          .catch(err => {
            console.warn('[AI] dossier insights failed:', err.message);
            return [];
          });

        // Final insights list, sorted by priority desc (higher = more urgent /
        // more time-sensitive). Caller can render top-N or paginate.
        let summaries = [...contextInsights, ...dossierInsights, ...edgeInsights].sort(
          (a, b) => (b.priority || 0) - (a.priority || 0)
        );

        // Optionally enrich with AI if (a) user has an AI provider configured
        // AND (b) billing is disabled OR they're on the Pro tier. The
        // deterministic insights remain the floor; AI just rewrites the
        // recommendation bodies with deeper, context-aware analysis.
        try {
          const useAI = await analyticsController.shouldUseAIEnrichment(req.user.id);
          if (useAI) {
            summaries = await analyticsController.enrichInsightsWithAI(req.user.id, summaries, ai_analysis_instructions);
          }
        } catch (aiErr) {
          console.warn('[AI] enrichment failed, returning deterministic insights:', aiErr.message);
        }

        const response = {
          // Keep `summary` for backward compat (current frontend reads the
          // single top insight). New clients should iterate `summaries`.
          summary: summaries[0] || null,
          summaries,
          analysisDate: new Date().toISOString(),
          tradesAnalyzed: totalTrades
        };

        // 1h cache: earnings and news shift more frequently than pure analytics.
        // The whole payload (incl. the deterministic edge insight) is cheap to
        // recompute, so a shorter TTL keeps the dashboard timely without
        // hammering Finnhub.
        cache.set(summaryCacheKey, response, 60 * 60 * 1000);
        await AnalyticsCache.set(req.user.id, summaryCacheKey, response, 60);
        return response;
      });

      return res.json(await rotate(response));
    } catch (err) {
      console.error('[AI] summary error:', err);
      return res.status(500).json({ error: 'Failed to compute insight summary' });
    }
  },

  // Recent-window stats for the dashboard edge insights: overall win/loss
  // shape plus per-symbol and per-strategy results. Returns the narrowest
  // window in EDGE_WINDOWS_DAYS with enough closed trades, else the whole
  // filtered range (windowDays: null).
  async loadEdgeWindow(params, filterConditions, be) {
    for (const windowDays of [...EDGE_WINDOWS_DAYS, null]) {
      const windowParams = [...params];
      let windowClause = '';
      if (windowDays) {
        windowParams.push(new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
        windowClause = `AND COALESCE(t.trade_date, t.exit_time::date) >= $${windowParams.length}::date`;
      }

      const result = await db.query(`
        WITH completed AS (
          SELECT symbol, strategy, ${fxUsd('pnl', 't')} as pnl, ${fxUsd('commission', 't')} as commission, ${fxUsd('fees', 't')} as fees, quantity, tick_size, point_value, underlying_asset
          FROM trades t
          WHERE t.user_id = $1 ${filterConditions}
            AND exit_price IS NOT NULL AND pnl IS NOT NULL
            ${windowClause}
        ),
        sym AS (
          SELECT symbol, COUNT(*) AS n, COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) AS wins, COALESCE(SUM(pnl), 0) AS pnl,
                 COALESCE(SUM(pnl * pnl), 0) AS sq
          FROM completed
          GROUP BY symbol
          HAVING COUNT(*) >= 3
        ),
        strat AS (
          SELECT strategy, COUNT(*) AS n, COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) AS wins, COALESCE(SUM(pnl), 0) AS pnl,
                 COALESCE(SUM(pnl * pnl), 0) AS sq
          FROM completed
          WHERE strategy IS NOT NULL AND strategy <> ''
          GROUP BY strategy
          HAVING COUNT(*) >= 3
        )
        SELECT 'overall' AS kind, NULL AS label, COUNT(*) AS n,
               COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0) AS wins,
               COALESCE(SUM(pnl), 0) AS pnl,
               COALESCE(SUM(pnl * pnl), 0) AS sq,
               AVG(pnl) FILTER (WHERE ${be.isNot} AND pnl > 0) AS avg_win,
               AVG(pnl) FILTER (WHERE ${be.isNot} AND pnl < 0) AS avg_loss
        FROM completed
        UNION ALL
        SELECT 'symbol', symbol, n, wins, pnl, sq, NULL, NULL FROM sym
        UNION ALL
        SELECT 'strategy', strategy, n, wins, pnl, sq, NULL, NULL FROM strat
      `, windowParams);

      const rows = result.rows.map(row => ({
        kind: row.kind,
        label: row.label,
        n: parseInt(row.n) || 0,
        wins: parseInt(row.wins) || 0,
        pnl: parseFloat(row.pnl) || 0,
        sq: parseFloat(row.sq) || 0,
        avg_win: Math.abs(parseFloat(row.avg_win) || 0),
        avg_loss: Math.abs(parseFloat(row.avg_loss) || 0)
      }));
      const overall = rows.find(row => row.kind === 'overall') || { n: 0, wins: 0, pnl: 0, sq: 0, avg_win: 0, avg_loss: 0 };
      if (windowDays === null || overall.n >= EDGE_MIN_WINDOW_TRADES) {
        return {
          windowDays,
          overall,
          groups: rows.filter(row => row.kind !== 'overall').sort((a, b) => b.pnl - a.pnl)
        };
      }
    }
    return null;
  },

  /**
   * Candidate edge insights from a recent window: the strongest and weakest
   * symbol/setup, a win-rate shift against the full range, and the win/loss
   * size balance. Each carries a stable `key` so the rotation layer can
   * retire it once it has led the card for a while. Pure, so unit-testable.
   */
  buildEdgeInsights(edgeWindow) {
    if (!edgeWindow || !edgeWindow.overall || edgeWindow.overall.n === 0) return [];
    const { windowDays, overall, groups = [], baseline } = edgeWindow;
    const insights = [];
    const span = windowDays ? `in the last ${windowDays} days` : 'in this range';
    const keyLabel = label => String(label).toLowerCase().slice(0, 100);
    const pct = (wins, n) => (n > 0 ? (wins / n) * 100 : 0);

    // A symbol or setup is named only when its average trade stands apart
    // from the rest of the window by more than chance (insightEvidence.js).
    // The best and worst were picked from many groups, hence the 'picked'
    // bar. Weak evidence keeps the caution; none means no card.
    const rest = g => ({ n: overall.n - g.n, sum: overall.pnl - g.pnl, sq: (overall.sq || 0) - (g.sq || 0) });
    const standing = g => (g.sq == null || overall.sq == null)
      ? { strength: 'none', direction: 'same' }
      : compareMeans({ n: g.n, sum: g.pnl, sq: g.sq }, rest(g), 'picked');
    const graded = groups.map(g => ({ ...g, ...standing(g) }));

    // The top two winners, so a retired leader has a successor.
    graded.filter(g => g.pnl > 0 && g.direction === 'higher' && isGraded(g.strength)).slice(0, 2).forEach((best, rank) => {
      const isSymbol = best.kind === 'symbol';
      insights.push({
        type: 'edge',
        key: `edge:best:${best.kind}:${keyLabel(best.label)}`,
        priority: rank === 0 ? 30 : 26,
        headline: isSymbol ? `${best.label} stands out in your results` : `Your ${best.label} setup stands out`,
        body: worded(best.strength, `${pct(best.wins, best.n).toFixed(0)}% win rate across ${best.n} ${isSymbol ? 'trades on this symbol' : 'attempts of this setup'} ${span}, +$${best.pnl.toFixed(0)} net, above your other trades. Compare these trades with the rest to see what sets them apart.`),
        evidence: best.strength,
        source: 'computed',
        action_label: isSymbol ? `View ${best.label} trades` : 'View setup breakdown',
        action_url: isSymbol ? `/trades?symbol=${encodeURIComponent(best.label)}` : '/metrics#strategies'
      });
    });

    const worst = graded.filter(g => g.pnl < 0 && g.direction === 'lower' && isGraded(g.strength)).pop() || null;
    if (worst) {
      const isSymbol = worst.kind === 'symbol';
      insights.push({
        type: 'edge',
        key: `edge:leak:${worst.kind}:${keyLabel(worst.label)}`,
        priority: 32,
        headline: isSymbol ? `${worst.label} trails your other trades` : `Your ${worst.label} setup trails your other trades`,
        body: worded(worst.strength, `${worst.n} trades ${span}, ${pct(worst.wins, worst.n).toFixed(0)}% winners, -$${Math.abs(worst.pnl).toFixed(0)} net, below your other trades. Compare these trades with your better ones before taking the next one.`),
        evidence: worst.strength,
        source: 'computed',
        action_label: 'Investigate',
        action_url: isSymbol ? `/trades?symbol=${encodeURIComponent(worst.label)}` : '/metrics#strategies'
      });
    }

    // Recent win rate against the full filtered range. Only meaningful when
    // the window is a real subset with enough trades on both sides.
    if (windowDays && baseline && overall.n >= EDGE_MIN_WINDOW_TRADES && baseline.n >= overall.n + 10) {
      // Recent trades against the earlier ones, not against a total that includes them.
      const earlier = { n: baseline.n - overall.n, wins: baseline.wins - overall.wins };
      const recentRate = pct(overall.wins, overall.n);
      const earlierRate = pct(earlier.wins, earlier.n);
      const { strength, direction } = compareRates(overall.wins, overall.n, earlier.wins, earlier.n);
      if (isGraded(strength)) {
        const down = direction === 'lower';
        insights.push({
          type: 'edge',
          key: `edge:winrate-shift:${down ? 'down' : 'up'}`,
          priority: down ? 34 : 28,
          headline: down
            ? `Win rate down to ${recentRate.toFixed(0)}% ${span}`
            : `Win rate up to ${recentRate.toFixed(0)}% ${span}`,
          body: worded(strength, down
            ? `${overall.wins} of ${overall.n} recent trades won, against ${earlierRate.toFixed(0)}% of your ${earlier.n} earlier trades. Compare your recent losers with your best setups before adding size.`
            : `${overall.wins} of ${overall.n} recent trades won, against ${earlierRate.toFixed(0)}% of your ${earlier.n} earlier trades. Note what changed so you can check whether it holds.`),
          evidence: strength,
          source: 'computed',
          action_label: 'Review recent trades',
          action_url: '/trades'
        });
      }
    }

    const { avg_win: avgWin, avg_loss: avgLoss } = overall;
    // Averages over a handful of trades say little, so the size balance needs a minimum sample.
    const enoughForPayoff = overall.n >= MIN_GROUP.weak;
    if (enoughForPayoff && avgWin > 0 && avgLoss > 0 && avgLoss / avgWin > 1.5) {
      insights.push({
        type: 'edge',
        key: 'edge:payoff:weak',
        priority: 33,
        headline: 'Your losses are bigger than your wins',
        body: `Avg loss $${avgLoss.toFixed(0)} vs avg win $${avgWin.toFixed(0)} across ${overall.n} trades ${span}. Max Loss Per Trade in the What-If Simulator shows what capping losses would have changed.`,
        source: 'computed',
        action_label: 'View full analytics',
        action_url: '/analytics'
      });
    } else if (enoughForPayoff && avgWin > 0 && avgLoss > 0 && avgWin / avgLoss > 1.5) {
      insights.push({
        type: 'edge',
        key: 'edge:payoff:strong',
        priority: 24,
        headline: `Your wins are ${(avgWin / avgLoss).toFixed(1)}x your losses`,
        body: `Across ${overall.n} trades ${span} (${pct(overall.wins, overall.n).toFixed(0)}% winners), your average loss is the smaller of the two.`,
        source: 'computed',
        action_label: 'View full analytics',
        action_url: '/analytics'
      });
    }

    if (insights.length === 0) {
      insights.push({
        type: 'edge',
        key: `edge:summary:${windowDays || 'range'}`,
        priority: 20,
        headline: `${overall.n} trades ${span}`,
        body: `Win rate ${pct(overall.wins, overall.n).toFixed(0)}%. Avg win $${avgWin.toFixed(0)}, avg loss $${avgLoss.toFixed(0)}. Tag setups on your trades so the card can tell you which ones are working.`,
        source: 'computed',
        action_label: 'View full analytics',
        action_url: '/analytics'
      });
    }

    return insights;
  },

  // Build insights from the user's currently-open positions:
  //   - Earnings alerts (any open position with earnings inside the next 14d)
  //   - Per-symbol news insights using actual headlines + position context
  //
  // Each insight is enriched with the user's historical performance on the
  // symbol (win rate, trade count, avg P&L) so recommendations can be
  // grounded in the user's own track record rather than generic advice.
  async computeOpenPositionInsights(userId) {
    const insights = [];

    // Use remaining fills for both the quoted average and dollar exposure.
    const openQuery = `
      ${openTradesSql()}
      SELECT symbol, SUM(net_position) AS total_qty,
             SUM(net_position * ${fxUsd('entry_price', '')}) / SUM(net_position) AS avg_entry,
             MIN(side) AS side, MIN(entry_time) AS opened_at,
             BOOL_OR(LOWER(strategy) IN ('swing_trading', 'swing', 'position_trading')) AS planned_multi_day,
             COUNT(*)::integer AS legs,
             COUNT(*) FILTER (WHERE stop_loss IS NULL)::integer AS legs_without_stop,
             CASE WHEN BOOL_AND(cost_multiplier IS NOT NULL)
               THEN SUM(net_position * ${fxUsd('entry_price', '')} * cost_multiplier) END AS exposure
      FROM trade_executions
      WHERE net_position > 0 AND symbol <> ''
      GROUP BY symbol
      HAVING COUNT(DISTINCT side) = 1
      LIMIT 50
    `;
    let openRows = [];
    try {
      const result = await db.query(openQuery, [userId]);
      openRows = result.rows;
    } catch (err) {
      console.warn('[AI] open-position lookup failed:', err.message);
      return [];
    }
    if (openRows.length === 0) return [];

    const symbols = openRows.map(r => r.symbol);
    const positionBySymbol = new Map(openRows.map(r => [r.symbol.toUpperCase(), r]));

    // Fetch user's historical performance on each open-position symbol. This
    // gives every recommendation an evidence base — "you've won 9 of 12 trades
    // on AAPL" is dramatically more actionable than "consider your handling."
    const historyBySymbol = new Map();
    try {
      const be = await rawBreakevenPredicate(userId);
      const histResult = await db.query(`
        SELECT
          UPPER(symbol) AS symbol,
          COUNT(*)::integer AS trade_count,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl > 0)::integer AS wins,
          COUNT(*) FILTER (WHERE ${be.isNot} AND pnl < 0)::integer AS losses,
          COALESCE(AVG(${fxUsd('pnl', '')}), 0)::numeric AS avg_pnl,
          COALESCE(SUM(${fxUsd('pnl', '')}), 0)::numeric AS total_pnl
        FROM trades
        WHERE user_id = $1
          AND symbol = ANY($2::text[])
          AND exit_price IS NOT NULL
          AND pnl IS NOT NULL
        GROUP BY UPPER(symbol)
      `, [userId, symbols]);
      for (const row of histResult.rows) {
        historyBySymbol.set(row.symbol, {
          tradeCount: parseInt(row.trade_count) || 0,
          wins: parseInt(row.wins) || 0,
          losses: parseInt(row.losses) || 0,
          avgPnl: parseFloat(row.avg_pnl) || 0,
          totalPnl: parseFloat(row.total_pnl) || 0,
          winRate: parseInt(row.trade_count) > 0
            ? (parseInt(row.wins) / parseInt(row.trade_count)) * 100
            : null
        });
      }
    } catch (err) {
      console.warn('[AI] history lookup failed:', err.message);
      // Continue without per-symbol history; recommendations degrade gracefully.
    }

    // Wraps the per-symbol historical context into a one-sentence preamble.
    // Returns "" if there's no history (new symbol for the user) so the
    // caller can decide whether to include it.
    const historyClause = (sym) => {
      const h = historyBySymbol.get(sym);
      if (!h || h.tradeCount === 0) return '';
      if (h.tradeCount < 3) {
        return `You've only traded ${sym} ${h.tradeCount} time${h.tradeCount === 1 ? '' : 's'} before — small sample, edge unproven.`;
      }
      const wr = h.winRate;
      const verdict = wr >= 65 ? 'this is a high-conviction name for you'
        : wr >= 55 ? 'you have a positive edge here'
        : wr >= 45 ? 'your edge is roughly coin-flip'
        : 'your historical performance on this name is poor';
      return `You've traded ${sym} ${h.tradeCount} times before with a ${wr.toFixed(0)}% win rate — ${verdict}.`;
    };

    // Specific action recommendation given news tone, position direction,
    // and the user's historical edge on the symbol. Concrete percentages
    // beat soft "consider your handling" language.
    const newsAction = (tone, sideLabel, h) => {
      const strongEdge = h && h.tradeCount >= 5 && h.winRate >= 60;
      const weakEdge = h && h.tradeCount >= 5 && h.winRate < 45;

      if (tone === 'positive' && sideLabel === 'long') {
        if (weakEdge) return 'Action: this is your chance to exit at strength. Trim 50%+ and tighten the stop on the remainder.';
        if (strongEdge) return 'Action: let it run with a trailing stop, or trim 25% to bank gains and ride the rest.';
        return 'Action: trim 25–33% to lock in a partial win; move the stop on the remainder to break-even.';
      }
      if (tone === 'positive' && sideLabel === 'short') {
        return 'Action: your short is fighting the tape. Close half now, move stop to break-even on the rest, and reassess the thesis tonight.';
      }
      if (tone === 'negative' && sideLabel === 'long') {
        if (weakEdge) return 'Action: exit fully — you have no edge on this name and the news is against you.';
        if (strongEdge) return 'Action: trim 25–50% to reduce gross exposure, tighten the stop, and only hold if your specific entry thesis still applies.';
        return 'Action: trim 25–50% and tighten the stop below the level the news is testing. If your thesis was tied to this news, exit fully.';
      }
      if (tone === 'negative' && sideLabel === 'short') {
        return 'Action: tailwind for your short. Trail the stop down behind the move; consider adding only if the position is small and risk is defined.';
      }
      // Neutral tone — soft guidance but still concrete.
      return 'Action: scan the article and ask if anything changes your thesis. If not, hold; if yes, size down 25%.';
    };

    // Specific earnings action recommendation given days until report,
    // position direction, position-size context, and historical edge.
    const earningsAction = (daysUntil, sideLabel, h) => {
      const strongEdge = h && h.tradeCount >= 5 && h.winRate >= 60;
      const weakEdge = h && h.tradeCount >= 5 && h.winRate < 45;
      const urgent = daysUntil <= 1;

      if (sideLabel === 'long') {
        if (urgent) {
          if (weakEdge) return 'Action: close the position before the bell. Your historical edge does not justify binary event risk.';
          if (strongEdge) return 'Action: you have an edge on this name, but earnings is still binary. Trim to half and let the rest ride if your conviction is high.';
          return 'Action: trim to half position before the bell, or close fully. The volatility ranges typically blow through normal stops.';
        }
        if (daysUntil <= 3) {
          return `Action: define your plan in the next 24h. Default: trim ${weakEdge ? '50%+' : '25–50%'} now and decide on the remainder by ${daysUntil === 2 ? 'tomorrow' : 'the day before'}.`;
        }
        return `Action: ${weakEdge ? 'plan to exit before the report' : 'decide whether to hold through or close before the date'}. Earnings adds binary risk that won't respect your normal stop.`;
      }
      // Short position
      if (urgent) {
        return 'Action: short into earnings is high-variance. Size down, define max loss with a hard stop, or close partial — short squeezes happen on beats.';
      }
      if (daysUntil <= 3) {
        return 'Action: tighten the stop and reduce size by at least 25% before the report. Asymmetric upside risk against you.';
      }
      return 'Action: have an exit plan before earnings day. Short squeezes from surprise beats can take out wide stops.';
    };

    // === Position management (no market data needed) ===
    try {
      const holdResult = await db.query(`
        SELECT percentile_cont(0.5) WITHIN GROUP (
                 ORDER BY EXTRACT(EPOCH FROM (exit_time - entry_time)) / 3600
               ) AS median_hold_hours,
               COUNT(*)::integer AS samples
        FROM trades
        WHERE user_id = $1
          AND exit_price IS NOT NULL
          AND exit_time > entry_time
          AND exit_time >= NOW() - INTERVAL '90 days'
      `, [userId]);
      const holdRow = holdResult.rows[0] || {};
      insights.push(...analyticsController.buildPositionInsights({
        positions: openRows,
        medianHoldHours: (parseInt(holdRow.samples) || 0) >= 5 ? parseFloat(holdRow.median_hold_hours) : null,
        historyBySymbol
      }));
    } catch (err) {
      console.warn('[AI] position insight failed:', err.message);
    }

    // === Earnings alerts ===
    try {
      const EarningsService = require('../services/earningsService');
      const earnings = await EarningsService.getEarningsForSymbols(symbols);
      const today = getDateInTimezone(new Date(), await getUserTimezone(userId));
      const todayMs = Date.parse(today + 'T00:00:00Z');

      for (const e of earnings || []) {
        if (!e || !e.symbol || !e.date) continue;
        const earningsDate = new Date(e.date);
        if (Number.isNaN(earningsDate.getTime())) continue;
        earningsDate.setUTCHours(0, 0, 0, 0);
        const daysUntil = (earningsDate.getTime() - todayMs) / 86400000;
        if (daysUntil < 0 || daysUntil > 14) continue;

        const pos = positionBySymbol.get(String(e.symbol).toUpperCase());
        if (!pos) continue;

        const epsEst = parseFloat(e.epsEstimate);
        const revEst = parseFloat(e.revenueEstimate);
        const qty = Math.abs(parseFloat(pos.total_qty) || 0);
        const avgEntry = parseFloat(pos.avg_entry) || 0;
        const sideLabel = String(pos.side || 'long').toLowerCase() === 'short' ? 'short' : 'long';

        const whenLabel = daysUntil === 0 ? 'today'
          : daysUntil === 1 ? 'tomorrow'
          : `in ${daysUntil} days`;
        const hourLabel = e.hour === 'bmo' ? 'before open'
          : e.hour === 'amc' ? 'after close'
          : '';

        const sym = String(e.symbol).toUpperCase();
        const history = historyBySymbol.get(sym);

        const bits = [];
        bits.push(`Your ${sideLabel} position: ${qty} sh @ $${avgEntry.toFixed(2)} avg.`);
        if (Number.isFinite(epsEst)) bits.push(`Street consensus: $${epsEst.toFixed(2)} EPS.`);
        if (Number.isFinite(revEst)) {
          const revB = (revEst / 1e9).toFixed(2);
          bits.push(`Revenue: $${revB}B est.`);
        }
        const hist = historyClause(sym);
        if (hist) bits.push(hist);
        bits.push(earningsAction(daysUntil, sideLabel, history));

        insights.push({
          type: 'earnings',
          priority: daysUntil <= 1 ? 100 : daysUntil <= 3 ? 80 : 60,
          headline: `${e.symbol} reports earnings ${whenLabel}${hourLabel ? ` (${hourLabel})` : ''}`,
          body: bits.join(' '),
          source: 'context',
          action_label: `View ${e.symbol} trades`,
          action_url: `/trades?symbol=${encodeURIComponent(e.symbol)}`
        });
      }
    } catch (err) {
      console.warn('[AI] earnings insight failed:', err.message);
    }

    // === Per-symbol news insights ===
    // For each open position with recent news, surface the most signal-rich
    // headline and infer rough tone via keyword matching. Finnhub free tier
    // doesn't include sentiment, so this is intentionally crude — it catches
    // the obvious signals (beats/raises/upgrades vs. miss/cut/downgrade/
    // recall) and leaves "neutral" as the safe fallback rather than guessing.
    try {
      const NewsService = require('../services/newsService');
      const newsItems = await NewsService.getNewsForSymbols(symbols);
      const nowSeconds = Date.now() / 1000;
      const dayAgo = nowSeconds - 36 * 60 * 60; // 36h window — catches overnight news

      // Group recent items by symbol.
      const itemsBySymbol = new Map();
      for (const item of newsItems || []) {
        if (!item || !item.symbol || !item.headline) continue;
        const ts = Number(item.datetime) || 0;
        if (ts < dayAgo || ts > nowSeconds) continue;
        const sym = String(item.symbol).toUpperCase();
        if (!itemsBySymbol.has(sym)) itemsBySymbol.set(sym, []);
        itemsBySymbol.get(sym).push(item);
      }

      // Sort the per-symbol list and surface up to 4 strongest news insights
      // overall (so a user with many open positions doesn't drown in news).
      const ranked = [];
      for (const [sym, list] of itemsBySymbol.entries()) {
        const pos = positionBySymbol.get(sym);
        if (!pos) continue;
        // Score each headline: keyword tone strength + recency.
        const scored = list.map(item => {
          const tone = classifyHeadlineTone(item.headline);
          const ageHours = Math.max(0, (nowSeconds - Number(item.datetime || 0)) / 3600);
          // Stronger keyword signals + fresher articles rank higher.
          const score = (tone.magnitude * 10) + Math.max(0, 24 - ageHours);
          return { item, tone, score };
        }).sort((a, b) => b.score - a.score);

        const top = scored[0];
        if (!top) continue;
        ranked.push({ sym, pos, top, count: list.length });
      }

      // Show up to 4, prioritizing strong tone signals over volume alone.
      ranked.sort((a, b) => b.top.score - a.top.score);

      for (const { sym, pos, top, count } of ranked.slice(0, 4)) {
        const sideLabel = String(pos.side || 'long').toLowerCase() === 'short' ? 'short' : 'long';
        const qty = Math.abs(parseFloat(pos.total_qty) || 0);
        const headlineText = String(top.item.headline || '').trim();
        const source = top.item.source ? String(top.item.source).trim() : '';
        const tone = top.tone.label; // 'positive' | 'negative' | 'neutral'
        const history = historyBySymbol.get(sym);

        // Headline as the insight headline; body gets context + concrete action.
        const insightHeadline = `${sym}: ${headlineText}`;
        const bodyParts = [];
        if (source) bodyParts.push(source + '.');
        bodyParts.push(`Your ${sideLabel} position: ${qty} sh.`);
        if (tone === 'positive' && sideLabel === 'long') bodyParts.push('Headline tone reads positive for the long.');
        else if (tone === 'positive' && sideLabel === 'short') bodyParts.push('Headline tone reads positive — bad for the short.');
        else if (tone === 'negative' && sideLabel === 'long') bodyParts.push('Headline tone reads negative — bad for the long.');
        else if (tone === 'negative' && sideLabel === 'short') bodyParts.push('Headline tone reads negative — good for the short.');
        else if (count >= 4) bodyParts.push(`${count} headlines in the last 36h — something is moving the name.`);

        const hist = historyClause(sym);
        if (hist) bodyParts.push(hist);
        bodyParts.push(newsAction(tone, sideLabel, history));

        // Priority: stronger keyword tone = higher priority. Neutral = lower.
        const priority = tone === 'neutral'
          ? 40 + Math.min(15, count * 3)
          : 70 + Math.min(20, top.tone.magnitude * 5);

        insights.push({
          type: 'news',
          priority,
          tone,
          headline: insightHeadline,
          body: bodyParts.join(' '),
          source: 'context',
          action_label: top.item.url ? 'Read article' : 'Open news rail',
          action_url: top.item.url || '/dashboard',
          external_url: !!top.item.url
        });
      }
    } catch (err) {
      console.warn('[AI] news insight failed:', err.message);
    }

    return insights;
  },

  /**
   * Management insights for open positions that need no market data: a
   * position held far past the user's normal hold time, open positions with
   * no stop on record, and exposure concentrated in one symbol. Aging and
   * concentration keys include the symbol, so a new problem position gets a
   * fresh insight. Pure, so unit-testable.
   */
  buildPositionInsights({ positions = [], medianHoldHours = null, historyBySymbol = new Map(), now = Date.now() } = {}) {
    const insights = [];
    if (!positions.length) return insights;
    const HOUR_MS = 60 * 60 * 1000;
    const durationLabel = hours => {
      const [value, unit] = hours < 1 ? [hours * 60, 'minute']
        : hours < 48 ? [hours, 'hour'] : [hours / 24, 'day'];
      const count = Math.max(1, Math.round(value));
      return `${count} ${unit}${count === 1 ? '' : 's'}`;
    };

    // Held well past the trader's own norm: for a day trader anything carried
    // overnight, otherwise three times the median hold.
    if (medianHoldHours && medianHoldHours > 0) {
      const thresholdHours = medianHoldHours < 24 ? 24 : medianHoldHours * 3;
      const aged = positions
        .map(pos => ({ pos, ageHours: pos.opened_at ? (now - new Date(pos.opened_at).getTime()) / HOUR_MS : 0 }))
        .filter(({ pos, ageHours }) => !pos.planned_multi_day && ageHours >= thresholdHours)
        .sort((a, b) => b.ageHours - a.ageHours)
        .slice(0, 2);
      for (const { pos, ageHours } of aged) {
        const sym = String(pos.symbol).toUpperCase();
        const history = historyBySymbol.get(sym);
        const dayTrader = medianHoldHours < 24;
        insights.push({
          type: 'position',
          key: `position:aging:${sym.toLowerCase()}`,
          priority: dayTrader ? 58 : 48,
          headline: `${sym} has been open ${durationLabel(ageHours)}`,
          body: `Your median hold over the last 90 days is ${durationLabel(medianHoldHours)}${history && history.tradeCount >= 3 ? `, and you are ${history.wins} for ${history.tradeCount} on ${sym}` : ''}. ${dayTrader ? 'A day trade carried overnight is a different trade: write down the thesis for holding or close it.' : 'Decide whether the original thesis still holds; if it does not, exit instead of waiting.'}`,
          source: 'context',
          action_label: `View ${sym} trades`,
          action_url: `/trades?symbol=${encodeURIComponent(sym)}`
        });
      }
    }

    // Open positions where no leg has a stop recorded.
    const unprotected = positions
      .filter(pos => (parseInt(pos.legs) || 0) > 0 && parseInt(pos.legs_without_stop) === parseInt(pos.legs))
      .map(pos => String(pos.symbol).toUpperCase())
      .sort();
    if (unprotected.length) {
      const shown = unprotected.slice(0, 3).join(', ');
      const more = unprotected.length > 3 ? ` and ${unprotected.length - 3} more` : '';
      insights.push({
        type: 'position',
        key: 'position:nostop',
        priority: 44,
        headline: unprotected.length === 1
          ? `${unprotected[0]} is open with no stop recorded`
          : `${unprotected.length} open positions have no stop recorded`,
        body: `${shown}${more} ${unprotected.length === 1 ? 'has' : 'have'} no stop on record. Set the level where the trade is wrong and log it, so the exit is decided before the market decides it for you.`,
        source: 'context',
        action_label: unprotected.length === 1 ? `View ${unprotected[0]} trades` : 'View open trades',
        action_url: unprotected.length === 1 ? `/trades?symbol=${encodeURIComponent(unprotected[0])}` : '/trades?status=open'
      });
    }

    // One symbol dominating open exposure.
    const exposures = positions
      .map(pos => ({ sym: String(pos.symbol).toUpperCase(), exposure: Math.abs(parseFloat(pos.exposure) || 0) }))
      .filter(entry => entry.exposure > 0);
    const totalExposure = exposures.reduce((sum, entry) => sum + entry.exposure, 0);
    if (exposures.length >= 3 && totalExposure > 0) {
      const largest = exposures.reduce((a, b) => (b.exposure > a.exposure ? b : a));
      const share = (largest.exposure / totalExposure) * 100;
      if (share >= 50) {
        insights.push({
          type: 'position',
          key: `position:concentration:${largest.sym.toLowerCase()}`,
          priority: 46,
          headline: `${largest.sym} is ${share.toFixed(0)}% of your open exposure`,
          body: `$${largest.exposure.toFixed(0)} of $${totalExposure.toFixed(0)} at cost across ${exposures.length} open positions sits in one symbol. One bad print there moves the whole book; trim it toward your normal position size.`,
          source: 'context',
          action_label: `View ${largest.sym} trades`,
          action_url: `/trades?symbol=${encodeURIComponent(largest.sym)}`
        });
      }
    }

    return insights;
  },

  // Decide whether AI enrichment should run for this user. Two gates:
  //   1) An AI provider must be configured with whatever credential it needs.
  //   2) If billing is enabled on the instance, the user must be on Pro tier.
  //      If billing is disabled (self-hosted), AI runs for everyone.
  async shouldUseAIEnrichment(userId) {
    try {
      const aiSettings = await aiService.getUserSettings(userId);
      if (!aiSettings || !aiSettings.provider) return false;

      if (!aiService.isProviderConfigured(aiSettings)) return false;

      const TierService = require('../services/tierService');
      const billingEnabled = await TierService.isBillingEnabled();
      if (!billingEnabled) return true;

      const tier = await TierService.getUserTier(userId);
      return tier === 'pro';
    } catch (err) {
      console.warn('[AI] shouldUseAIEnrichment check failed:', err.message);
      return false;
    }
  },

  // Rewrite each insight body via the user's configured AI provider. Sends a
  // single batched prompt to keep cost/latency bounded regardless of how many
  // insights are in the list. Falls back to the original deterministic
  // body on any parsing/AI failure so the dashboard never goes blank.
  /**
   * Deterministic dashboard insights derived from the trader dossier:
   * behavioral tendencies (revenge trading, size after wins, drift), the
   * active streak, and discipline gaps (missing stops, weak setup grades,
   * low playbook adherence). Pure given a dossier, so it is unit-testable
   * via buildDossierInsights().
   */
  async computeDossierInsights(userId) {
    const dossier = await AITraderContext.build(userId, {
      sections: ['observed', 'behavior', 'personality', 'playbooks']
    });
    return analyticsController.buildDossierInsights(dossier);
  },

  buildDossierInsights(dossier) {
    if (!dossier) return [];
    const insights = [];
    const money = value => `$${Math.abs(Number(value) || 0).toFixed(0)}`;
    const behavior = dossier.behavior;
    const observed = dossier.observed;
    const playbooks = dossier.playbooks;
    const personality = dossier.personality;
    const afterWins = behavior?.after_wins?.direction === 'higher' ? behavior.after_wins : null;
    const afterWinsFacts = afterWins && `trades you opened right after ${afterWins.streak_length} or more wins in a row were about ${afterWins.size_ratio.toFixed(1)} times your usual size, compared with ${afterWins.other_size_ratio.toFixed(1)} times for your other trades${afterWins.result.direction === 'lower' ? ', and they did worse on average' : ''}.${afterWins.strength === 'weak' ? ' This is an early sign, not a proven habit.' : ''}`;

    // Active losing streak: the most time-sensitive thing to say.
    const streak = behavior?.active_streak;
    if (streak && streak.type === 'loss' && streak.length >= 3) {
      insights.push({
        type: 'streak',
        key: `streak:loss:${streak.length}`,
        priority: 50,
        headline: `${streak.length} losses in a row`,
        body: `Your last ${streak.length} trades, not counting breakeven trades, lost ${streak.total_pnl_usd !== null ? money(streak.total_pnl_usd) : 'money'} combined${behavior.revenge ? `. TradeTally has flagged ${behavior.revenge.trades ?? behavior.revenge.events} revenge trade${(behavior.revenge.trades ?? behavior.revenge.events) === 1 ? '' : 's'} in the last ${behavior.window_days} days` : ''}. Review these trades against your plan before the next entry.`,
        source: 'computed',
        action_label: 'Review recent trades',
        action_url: '/trades'
      });
    } else if (streak && streak.type === 'win' && afterWins && streak.length >= afterWins.streak_length) {
      insights.push({
        type: 'streak',
        key: `streak:win:${streak.length}`,
        priority: 42,
        headline: `${streak.length} wins in a row, watch your size`,
        body: `Your last ${streak.length} trades, not counting breakeven trades, were wins${streak.total_pnl_usd !== null ? ` (+${money(streak.total_pnl_usd)})` : ''}. In the last ${afterWins.window_days} days, ${afterWinsFacts} Check the next entry against your normal size.`,
        source: 'computed',
        action_label: 'See behavioral analytics',
        action_url: '/metrics/behavioral'
      });
    }

    // Patterns flagged by the behavior detectors. A flag comes from timing and
    // size, not intent, so the card describes what happened and needs enough
    // episodes before it calls anything a pattern.
    if (behavior?.revenge?.events >= FEW_EPISODES) {
      const r = behavior.revenge;
      insights.push({
        type: 'behavior',
        key: 'behavior:revenge',
        priority: 45,
        headline: `${r.trades ?? r.events} revenge trades after ${r.events} losses`,
        body: `TradeTally's revenge-trading detector flagged these in the last ${behavior.window_days} days: you re-entered within about ${Math.round(r.avg_window_minutes || 0)} minutes of losses near ${r.avg_trigger_loss_usd !== null ? money(r.avg_trigger_loss_usd) : 'your pain point'}${r.avg_size_increase_pct !== null ? `, sizing up ${Math.round(r.avg_size_increase_pct)}%` : ''}${r.total_additional_loss_usd !== null && r.total_additional_loss_usd < 0 ? `, costing another ${money(r.total_additional_loss_usd)}` : ''}. Skip Same Ticker After Loss and Daily Loss Lockout in the What-If Simulator show what pausing after a loss would have changed.`,
        source: 'computed',
        action_label: 'See revenge analysis',
        action_url: '/metrics/behavioral'
      });
    } else if (afterWins && !(streak && streak.type === 'win')) {
      insights.push({
        type: 'behavior',
        key: 'behavior:after_wins',
        priority: 40,
        headline: afterWins.strength === 'weak' ? 'Your size may go up after wins' : 'Your size goes up after wins',
        body: `In the last ${afterWins.window_days} days, ${afterWinsFacts} Setting the day's position size before the first trade is one way to test whether it matters.`,
        source: 'computed',
        action_label: 'See behavioral analytics',
        action_url: '/metrics/behavioral'
      });
    }

    // Personality drift with real severity.
    const drift = personality?.drift;
    if (drift && ['high', 'severe'].includes(String(drift.severity).toLowerCase())) {
      const change = drift.from && drift.to && drift.from !== drift.to ? `from ${drift.from} to ${drift.to}` : 'from your usual style';
      insights.push({
        type: 'behavior',
        key: 'behavior:drift',
        priority: 38,
        headline: 'Your trading style has drifted',
        body: `Recent trades moved ${change}${drift.hold_time_pct !== null ? ` (hold time ${drift.hold_time_pct >= 0 ? '+' : ''}${Math.round(drift.hold_time_pct)}%` : ''}${drift.frequency_pct !== null ? `${drift.hold_time_pct !== null ? ', ' : ' ('}frequency ${drift.frequency_pct >= 0 ? '+' : ''}${Math.round(drift.frequency_pct)}%)` : (drift.hold_time_pct !== null ? ')' : '')}. Decide whether this is deliberate; if not, return to the setup you grade best.`,
        source: 'computed',
        action_label: 'See personality analysis',
        action_url: '/metrics/behavioral'
      });
    }

    // Discipline: pick the single strongest gap.
    const discipline = [];
    if (observed && observed.trades >= 10 && observed.stop_usage_pct !== null && observed.stop_usage_pct < 70) {
      discipline.push({
        score: 100 - observed.stop_usage_pct,
        insight: {
          type: 'discipline',
          key: 'discipline:stops',
          priority: 36,
          headline: `Stops recorded on only ${Math.round(observed.stop_usage_pct)}% of trades`,
          body: `${observed.trades} closed trades in ${observed.window_days} days and ${Math.round(100 - observed.stop_usage_pct)}% had no stop on record${observed.avg_r !== null ? `, with an average of ${observed.avg_r.toFixed(2)}R where risk was defined` : ''}. Log a stop on every entry so R and MAE can tell you what is working.`,
          source: 'computed',
          action_label: 'Review trades',
          action_url: '/trades'
        }
      });
    }
    const gradeCounts = observed?.grade_counts || {};
    const graded = Object.values(gradeCounts).reduce((sum, n) => sum + (Number(n) || 0), 0);
    const weak = (Number(gradeCounts.D) || 0) + (Number(gradeCounts.F) || 0);
    if (graded >= 10 && weak / graded >= 0.4) {
      const pct = Math.round((weak / graded) * 100);
      discipline.push({
        score: pct,
        insight: {
          type: 'discipline',
          key: 'discipline:grades',
          priority: 35,
          headline: `${pct}% of your setups graded D or F`,
          body: `${weak} of ${graded} graded trades in the last ${observed.window_days} days scored D or F. Before the next entry, require the setup to meet your A/B criteria or skip it.`,
          source: 'computed',
          action_label: 'Review setup quality',
          action_url: '/trades'
        }
      });
    }
    if (playbooks?.recent && playbooks.recent.reviews >= 5 && playbooks.recent.followed_plan_pct !== null && playbooks.recent.followed_plan_pct < 60) {
      discipline.push({
        score: 100 - playbooks.recent.followed_plan_pct,
        insight: {
          type: 'discipline',
          key: 'discipline:playbook',
          priority: 37,
          headline: `Plan followed on ${Math.round(playbooks.recent.followed_plan_pct)}% of reviewed trades`,
          body: `${playbooks.recent.reviews} playbook reviews in the last ${playbooks.recent.window_days} days, average adherence ${Math.round(playbooks.recent.avg_adherence || 0)}%. Run the checklist before entry, not after, on the next ten trades.`,
          source: 'computed',
          action_label: 'Open playbooks',
          action_url: '/playbooks'
        }
      });
    }
    if (discipline.length) {
      discipline.sort((a, b) => b.score - a.score);
      insights.push(discipline[0].insight);
    }

    // Cap so the carousel stays focused.
    return insights.slice(0, 3);
  },

  async enrichInsightsWithAI(userId, insights, ai_analysis_instructions = '') {
    if (!Array.isArray(insights) || insights.length === 0) return insights;

    // Pre-strip non-enrichable insights (e.g. system/empty-state). We still
    // return them in the output so ordering and priorities stay intact.
    const ENRICHABLE_TYPES = new Set(['earnings', 'news', 'edge', 'behavior', 'discipline', 'streak', 'position']);
    const enrichable = insights
      .map((ins, idx) => ({ ins, idx }))
      .filter(({ ins }) => ENRICHABLE_TYPES.has(ins.type));

    if (enrichable.length === 0) return insights;

    // The dossier lets the rewrite reference the trader's goals, limits and
    // flagged patterns instead of generic coaching.
    const dossierText = await AITraderContext.render(userId, {
      sections: ['profile', 'observed', 'behavior', 'personality', 'edge', 'playbooks', 'risk']
    });

    // The caution on a weakly supported insight is added back by code, so the
    // model never sees it and cannot drop or reword it.
    const withoutCaution = body => String(body || '').replace(CAUTION, '').trim();
    const numbered = enrichable.map(({ ins }, i) => ({
      n: i + 1,
      type: ins.type,
      tone: ins.tone || null,
      headline: ins.headline,
      body: withoutCaution(ins.body)
    }));

    const prompt = `You are a trading coach. The user already has the following insights, computed by TradeTally from their open positions, trades and flagged patterns. Rewrite ONLY the BODY of each insight so it is clearer and more useful to this trader. Keep the same facts; add context from the dossier where it helps.
${dossierText ? `\n${dossierText}\n\nUse the dossier to tailor each body to the trader's goals, risk limits and playbook rules.\n` : ''}
${EVIDENCE_RULES}

Rules for this task:
- Return ONLY a valid JSON array, no commentary, no markdown fences, no preface.
- Each item: {"n": <number>, "body": "<rewritten body>"}.
- Same number of items as input, same "n" values.
- Keep the original facts. Use only numbers that appear in that insight's own headline and body.
- Each body ≤ 320 characters. Single paragraph, no line breaks, no bullet points.
- End each body with one specific thing to check or test, such as a group of trades to review or a rule to try in the What-If Simulator.
- Do not tell the trader to buy, sell, hold, exit, trim or resize a position, and do not set new thresholds or percentages. For earnings and news, say what to review in the trader's own plan for that position.
- Do not predict where a price is heading or describe a stock as high-conviction, and do not call a result strong or weak; the numbers speak for themselves.

Input insights:
${JSON.stringify(numbered, null, 2)}

Respond with the JSON array now.`;

    let raw;
    try {
      raw = await aiService.generateResponse(userId, prompt + instructionsForPrompt(ai_analysis_instructions));
    } catch (err) {
      console.warn('[AI] enrichment call failed:', err.message);
      return insights;
    }
    if (!raw || typeof raw !== 'string') return insights;

    // Parse defensively — the model may wrap JSON in ```json fences or add
    // trailing prose despite instructions. Extract the first JSON array.
    let parsed;
    try {
      const match = raw.match(/\[[\s\S]*\]/);
      if (!match) throw new Error('no JSON array in response');
      parsed = JSON.parse(match[0]);
    } catch (err) {
      console.warn('[AI] enrichment JSON parse failed:', err.message);
      return insights;
    }
    if (!Array.isArray(parsed)) return insights;

    // Build n → body map and apply to the original insights array.
    const enrichedBodyByN = new Map();
    for (const item of parsed) {
      if (item && Number.isFinite(item.n) && typeof item.body === 'string') {
        enrichedBodyByN.set(item.n, item.body.trim());
      }
    }

    // A rewrite that adds a number, guesses a motive, claims certainty or
    // promises a result is dropped, and the computed body stays.
    const out = insights.slice();
    enrichable.forEach(({ idx }, i) => {
      const { headline, body } = numbered[i];
      // grading: a rewrite may not call a result strong or weak; the card's
      // computed grade already decides that.
      const checked = checkedText(enrichedBodyByN.get(i + 1), `${headline} ${body}`, { grading: true });
      if (checked) {
        const caution = out[idx].evidence === 'weak' ? ` ${CAUTION}` : '';
        out[idx] = { ...out[idx], body: checked + caution, ai_enhanced: true };
      }
    });
    return out;
  },

  buildRecommendationPrompt(metrics, trades, tradingProfile, sectorData, dossierText = '') {
    const sectorAnalysis = sectorData && sectorData.length > 0
      ? `\n\nSector Performance Analysis:\n${sectorData.map(s =>
          `- ${s.industry}: ${s.total_trades} trades, ${s.total_pnl > 0 ? '+' : ''}$${s.total_pnl.toFixed(2)} P&L, ${s.win_rate}% win rate`
        ).join('\n')}`
      : '';

    // The shared dossier carries the full profile (declared + observed),
    // flagged patterns, Edge Report, playbooks and risk limits. The short
    // settings-only block is the fallback when no dossier could be built.
    const tradingProfileInfo = dossierText
      ? `\n\n${dossierText}\n\n${AITraderContext.focusGuidelines()}`
      : (tradingProfile
        ? `\n\nTrading Profile:\n- Experience: ${tradingProfile.experienceLevel}\n- Risk Tolerance: ${tradingProfile.riskTolerance}\n- Trading Styles: ${tradingProfile.tradingStyles.join(', ')}\n- Strategies: ${tradingProfile.tradingStrategies.join(', ')}\n- Position Size: ${tradingProfile.averagePositionSize}\n- Markets: ${tradingProfile.primaryMarkets.join(', ') || 'Not specified'}\n- Goals: ${tradingProfile.tradingGoals.join(', ') || 'Not specified'}\n- Preferred Sectors: ${tradingProfile.preferredSectors.join(', ') || 'Not specified'}`
        : '');

    return `As a trading analyst, give personalized recommendations based on this performance data. Say how sure each point is, and say so when the data is too thin to judge.

PERFORMANCE METRICS:
- Total Trades: ${metrics.total_trades}
- Win Rate: ${metrics.win_rate}%
- Total P&L: $${parseFloat(metrics.total_pnl).toFixed(2)}
- Average P&L: $${parseFloat(metrics.avg_pnl).toFixed(2)}
- Average Win: $${parseFloat(metrics.avg_win).toFixed(2)}
- Average Loss: $${parseFloat(metrics.avg_loss).toFixed(2)}
- Best Trade: $${parseFloat(metrics.best_trade).toFixed(2)}
- Worst Trade: $${parseFloat(metrics.worst_trade).toFixed(2)}
- Profit Factor: ${metrics.profit_factor}${tradingProfileInfo}${sectorAnalysis}

RECENT TRADES (examples only; ten trades cannot show a pattern):
${trades.slice(0, 10).map(t =>
  `${t.symbol} - ${t.side} - Entry: $${t.entry_price} - Exit: $${t.exit_price} - P&L: $${t.pnl}`
).join('\n')}

${EVIDENCE_RULES}
${metrics.total_trades < 30 ? `\nThere are only ${metrics.total_trades} trades. Open the assessment by saying the sample is small and that every pattern below is tentative.\n` : ''}
IMPORTANT: Format your response using proper markdown with clear headers and paragraphs. Use this structure, and leave a section to one line when the data supports nothing more:

# Performance Assessment

[What the metrics show, with the counts behind each point]

## What Is Working
- [Up to 3 points the data supports, each with its numbers]

## What To Review
- [Up to 3 points the data supports, each with its numbers]

# Risk Management

## Position Sizing
[What the data shows about size and risk, and what to check]

## Risk Control
[Risk controls to consider, tied to the data]

# Trading Approach

[Observations on methodology and execution that the data supports]

# Sector Insights

[Only if sector data is available and the sectors have enough trades to compare]

# Next Steps

[Up to 5 specific things to check or test, numbered]

Keep recommendations practical and specific. Use proper markdown formatting with clear headers (#, ##) and proper paragraph breaks.`;
  }
};

const { escapeCsv } = require('../utils/csvEscape');

function convertToCSV(data) {
  if (data.length === 0) return '';

  const headers = Object.keys(data[0]);
  const csvHeaders = headers.map(escapeCsv).join(',');

  const csvRows = data.map(row =>
    headers.map(header => escapeCsv(row[header])).join(',')
  );

  return [csvHeaders, ...csvRows].join('\n');
}

module.exports = analyticsController;
