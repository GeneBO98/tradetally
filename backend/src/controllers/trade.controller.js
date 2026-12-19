const { realTradeSql } = require('../utils/sampleDataSql');
const Trade = require('../models/Trade');
const TradeQueries = require('../services/tradeQueries');
const User = require('../models/User');
const { parseCSV, detectBrokerFormat, getCsvHeaderLine, getCsvSampleRows } = require('../utils/csvParser');
const { normalizeImportFile } = require('../utils/csv/fileNormalizer');
const { uuidv4 } = require('../utils/uuid');
const db = require('../config/database');
const logger = require('../utils/logger');
const finnhub = require('../utils/finnhub');
const cache = require('../utils/cache');
const AnalyticsCache = require('../services/analyticsCache');
const { computeTradePnl } = require('../services/pnlEngine');
const { convertForDisplay } = require('../utils/displayCurrency');
const { computePerformanceScore } = require('../utils/performanceScore');

// The score is derived at response time rather than stored with the analytics,
// so payloads cached before it existed still carry it. It is computed from the
// USD figures and attached after currency conversion: every input is a ratio.
async function withPerformanceScore(req, analytics) {
  const performanceScore = computePerformanceScore(analytics);
  const body = await convertForDisplay(req, analytics);
  body.performanceScore = performanceScore;
  return body;
}
const { groupTradesIntoPositions, storedCurrency } = require('../utils/openPositionGrouping');
const yahooFinance = require('../utils/yahooFinance');
const { convertQuoteCurrency } = require('../utils/quoteCurrency');
const symbolCategories = require('../utils/symbolCategories');
const imageProcessor = require('../utils/imageProcessor');
const ensureString = require('../utils/ensureString');
const { parseTradeFilters, tradeFilterProfiles, restrictFiltersToTier } = require('../utils/tradeFilters');
const upload = require('../middleware/upload');
const { normalizeCsvBuffer, stripNullCharacters } = require('../utils/csv/encoding');
const currencyConverter = require('../utils/currencyConverter');
const path = require('path');
const fs = require('fs').promises;
const ChartService = require('../services/chartService');
const axios = require('axios');
const { isV1Request, sendV1Error, sendV1NotImplemented } = require('../utils/apiResponse');
const { getUserTimezone } = require('../utils/timezone');
const Playbook = require('../models/Playbook');
const PlaybookAdherenceService = require('../services/playbookAdherence.service');
const MAEEstimator = require('../utils/maeEstimator');
const TierService = require('../services/tierService');
const Account = require('../models/Account');
const { verifyJwtToken, TOKEN_PURPOSES, isTokenSessionValid } = require('../middleware/auth');
const { escapeCsv } = require('../utils/csvEscape');

// Excel workbooks, zipped exports and HTML reports are converted to CSV bytes
// once at the upload boundary so detection, parsing and account scanning all
// see the same text. Unsupported files answer 400 with a format-specific hint.
function normalizeUploadedImport(req, res) {
  try {
    return normalizeImportFile(req.file.buffer, req.file.originalname);
  } catch (error) {
    if (error.code === 'UNSUPPORTED_IMPORT_FILE') {
      res.status(400).json({ error: error.message, code: error.code });
      return null;
    }
    throw error;
  }
}
const { buildExistingTradeIndex, classifyImportTrade } = require('../utils/importDuplicateDetection');
const { publishInBackground } = require('../events/domainEvents');
const { publishEnrichmentCompleted } = require('../events/enrichmentEvents');
const {
  detectImportAccounts,
  resolveAccountMode,
  applyAccountModeToTrades,
  buildImportAccountScope
} = require('../utils/importAccountDetection');
const { sanitizePublicTrade } = require('../utils/publicTrade');
const {
  applyBrokerFeeSettingsToTrades,
  getBrokerLookupNames
} = require('../services/brokerFeeApplicationService');
const OptionStrategyGroupingService = require('../services/optionStrategyGroupingService');
const AmbiguousTradeReviewService = require('../services/ambiguousTradeReviewService');
const BulkTradeMetadataService = require('../services/bulkTradeMetadataService');
const FeeProfileService = require('../services/feeProfileService');
const BulkTradeStopsService = require('../services/bulkTradeStopsService');
const BulkTradeChartsService = require('../services/bulkTradeChartsService');
const BrokerTradeExclusions = require('../services/brokerTradeExclusions');

// Analytics requests can arrive in parallel from the dashboard, trade list,
// and mobile clients after a mutation. Share one expensive aggregate query per
// process and clear the latch on success or failure.
const inFlightAnalyticsComputations = new Map();
function coalesceInFlight(key, compute) {
  const existing = inFlightAnalyticsComputations.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(compute)
    .finally(() => inFlightAnalyticsComputations.delete(key));
  inFlightAnalyticsComputations.set(key, promise);
  return promise;
}

function marketDataApiKeyName() {
  return finnhub.providerName === 'fmp' ? 'FMP_API_KEY' : 'FINNHUB_API_KEY';
}

function marketDataConfigDetails(feature) {
  return `${finnhub.displayName || 'Market data'} API key is required for ${feature}. Add ${marketDataApiKeyName()} to your environment variables.`;
}

/**
 * Queue MAE/MFE calculation for a closed trade via the durable mae_recalc
 * job (rate-limited batches, survives restarts) instead of computing inline
 * in the request process. Only Pro users get auto-calculation.
 *
 * The job sweeps every trade of the user with BOTH mae and mfe NULL, so a
 * trade where the user manually supplied one of the two values is left
 * untouched (the old inline path would have overwritten both).
 */
async function autoCalculateMAEMFE(userId, trade) {
  try {
    // Only Pro users get auto-calculation
    const tier = await TierService.getUserTier(userId);
    if (tier !== 'pro') return;

    // Need a closed trade with entry/exit data and no existing MAE/MFE
    const exitTime = trade.exit_time || trade.exitTime;
    const exitPrice = trade.exit_price || trade.exitPrice;
    const entryTime = trade.entry_time || trade.entryTime;
    const entryPrice = trade.entry_price || trade.entryPrice;

    if (!exitTime || !exitPrice || !entryTime || !entryPrice) return;
    if (trade.mae && trade.mfe) return;

    const jobQueue = require('../utils/jobQueue');
    const jobId = await jobQueue.enqueueMAERecalc(userId);
    if (jobId) {
      console.log(`[MAE/MFE] Queued mae_recalc job ${jobId} for trade ${trade.id} (${trade.symbol})`);
    }
  } catch (error) {
    console.warn(`[MAE/MFE] Failed to queue recalculation for trade ${trade.id}: ${error.message}`);
  }
}

async function ensureSymbolMetadata(symbol) {
  const normalizedSymbol = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (!normalizedSymbol) return;

  try {
    const category = await symbolCategories.getSymbolCategory(normalizedSymbol);
    if (category) {
      console.log(`[SYMBOLS] Enriched metadata for ${normalizedSymbol}`);
    } else {
      console.log(`[SYMBOLS] No metadata available for ${normalizedSymbol}`);
    }
  } catch (error) {
    console.warn(`[SYMBOLS] Failed to enrich metadata for ${normalizedSymbol}: ${error.message}`);
  }
}

function buildSetupQuality(trade) {
  return {
    grade: trade.quality_grade ?? trade.qualityGrade ?? null,
    score: trade.quality_score ?? trade.qualityScore ?? null,
    metrics: trade.quality_metrics ?? trade.qualityMetrics ?? null
  };
}

function mapTradeReviewSummary(review) {
  if (!review) return null;

  return {
    playbookId: review.playbook_id,
    playbookName: review.playbook_name,
    adherenceScore: review.adherence_score !== null && review.adherence_score !== undefined
      ? Number(review.adherence_score)
      : null,
    grade: review.playbook_review_mode === 'score'
      ? PlaybookAdherenceService.scoreToGrade(review.adherence_score)
      : null,
    reviewMode: review.playbook_review_mode === 'score' ? 'score' : 'checklist',
    followedPlan: review.followed_plan,
    reviewedAt: review.reviewed_at
  };
}

function mapSuggestedPlaybook(playbook) {
  if (!playbook) return null;

  return {
    id: playbook.id,
    name: playbook.name,
    reviewMode: playbook.review_mode === 'score' ? 'score' : 'checklist'
  };
}

function mapTradeReview(review) {
  if (!review) return null;

  return {
    id: review.id,
    tradeId: review.trade_id,
    playbookId: review.playbook_id,
    playbookName: review.playbook_name,
    adherenceScore: review.adherence_score !== null && review.adherence_score !== undefined
      ? Number(review.adherence_score)
      : null,
    checklistScore: review.checklist_score !== null && review.checklist_score !== undefined
      ? Number(review.checklist_score)
      : null,
    grade: review.playbook_review_mode === 'score'
      ? PlaybookAdherenceService.scoreToGrade(review.adherence_score)
      : null,
    reviewMode: review.playbook_review_mode === 'score' ? 'score' : 'checklist',
    reviewType: review.review_type || 'adherence',
    followedPlan: review.followed_plan,
    reviewNotes: review.review_notes,
    checklistResponses: review.checklist_responses || [],
    ruleResults: review.rule_results || [],
    violationSummary: review.violation_summary || [],
    reviewedAt: review.reviewed_at,
    updatedAt: review.updated_at
  };
}

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function getTradeMultiplier(trade) {
  if ((trade.instrument_type || trade.instrumentType) === 'future') {
    return Number(trade.point_value || trade.pointValue || 1);
  }

  if ((trade.instrument_type || trade.instrumentType) === 'option') {
    return Number(trade.contract_size || trade.contractSize || 100);
  }

  return 1;
}

function getPositiveIntEnv(name, fallback) {
  const parsed = parseInt(process.env[name] || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const OPEN_POSITIONS_ALPACA_TIMEOUT_MS = getPositiveIntEnv('OPEN_POSITIONS_ALPACA_TIMEOUT_MS', 3000);
const OPEN_POSITIONS_FINNHUB_TIMEOUT_MS = getPositiveIntEnv('OPEN_POSITIONS_FINNHUB_TIMEOUT_MS', 3000);
const OPEN_POSITIONS_RANGE_TIMEOUT_MS = getPositiveIntEnv('OPEN_POSITIONS_RANGE_TIMEOUT_MS', 5000);
const TRADE_LIST_PRICE_FRESH_MS = getPositiveIntEnv('TRADE_LIST_PRICE_FRESH_MS', 2 * 60 * 1000);

const { resolvePostExitWindow } = require('../utils/postExitWindow');

async function autoCalculatePostExitMAEMFE(userId, trade) {
  try {
    const tier = await TierService.getUserTier(userId);
    if (tier !== 'pro') return;

    const tradeData = {
      symbol: trade.symbol,
      entry_time: trade.entry_time || trade.entryTime,
      exit_time: trade.exit_time || trade.exitTime,
      entry_price: trade.entry_price || trade.entryPrice,
      exit_price: trade.exit_price || trade.exitPrice,
      side: trade.side,
      pnl: trade.pnl || trade.profit_loss || 0,
      commission: trade.commission || 0,
      fees: trade.fees || 0,
      quantity: trade.quantity,
      instrument_type: trade.instrument_type || trade.instrumentType,
      point_value: trade.point_value ?? trade.pointValue,
      underlying_asset: trade.underlying_asset || trade.underlyingAsset,
      contract_size: trade.contract_size ?? trade.contractSize,
      post_exit_window_override_minutes: trade.post_exit_window_override_minutes || trade.postExitWindowOverrideMinutes
    };

    if (!MAEEstimator.isValidTradeForEstimation(tradeData)) return;

    const window = await resolvePostExitWindow(userId, tradeData);
    if (!window) return;

    console.log(`[MAE/MFE] Auto-calculating post-exit window for trade ${trade.id} (${trade.symbol})`);
    const { post_exit_mae, post_exit_mfe } = await MAEEstimator.calculatePostExitFromCandleData(tradeData, window.end);

    await Trade.update(trade.id, userId, {
      postExitMae: post_exit_mae,
      postExitMfe: post_exit_mfe,
      postExitWindowMinutes: window.minutes,
      postExitWindowSource: window.source,
      postExitWindowEnd: window.end,
      postExitCalculatedAt: new Date().toISOString()
    });
    await AnalyticsCache.invalidate(userId);
    console.log(`[MAE/MFE] Updated post-exit trade ${trade.id}: MAE=$${post_exit_mae.toFixed(2)}, MFE=$${post_exit_mfe.toFixed(2)}, window=${window.minutes}m`);
  } catch (error) {
    console.warn(`[MAE/MFE] Post-exit auto-calculation failed for trade ${trade.id}: ${error.message}`);
  }
}

async function timeAsyncOperation(label, operation) {
  const startedAt = Date.now();

  try {
    const result = await operation();
    console.log(`[PERF] ${label} took ${Date.now() - startedAt}ms`);
    return result;
  } catch (error) {
    console.warn(`[PERF] ${label} failed after ${Date.now() - startedAt}ms: ${error.message}`);
    throw error;
  }
}

async function withTimeout(promise, timeoutMs, label) {
  if (!timeoutMs || timeoutMs <= 0) {
    return promise;
  }

  let timeoutId;

  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const error = new Error(`${label} timed out after ${timeoutMs}ms`);
          error.code = 'ETIMEOUT';
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

function calculateRemainingOpenQuantity(trade) {
  const executions = Array.isArray(trade.executions) ? trade.executions : [];
  const side = String(trade.side || '').toLowerCase();

  if (executions.length === 0) {
    return trade.exit_price ? 0 : Number(trade.quantity || 0);
  }

  const { entryQty, exitQty } = executions.reduce((totals, execution) => {
    const action = String(execution.action || execution.side || '').toLowerCase();
    const quantity = Number(execution.quantity || 0);

    if (!quantity) return totals;

    if (side === 'long') {
      if (action === 'buy') totals.entryQty += quantity;
      if (action === 'sell') totals.exitQty += quantity;
    } else if (side === 'short') {
      if (action === 'sell' || action === 'short') totals.entryQty += quantity;
      if (action === 'buy' || action === 'cover') totals.exitQty += quantity;
    }

    return totals;
  }, { entryQty: 0, exitQty: 0 });

  return Math.max(0, entryQty - exitQty);
}

function enrichOpenTradePnL(trade) {
  const isOpen = !trade.exit_price && !trade.exit_time;
  trade.currentPrice = trade.current_price != null ? Number(trade.current_price) : null;
  // Prefer the net open quantity derived from executions; fall back to the
  // trade's quantity when executions aren't present (e.g. some broker syncs).
  const remainingFromExecutions = isOpen ? calculateRemainingOpenQuantity(trade) : 0;
  trade.remainingQuantity = isOpen
    ? (remainingFromExecutions > 0 ? remainingFromExecutions : (Number(trade.quantity) || 0))
    : 0;
  trade.unrealizedPnl = null;
  trade.unrealizedPnlPercent = null;

  if (!isOpen || trade.currentPrice == null || !Number.isFinite(trade.currentPrice) || !trade.remainingQuantity) {
    return;
  }

  const entryPrice = Number(trade.entry_price || 0);
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return;
  }

  const multiplier = getTradeMultiplier(trade);
  const side = String(trade.side || '').toLowerCase();
  const direction = side === 'short' ? -1 : 1;
  const unrealizedPnl = (trade.currentPrice - entryPrice) * trade.remainingQuantity * multiplier * direction;
  const costBasis = entryPrice * trade.remainingQuantity * multiplier;

  trade.unrealizedPnl = unrealizedPnl;
  trade.unrealizedPnlPercent = costBasis > 0
    ? (unrealizedPnl / costBasis) * 100
    : null;
}

const TRADE_DETAIL_QUOTE_TIMEOUT_MS = OPEN_POSITIONS_FINNHUB_TIMEOUT_MS;
// Keep the trade table responsive when the market-data queue is cooling down.
// The provider promise continues in the background and warms price_monitoring;
// a later refresh will pick up the quote without holding the initial response.
const TRADE_LIST_QUOTE_BUDGET_MS = 500;

function isOpenTradeForQuoteHydration(trade) {
  const isOpen = !trade.exit_price && !trade.exit_time;
  const instrumentType = trade.instrument_type || trade.instrumentType || 'stock';
  return isOpen && instrumentType !== 'option';
}

function isFreshPositivePrice(trade) {
  const price = Number(trade.current_price);
  if (!Number.isFinite(price) || price <= 0) return false;

  const updatedAt = trade.current_price_updated_at || trade.currentPriceUpdatedAt;
  if (!updatedAt) return false;

  const updatedTime = new Date(updatedAt).getTime();
  return Number.isFinite(updatedTime) && Date.now() - updatedTime <= TRADE_LIST_PRICE_FRESH_MS;
}

async function persistTradeListQuote(symbol, quote) {
  const currentPrice = Number(quote?.c);
  if (!symbol || !Number.isFinite(currentPrice) || currentPrice <= 0) return;

  const previousClose = Number(quote?.pc) || 0;
  const priceChange = Number.isFinite(Number(quote?.d))
    ? Number(quote.d)
    : (previousClose > 0 ? currentPrice - previousClose : 0);
  const percentChange = Number.isFinite(Number(quote?.dp))
    ? Number(quote.dp)
    : (previousClose > 0 ? (priceChange / previousClose) * 100 : 0);

  try {
    await db.query(`
      INSERT INTO price_monitoring (symbol, current_price, previous_price, price_change, percent_change, high_of_day, low_of_day, open_price, data_source)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (symbol) DO UPDATE SET
        previous_price = $3,
        current_price = $2,
        price_change = $4,
        percent_change = $5,
        high_of_day = COALESCE($6, price_monitoring.high_of_day),
        low_of_day = COALESCE($7, price_monitoring.low_of_day),
        open_price = COALESCE($8, price_monitoring.open_price),
        last_updated = CURRENT_TIMESTAMP,
        data_source = $9
    `, [
      symbol,
      currentPrice,
      previousClose,
      priceChange,
      percentChange,
      Number.isFinite(Number(quote?.h)) ? Number(quote.h) : null,
      Number.isFinite(Number(quote?.l)) ? Number(quote.l) : null,
      Number.isFinite(Number(quote?.o)) ? Number(quote.o) : null,
      finnhub.providerName || 'market_data'
    ]);
  } catch (error) {
    console.warn('[TRADE-LIST] Failed to persist quote for', symbol, '-', error.message);
  }
}

async function hydrateOpenTradePrices(trades, userId) {
  const openTrades = trades.filter(isOpenTradeForQuoteHydration);
  if (openTrades.length === 0) return;

  const symbolsToFetch = new Set();
  for (const trade of openTrades) {
    if (isFreshPositivePrice(trade)) continue;

    // Do not let stale price_monitoring rows drive current unrealized P&L.
    trade.current_price = null;
    const symbol = trade.underlying_symbol || trade.symbol;
    if (symbol) symbolsToFetch.add(String(symbol).toUpperCase());
  }

  if (symbolsToFetch.size === 0 || !finnhub.isConfigured()) return;

  try {
    const symbols = [...symbolsToFetch];
    const quotes = await timeAsyncOperation('tradeList.finnhubQuoteFetch', () => withTimeout(
      finnhub.getBatchQuotes(symbols, {
        source: 'trade_list',
        priority: 0,
        userId,
        maxQueueWaitMs: OPEN_POSITIONS_FINNHUB_TIMEOUT_MS
      }),
      OPEN_POSITIONS_FINNHUB_TIMEOUT_MS,
      'Trade list quote fetch'
    ));

    const persistJobs = [];
    for (const trade of openTrades) {
      const symbol = String(trade.underlying_symbol || trade.symbol || '').toUpperCase();
      const quote = quotes?.[symbol];
      const price = Number(quote?.c);
      if (!Number.isFinite(price) || price <= 0) continue;

      trade.current_price = price;
      trade.currentPrice = price;
      persistJobs.push(persistTradeListQuote(symbol, quote));
    }

    await Promise.allSettled(persistJobs);
  } catch (error) {
    console.warn('[TRADE-LIST] Quote hydration failed:', error.message);
  }
}

// Best-effort current price for a single open stock/futures position, using the
// same sources as the dashboard Open Positions table: the price_monitoring cache
// (kept warm by the price monitor) first, then a single Finnhub quote. Never
// throws - an open trade just keeps showing "Open" if no price is available.
async function fetchCurrentPriceForSymbol(symbol, userId) {
  if (!symbol) return null;
  try {
    const cached = await db.query(
      `SELECT current_price FROM price_monitoring
       WHERE symbol = $1 AND last_updated > NOW() - INTERVAL '2 minutes'
       LIMIT 1`,
      [symbol]
    );
    const cachedPrice = cached.rows[0] ? parseFloat(cached.rows[0].current_price) : null;
    if (Number.isFinite(cachedPrice) && cachedPrice > 0) return cachedPrice;

    if (!finnhub.isConfigured()) return null;
    const quote = await withTimeout(
      finnhub.getQuote(symbol, { source: 'trade_detail', priority: 0, userId }),
      TRADE_DETAIL_QUOTE_TIMEOUT_MS,
      'Trade detail Finnhub quote'
    );
    const price = quote && Number.isFinite(Number(quote.c)) ? Number(quote.c) : null;
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch (error) {
    console.warn('[TRADE-DETAIL] current price lookup failed for', symbol, '-', error.message);
    return null;
  }
}

// Webhook events for trades changed through these handlers. The v1 API wraps
// some of them and publishes its own events (with bulk/index detail), so it
// sets skipTradeEvents on the requests it delegates to avoid sending twice.
function publishTradeEvent(eventType, req, payload) {
  if (req.skipTradeEvents) return;
  publishInBackground(eventType, payload, {
    source: 'app.trades',
    userId: req.user.id,
    requestId: req.requestId || req.headers?.['x-request-id'] || null
  });
}

// Media handlers are shared by the browser and the public v1 API.
function sendTradeMediaError(req, res, status, message) {
  if (isV1Request(req)) {
    const code = status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST';
    return sendV1Error(res, status, code, message);
  }
  return res.status(status).json({ error: message });
}

const tradeController = {
  async getUserTrades(req, res, next) {
    const requestStartTime = Date.now();
    console.log('[PERF] getUserTrades started');
    try {
      const { limit = 50, offset, page } = req.query;

      const parsedLimit = parseInt(limit);
      const parsedOffset = offset !== undefined && offset !== ''
        ? parseInt(offset)
        : (page !== undefined && page !== '' && parseInt(page) > 0
            ? (parseInt(page) - 1) * parsedLimit
            : 0);

      const filters = {
        ...parseTradeFilters(req.query, tradeFilterProfiles.tradeList),
        // History links from the Accounts page can intentionally show trades
        // belonging to archived/non-reporting accounts. The flag is opt-in so
        // normal list and analytics requests retain the reporting defaults.
        includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1',
        // Pagination
        limit: parsedLimit,
        offset: parsedOffset
      };

      if (filters.tags && filters.tags.length > 0) {
        console.log('[TAGS] Filtering by tags:', filters.tags);
      }

      if (filters.qualityGrades && filters.qualityGrades.length > 0) {
        console.log('[QUALITY] Filtering by quality grades:', filters.qualityGrades);
      }

      // Check if count should be skipped for faster initial load
      const skipCount = req.query.skipCount === 'true' || req.query.skipCount === '1';
      
      // The total count depends only on the filters, not the fetched rows, so
      // run it alongside the row fetch + price hydration instead of serially
      // after them (hydration can block on an external quote call).
      let totalCountPromise = null;
      if (!skipCount) {
        const totalCountFilters = { ...filters };
        delete totalCountFilters.limit;
        delete totalCountFilters.offset;
        totalCountPromise = Trade.getCountWithFilters(req.user.id, totalCountFilters);
        // Surface failures through the same catch as the main pipeline
        totalCountPromise.catch(() => {});
      }

      // Get trades with pagination
      console.log('[PERF] About to call TradeQueries.findByUser, elapsed:', Date.now() - requestStartTime, 'ms');
      const trades = await TradeQueries.findByUser(req.user.id, filters);
      console.log('[PERF] TradeQueries.findByUser completed, elapsed:', Date.now() - requestStartTime, 'ms');

      // Run live quote hydration and playbook review summary lookup in parallel
      const hydrationPromise = hydrateOpenTradePrices(trades, req.user.id);
      const tradeReviewPromise = Playbook.getTradeReviewSummaries(
        req.user.id,
        trades.map(trade => trade.id)
      );

      const [, tradeReviewRows] = await Promise.all([
        withTimeout(
          hydrationPromise,
          TRADE_LIST_QUOTE_BUDGET_MS,
          'Trade list quote hydration'
        ).catch(error => {
          // The provider promise continues warming the shared cache after the
          // response budget expires; only unexpected errors need logging here.
          if (error.code !== 'ETIMEOUT') {
            console.warn('[TRADE-LIST] Quote hydration wait failed:', error.message);
          }
        }),
        tradeReviewPromise
      ]);

      const tradeReviewMap = new Map(tradeReviewRows.map(review => [review.trade_id, review]));

      // Map snake_case database fields to camelCase for API response
      trades.forEach(trade => {
        if (trade.contract_month !== undefined) trade.contractMonth = trade.contract_month;
        if (trade.contract_year !== undefined) trade.contractYear = trade.contract_year;
        if (trade.underlying_asset !== undefined) trade.underlyingAsset = trade.underlying_asset;
        if (trade.instrument_type !== undefined) trade.instrumentType = trade.instrument_type;
        if (trade.strike_price !== undefined) trade.strikePrice = trade.strike_price;
        if (trade.expiration_date !== undefined) trade.expirationDate = trade.expiration_date;
        if (trade.option_type !== undefined) trade.optionType = trade.option_type;
        if (trade.contract_size !== undefined) trade.contractSize = trade.contract_size;
        if (trade.underlying_symbol !== undefined) trade.underlyingSymbol = trade.underlying_symbol;
        if (trade.point_value !== undefined) trade.pointValue = trade.point_value;
        if (trade.tick_size !== undefined) trade.tickSize = trade.tick_size;
        if (trade.stop_loss !== undefined) trade.stopLoss = trade.stop_loss;
        if (trade.take_profit !== undefined) trade.takeProfit = trade.take_profit;
        if (trade.r_value !== undefined) trade.rValue = trade.r_value;
        if (trade.quality_grade !== undefined) trade.qualityGrade = trade.quality_grade;
        if (trade.quality_score !== undefined) trade.qualityScore = trade.quality_score;
        if (trade.quality_metrics !== undefined) trade.qualityMetrics = trade.quality_metrics;
        enrichOpenTradePnL(trade);
        const review = tradeReviewMap.get(trade.id);
        trade.playbookId = review?.playbook_id || null;
        trade.playbookReview = mapTradeReviewSummary(review);
        trade.setupQuality = buildSetupQuality(trade);
      });

      // Prepare response with trades immediately
      const response = {
        trades,
        count: trades.length,
        limit: filters.limit,
        offset: filters.offset
      };

      // Get total count without pagination (can be skipped for faster initial load)
      if (totalCountPromise) {
        const total = await totalCountPromise;
        console.log('[PERF] Trade.getCountWithFilters completed, total:', total, ', elapsed:', Date.now() - requestStartTime, 'ms');

        response.total = total;
        response.totalPages = Math.ceil(total / filters.limit);
      } else {
        // Provide estimated total based on current page (can be updated later)
        response.total = null;
        response.totalPages = null;
        console.log('[PERF] Skipped count query for faster response');
      }

      console.log('[PERF] getUserTrades total time:', Date.now() - requestStartTime, 'ms');
      res.json(await convertForDisplay(req, response, { clone: false, rowCurrency: true }));
    } catch (error) {
      next(error);
    }
  },

  async getTradesCount(req, res, next) {
    try {
      const filters = parseTradeFilters(req.query, tradeFilterProfiles.tradeCount);

      const total = await Trade.getCountWithFilters(req.user.id, filters);
      
      res.json({
        total: total,
        limit: parseInt(req.query.limit || '50', 10),
        totalPages: Math.ceil(total / parseInt(req.query.limit || '50', 10))
      });
    } catch (error) {
      next(error);
    }
  },

  async exportTradesToCSV(req, res, next) {
    try {
      const filters = {
        ...parseTradeFilters(req.query, tradeFilterProfiles.tradeExport),
        // No pagination - export all matching trades
        limit: 999999,
        offset: 0
      };

      const trades = await TradeQueries.findByUser(req.user.id, filters);

      // Convert trades to CSV format with generic headers
      const csvHeaders = [
        'Symbol',
        'Side',
        'Quantity',
        'Entry Price',
        'Exit Price',
        'Entry Date',
        'Exit Date',
        'P&L',
        'Fees',
        'Commission',
        'Notes',
        'Strategy',
        'Setup',
        'Tags',
        'Broker',
        'Status',
        'Instrument Type',
        'Option Type',
        'Strike Price',
        'Expiration Date',
        'Quality Grade'
      ].join(',');

      const csvRows = trades.map(trade => {
        // Format dates
        const formatDate = (date) => {
          if (!date) return '';
          return new Date(date).toISOString().split('T')[0]; // YYYY-MM-DD
        };
        // Full UTC timestamps so a re-import keeps entry/exit times.
        const formatDateTime = (date) => {
          if (!date) return '';
          const parsed = new Date(date);
          return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
        };

        return [
          escapeCsv(trade.symbol),
          escapeCsv(trade.side),
          escapeCsv(trade.quantity),
          escapeCsv(trade.entry_price),
          escapeCsv(trade.exit_price),
          formatDateTime(trade.entry_time) || formatDate(trade.trade_date),
          formatDateTime(trade.exit_time),
          escapeCsv(trade.pnl),
          escapeCsv(trade.fees),
          escapeCsv(trade.commission),
          escapeCsv(trade.notes),
          escapeCsv(trade.strategy),
          escapeCsv(trade.setup),
          escapeCsv(trade.tags ? trade.tags.join('; ') : ''),
          escapeCsv(trade.broker),
          escapeCsv(trade.status || (trade.exit_price ? 'Closed' : 'Open')),
          escapeCsv(trade.instrument_type),
          escapeCsv(trade.option_type),
          escapeCsv(trade.strike_price),
          formatDate(trade.expiration_date),
          escapeCsv(trade.quality_grade)
        ].join(',');
      });

      const csv = [csvHeaders, ...csvRows].join('\n');

      // Generate filename with date
      const timestamp = new Date().toISOString().split('T')[0];
      const filename = `tradetally-export-${timestamp}.csv`;

      // Set headers for CSV download
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csv);

      logger.info(`Exported ${trades.length} trades to CSV for user ${req.user.id}`);
    } catch (error) {
      logger.logError('Error exporting trades to CSV:', error);
      next(error);
    }
  },

  async getRoundTripTrades(req, res, next) {
    try {
      const { limit = 50, offset = 0 } = req.query;

      // Round trips use their own SQL builder (Trade.getRoundTripTrades), so
      // drop Pro-only advanced filters here rather than in TradeQueries.
      const filters = {
        ...(await restrictFiltersToTier(
          req.user.id,
          parseTradeFilters(req.query, tradeFilterProfiles.roundTrip)
        )),
        limit: parseInt(limit),
        offset: parseInt(offset)
      };

      // Get round-trip trades
      const trades = await Trade.getRoundTripTrades(req.user.id, filters);
      
      // Get total count
      const totalCountFilters = { ...filters };
      delete totalCountFilters.limit;
      delete totalCountFilters.offset;
      
      const total = await Trade.getRoundTripTradeCount(req.user.id, totalCountFilters);
      
      res.json(await convertForDisplay(req, {
        trades,
        count: trades.length,
        total: total,
        limit: filters.limit,
        offset: filters.offset,
        totalPages: Math.ceil(total / filters.limit)
      }, { clone: false, rowCurrency: true }));
    } catch (error) {
      next(error);
    }
  },

  async createTrade(req, res, next) {
    try {
      // Normalize snake_case field names to camelCase for compatibility
      const normalizedBody = { ...req.body };
      if (normalizedBody.instrument_type && !normalizedBody.instrumentType) {
        normalizedBody.instrumentType = normalizedBody.instrument_type;
      }
      if (normalizedBody.underlying_symbol && !normalizedBody.underlyingSymbol) {
        normalizedBody.underlyingSymbol = normalizedBody.underlying_symbol;
      }
      if (normalizedBody.option_type && !normalizedBody.optionType) {
        normalizedBody.optionType = normalizedBody.option_type;
      }
      if (normalizedBody.strike_price !== undefined && normalizedBody.strikePrice === undefined) {
        normalizedBody.strikePrice = normalizedBody.strike_price;
      }
      if (normalizedBody.expiration_date && !normalizedBody.expirationDate) {
        normalizedBody.expirationDate = normalizedBody.expiration_date;
      }
      if (normalizedBody.contract_size !== undefined && normalizedBody.contractSize === undefined) {
        normalizedBody.contractSize = normalizedBody.contract_size;
      }
      if (normalizedBody.underlying_asset && !normalizedBody.underlyingAsset) {
        normalizedBody.underlyingAsset = normalizedBody.underlying_asset;
      }
      if (normalizedBody.contract_month && !normalizedBody.contractMonth) {
        normalizedBody.contractMonth = normalizedBody.contract_month;
      }
      if (normalizedBody.contract_year !== undefined && normalizedBody.contractYear === undefined) {
        normalizedBody.contractYear = normalizedBody.contract_year;
      }
      if (normalizedBody.tick_size !== undefined && normalizedBody.tickSize === undefined) {
        normalizedBody.tickSize = normalizedBody.tick_size;
      }
      if (normalizedBody.point_value !== undefined && normalizedBody.pointValue === undefined) {
        normalizedBody.pointValue = normalizedBody.point_value;
      }
      if (normalizedBody.stop_loss !== undefined && normalizedBody.stopLoss === undefined) {
        normalizedBody.stopLoss = normalizedBody.stop_loss;
      }
      if (normalizedBody.take_profit !== undefined && normalizedBody.takeProfit === undefined) {
        normalizedBody.takeProfit = normalizedBody.take_profit;
      }
      if (normalizedBody.post_exit_window_override_minutes !== undefined && normalizedBody.postExitWindowOverrideMinutes === undefined) {
        normalizedBody.postExitWindowOverrideMinutes = normalizedBody.post_exit_window_override_minutes;
      }
      if (normalizedBody.post_exit_mae !== undefined && normalizedBody.postExitMae === undefined) {
        normalizedBody.postExitMae = normalizedBody.post_exit_mae;
      }
      if (normalizedBody.post_exit_mfe !== undefined && normalizedBody.postExitMfe === undefined) {
        normalizedBody.postExitMfe = normalizedBody.post_exit_mfe;
      }

      // Log incoming trade data for debugging
      if (normalizedBody.strategy || normalizedBody.setup) {
        console.log(`[TRADE CONTROLLER] Creating trade with strategy="${normalizedBody.strategy || 'null'}", setup="${normalizedBody.setup || 'null'}"`);
      }
      const { trade, duplicate } = await Trade.create(req.user.id, normalizedBody, { prevent_duplicates: true });
      if (duplicate) {
        return res.status(200).json({ trade, duplicate: true });
      }
      

      // Invalidate analytics cache for this user
      await AnalyticsCache.invalidate(req.user.id);

      res.status(201).json({ trade });
      publishTradeEvent('trade.created', req, { tradeId: trade.id, trade });

      // Fire-and-forget: fetch company metadata for new symbols created outside CSV import.
      ensureSymbolMetadata(trade.symbol).catch(() => {});

      // Fire-and-forget: auto-calculate MAE/MFE for closed trades (Pro only).
      // Skip per-field when the user supplied the value manually (e.g., futures, where free APIs have no candle data).
      const createdManualMAE = normalizedBody.mae !== undefined && normalizedBody.mae !== null && normalizedBody.mae !== '';
      const createdManualMFE = normalizedBody.mfe !== undefined && normalizedBody.mfe !== null && normalizedBody.mfe !== '';
      if (!createdManualMAE || !createdManualMFE) {
        autoCalculateMAEMFE(req.user.id, trade).catch(() => {});
      }
      const createdManualPostExitMAE = normalizedBody.postExitMae !== undefined && normalizedBody.postExitMae !== null && normalizedBody.postExitMae !== '';
      const createdManualPostExitMFE = normalizedBody.postExitMfe !== undefined && normalizedBody.postExitMfe !== null && normalizedBody.postExitMfe !== '';
      if (!createdManualPostExitMAE || !createdManualPostExitMFE) {
        autoCalculatePostExitMAEMFE(req.user.id, trade).catch(() => {});
      }
    } catch (error) {
      next(error);
    }
  },

  async createShellTrade(req, res, next) {
    try {
      // Normalize snake_case field names to camelCase for compatibility
      const normalizedBody = { ...req.body };
      if (normalizedBody.instrument_type && !normalizedBody.instrumentType) {
        normalizedBody.instrumentType = normalizedBody.instrument_type;
      }
      if (normalizedBody.stop_loss !== undefined && normalizedBody.stopLoss === undefined) {
        normalizedBody.stopLoss = normalizedBody.stop_loss;
      }
      if (normalizedBody.take_profit !== undefined && normalizedBody.takeProfit === undefined) {
        normalizedBody.takeProfit = normalizedBody.take_profit;
      }
      if (normalizedBody.post_exit_window_override_minutes !== undefined && normalizedBody.postExitWindowOverrideMinutes === undefined) {
        normalizedBody.postExitWindowOverrideMinutes = normalizedBody.post_exit_window_override_minutes;
      }

      const trade = await Trade.createShell(req.user.id, normalizedBody);

      // Invalidate analytics cache
      await AnalyticsCache.invalidate(req.user.id);

      res.status(201).json({ trade });
      publishTradeEvent('trade.created', req, { tradeId: trade.id, trade });
    } catch (error) {
      next(error);
    }
  },

  async addFill(req, res, next) {
    try {
      const tradeId = req.params.id;

      // Validate UUID format
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(tradeId)) {
        return res.status(400).json({ error: 'Invalid trade ID format' });
      }

      const trade = await Trade.addFill(tradeId, req.user.id, req.body);

      // Invalidate analytics cache
      await AnalyticsCache.invalidate(req.user.id);

      res.status(200).json({ trade });
      publishTradeEvent('trade.updated', req, { tradeId, trade });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ error: error.message });
      }
      next(error);
    }
  },

  async getTrade(req, res, next) {
    try {
      const tradeId = req.params.id;
      
      // Validate UUID format
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      
      if (!uuidRegex.test(tradeId)) {
        return res.status(400).json({ error: 'Invalid trade ID format' });
      }
      
      let trade = await Trade.findById(tradeId, req.user?.id);
      
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      const isOwner = req.user?.id === trade.user_id;
      if (!isOwner) {
        trade = sanitizePublicTrade(trade);
      }

      // Parse executions JSON if it exists
      if (trade.executions && typeof trade.executions === 'string') {
        try {
          trade.executions = JSON.parse(trade.executions);
        } catch (e) {
          console.warn('Failed to parse executions JSON:', e);
          trade.executions = [];
        }
      }

      // Parse quality_metrics JSON if it exists
      if (trade.quality_metrics && typeof trade.quality_metrics === 'string') {
        try {
          trade.quality_metrics = JSON.parse(trade.quality_metrics);
        } catch (e) {
          console.warn('Failed to parse quality_metrics JSON:', e);
          trade.quality_metrics = null;
        }
      }

      // Normalize executions to ensure 'action' field exists
      if (trade.executions && Array.isArray(trade.executions)) {
        trade.executions = trade.executions.map(exec => {
          // If execution has 'side' but not 'action', copy it to 'action'
          if (!exec.action && exec.side) {
            exec.action = exec.side;
          }
          return exec;
        });
      }

      // Map snake_case database fields to camelCase for API response
      // This ensures frontend compatibility
      if (trade.contract_month !== undefined) trade.contractMonth = trade.contract_month;
      if (trade.contract_year !== undefined) trade.contractYear = trade.contract_year;
      if (trade.underlying_asset !== undefined) trade.underlyingAsset = trade.underlying_asset;
      if (trade.instrument_type !== undefined) trade.instrumentType = trade.instrument_type;
      if (trade.strike_price !== undefined) trade.strikePrice = trade.strike_price;
      if (trade.expiration_date !== undefined) trade.expirationDate = trade.expiration_date;
      if (trade.option_type !== undefined) trade.optionType = trade.option_type;
      if (trade.contract_size !== undefined) trade.contractSize = trade.contract_size;
      if (trade.underlying_symbol !== undefined) trade.underlyingSymbol = trade.underlying_symbol;
      if (trade.point_value !== undefined) trade.pointValue = trade.point_value;
      if (trade.tick_size !== undefined) trade.tickSize = trade.tick_size;
      if (trade.stop_loss !== undefined) trade.stopLoss = trade.stop_loss;
      if (trade.take_profit !== undefined) trade.takeProfit = trade.take_profit;
      if (trade.r_value !== undefined) trade.rValue = trade.r_value;

      // Map quality grading fields
      if (trade.quality_grade !== undefined) trade.qualityGrade = trade.quality_grade;
      if (trade.quality_score !== undefined) trade.qualityScore = trade.quality_score;
      if (trade.quality_metrics !== undefined) trade.qualityMetrics = trade.quality_metrics;

      if (isOwner) {
        const [reviews, suggestionCandidates] = await Promise.all([
          Playbook.getTradeReviewsByTradeId(tradeId, req.user.id),
          Playbook.listAutoAssignableByUser(req.user.id)
        ]);
        const adherenceReview = reviews.find(review => review.review_type === 'adherence') || null;
        const manualGradingReview = reviews.find(review => review.review_type === 'manual_grading') || null;

        trade.playbookId = adherenceReview?.playbook_id || null;
        trade.playbookReview = mapTradeReview(adherenceReview);
        trade.playbookAdherenceReview = mapTradeReview(adherenceReview);
        trade.manualGradingReview = mapTradeReview(manualGradingReview);
        trade.manualGradingProfileId = manualGradingReview?.playbook_id || null;

        const suggestedAdherencePlaybook = PlaybookAdherenceService.selectSuggestedPlaybook(
          suggestionCandidates.filter(candidate => Playbook.getReviewTypeForPlaybook(candidate) === 'adherence'),
          trade
        );
        const suggestedManualGradingProfile = PlaybookAdherenceService.selectSuggestedPlaybook(
          suggestionCandidates.filter(candidate => Playbook.getReviewTypeForPlaybook(candidate) === 'manual_grading'),
          trade
        );

        trade.suggestedPlaybook = adherenceReview ? null : mapSuggestedPlaybook(suggestedAdherencePlaybook);
        trade.suggestedPlaybookId = adherenceReview ? null : (suggestedAdherencePlaybook?.id || null);
        trade.suggestedManualGradingProfile = manualGradingReview ? null : mapSuggestedPlaybook(suggestedManualGradingProfile);
        trade.suggestedManualGradingProfileId = manualGradingReview ? null : (suggestedManualGradingProfile?.id || null);
      } else {
        trade.playbookId = null;
        trade.playbookReview = null;
        trade.playbookAdherenceReview = null;
        trade.manualGradingReview = null;
        trade.manualGradingProfileId = null;
        trade.suggestedPlaybook = null;
        trade.suggestedPlaybookId = null;
        trade.suggestedManualGradingProfile = null;
        trade.suggestedManualGradingProfileId = null;
      }

      trade.setupQuality = buildSetupQuality(trade);

      // Surface live unrealized P&L for open positions the same way the dashboard's
      // Open Positions table does. Non-options only (open option premiums are entered
      // manually); best-effort, so any quote failure just leaves the trade as "Open".
      const isOpenPosition = !trade.exit_price && !trade.exit_time;
      if (isOpenPosition && trade.instrument_type !== 'option') {
        const price = await fetchCurrentPriceForSymbol(trade.underlying_symbol || trade.symbol, req.user?.id);
        if (price != null) trade.current_price = price;
      }
      enrichOpenTradePnL(trade);

      // raw_currency=1 keeps USD values for the edit-form prefill so a
      // display-converted number can never be saved back as USD.
      res.json(await convertForDisplay(req, { trade }, {
        clone: false,
        raw: req.query.raw_currency === '1',
        rowCurrency: true
      }));
    } catch (error) {
      next(error);
    }
  },

  async updateTrade(req, res, next) {
    try {
      // Normalize snake_case field names to camelCase for compatibility
      const normalizedBody = { ...req.body };
      if (normalizedBody.instrument_type && !normalizedBody.instrumentType) {
        normalizedBody.instrumentType = normalizedBody.instrument_type;
      }
      if (normalizedBody.underlying_symbol && !normalizedBody.underlyingSymbol) {
        normalizedBody.underlyingSymbol = normalizedBody.underlying_symbol;
      }
      if (normalizedBody.option_type && !normalizedBody.optionType) {
        normalizedBody.optionType = normalizedBody.option_type;
      }
      if (normalizedBody.strike_price !== undefined && normalizedBody.strikePrice === undefined) {
        normalizedBody.strikePrice = normalizedBody.strike_price;
      }
      if (normalizedBody.expiration_date && !normalizedBody.expirationDate) {
        normalizedBody.expirationDate = normalizedBody.expiration_date;
      }
      if (normalizedBody.contract_size !== undefined && normalizedBody.contractSize === undefined) {
        normalizedBody.contractSize = normalizedBody.contract_size;
      }
      if (normalizedBody.underlying_asset && !normalizedBody.underlyingAsset) {
        normalizedBody.underlyingAsset = normalizedBody.underlying_asset;
      }
      if (normalizedBody.contract_month && !normalizedBody.contractMonth) {
        normalizedBody.contractMonth = normalizedBody.contract_month;
      }
      if (normalizedBody.contract_year !== undefined && normalizedBody.contractYear === undefined) {
        normalizedBody.contractYear = normalizedBody.contract_year;
      }
      if (normalizedBody.tick_size !== undefined && normalizedBody.tickSize === undefined) {
        normalizedBody.tickSize = normalizedBody.tick_size;
      }
      if (normalizedBody.point_value !== undefined && normalizedBody.pointValue === undefined) {
        normalizedBody.pointValue = normalizedBody.point_value;
      }
      if (normalizedBody.stop_loss !== undefined && normalizedBody.stopLoss === undefined) {
        normalizedBody.stopLoss = normalizedBody.stop_loss;
      }
      if (normalizedBody.take_profit !== undefined && normalizedBody.takeProfit === undefined) {
        normalizedBody.takeProfit = normalizedBody.take_profit;
      }
      if (normalizedBody.post_exit_mae !== undefined && normalizedBody.postExitMae === undefined) {
        normalizedBody.postExitMae = normalizedBody.post_exit_mae;
      }
      if (normalizedBody.post_exit_mfe !== undefined && normalizedBody.postExitMfe === undefined) {
        normalizedBody.postExitMfe = normalizedBody.post_exit_mfe;
      }
      // Log incoming update data for debugging
      if (normalizedBody.strategy !== undefined || normalizedBody.setup !== undefined) {
        console.log(`[TRADE CONTROLLER] Updating trade ${req.params.id} with strategy="${normalizedBody.strategy || 'null'}", setup="${normalizedBody.setup || 'null'}"`);
      }
      const trade = await Trade.update(req.params.id, req.user.id, normalizedBody);
      
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }


      // Invalidate analytics cache for this user
      await AnalyticsCache.invalidate(req.user.id);

      res.json({ trade });
      publishTradeEvent('trade.updated', req, { tradeId: trade.id, trade });

      // Fire-and-forget: auto-calculate MAE/MFE if not manually provided (Pro only).
      // Skip per-field when the user supplied the value manually (e.g., futures, where free APIs have no candle data).
      const manualMAE = normalizedBody.mae !== undefined && normalizedBody.mae !== null && normalizedBody.mae !== '';
      const manualMFE = normalizedBody.mfe !== undefined && normalizedBody.mfe !== null && normalizedBody.mfe !== '';
      if (!manualMAE || !manualMFE) {
        autoCalculateMAEMFE(req.user.id, trade).catch(() => {});
      }
      const manualPostExitMAE = normalizedBody.postExitMae !== undefined && normalizedBody.postExitMae !== null && normalizedBody.postExitMae !== '';
      const manualPostExitMFE = normalizedBody.postExitMfe !== undefined && normalizedBody.postExitMfe !== null && normalizedBody.postExitMfe !== '';
      if (!manualPostExitMAE || !manualPostExitMFE) {
        autoCalculatePostExitMAEMFE(req.user.id, trade).catch(() => {});
      }
    } catch (error) {
      next(error);
    }
  },

  async deleteTrade(req, res, next) {
    try {
      // Get the trade and ensure it belongs to the current user
      const trade = await Trade.findById(req.params.id, req.user.id);
      
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found or access denied' });
      }

      // Trade.findById also permits authenticated users to view public trades.
      // Destructive mutations must require direct ownership.
      if (String(trade.user_id) !== String(req.user.id)) {
        return res.status(404).json({ error: 'Trade not found or access denied' });
      }

      // Delete the trade
      const result = await Trade.delete(req.params.id, req.user.id);
      
      if (!result) {
        return res.status(404).json({ error: 'Trade not found' });
      }


      // Invalidate analytics cache for this user
      await AnalyticsCache.invalidate(req.user.id);

      res.json({ message: 'Trade deleted successfully' });
      publishTradeEvent('trade.deleted', req, { tradeId: req.params.id });
    } catch (error) {
      next(error);
    }
  },

  async splitTrade(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user.id);

      if (!trade) {
        return res.status(404).json({ error: 'Trade not found or access denied' });
      }

      // Public visibility grants read access only; splitting requires ownership.
      if (String(trade.user_id) !== String(req.user.id)) {
        return res.status(404).json({ error: 'Trade not found or access denied' });
      }

      // Parse executions if stored as string
      let executions = trade.executions;
      if (typeof executions === 'string') {
        executions = JSON.parse(executions);
      }

      if (!Array.isArray(executions) || executions.length < 2) {
        return res.status(400).json({ error: 'Trade must have 2 or more executions to split' });
      }

      // Only allow splitting closed trades
      if (!trade.exit_price || !trade.exit_time) {
        return res.status(400).json({ error: 'Only closed trades with an exit price and time can be split' });
      }

      // Determine which action is entry vs exit based on trade side
      const side = trade.side;
      const entryAction = side === 'long' ? 'buy' : 'sell';
      const exitAction = side === 'long' ? 'sell' : 'buy';

      // Separate executions into entry and exit fills
      const entryFills = executions.filter(e => e.action === entryAction);
      const exitFills = executions.filter(e => e.action === exitAction);

      if (entryFills.length === 0 || exitFills.length === 0) {
        return res.status(400).json({ error: 'Trade must have both entry and exit executions to split' });
      }

      // Compute a single weighted-average exit price/time from exit fills
      const totalExitQty = exitFills.reduce((s, e) => s + e.quantity, 0);
      const avgExitPrice = exitFills.reduce((s, e) => s + e.price * e.quantity, 0) / totalExitQty;
      const totalExitFees = exitFills.reduce((s, e) => s + (e.fees || 0), 0);
      // Use the latest exit fill datetime
      const exitTime = exitFills.reduce((latest, e) => {
        const dt = e.datetime || '';
        return dt > latest ? dt : latest;
      }, '');

      // Determine which entry fills to split out
      const { execution_indices } = req.body || {};
      let fillsToSplit;
      let fillsToKeep;
      let isPartialSplit = false;

      if (Array.isArray(execution_indices) && execution_indices.length > 0) {
        // Validate indices
        for (const idx of execution_indices) {
          if (typeof idx !== 'number' || idx < 0 || idx >= executions.length) {
            return res.status(400).json({ error: `Invalid execution index: ${idx}` });
          }
          if (executions[idx].action !== entryAction) {
            return res.status(400).json({ error: `Execution at index ${idx} is not an entry fill` });
          }
        }

        const selectedSet = new Set(execution_indices);
        fillsToSplit = entryFills.filter((_, i) => {
          const originalIdx = executions.indexOf(entryFills[i]);
          return selectedSet.has(originalIdx);
        });
        fillsToKeep = entryFills.filter((_, i) => {
          const originalIdx = executions.indexOf(entryFills[i]);
          return !selectedSet.has(originalIdx);
        });

        if (fillsToSplit.length === 0) {
          return res.status(400).json({ error: 'No valid entry fills selected' });
        }
        if (fillsToKeep.length > 0) {
          isPartialSplit = true;
        }
      } else {
        // Default: split all entry fills
        fillsToSplit = entryFills;
        fillsToKeep = [];
      }

      const newTradeIds = [];
      const totalSplitQty = fillsToSplit.reduce((s, e) => s + e.quantity, 0);

      // Create one trade per split-out entry fill, each using the shared exit data
      for (let i = 0; i < fillsToSplit.length; i++) {
        const exec = fillsToSplit[i];
        // Distribute exit fees proportionally across split fills
        const feeShare = fillsToSplit.length > 1
          ? totalExitFees * (exec.quantity / totalSplitQty)
          : totalExitFees;

        // Build executions array for the new trade: entry fill + proportional exit fill
        const splitExecutions = [
          { ...exec },
          {
            action: exitAction,
            price: avgExitPrice,
            quantity: exec.quantity,
            datetime: exitTime || trade.exit_time,
            fees: feeShare,
          }
        ];

        const tradeData = {
          symbol: trade.symbol,
          side: trade.side,
          broker: trade.broker,
          strategy: trade.strategy,
          setup: trade.setup,
          tags: trade.tags,
          instrumentType: trade.instrument_type || trade.instrumentType || 'stock',
          strikePrice: trade.strike_price || trade.strikePrice,
          expirationDate: trade.expiration_date || trade.expirationDate,
          optionType: trade.option_type || trade.optionType,
          contractSize: trade.contract_size || trade.contractSize,
          underlyingSymbol: trade.underlying_symbol || trade.underlyingSymbol,
          contractMonth: trade.contract_month || trade.contractMonth,
          contractYear: trade.contract_year || trade.contractYear,
          tickSize: trade.tick_size || trade.tickSize,
          pointValue: trade.point_value || trade.pointValue,
          underlyingAsset: trade.underlying_asset || trade.underlyingAsset,
          accountIdentifier: trade.account_identifier || trade.accountIdentifier,
          brokerConnectionId: trade.broker_connection_id || trade.brokerConnectionId,
          entryTime: String(exec.datetime),
          exitTime: String(exitTime || trade.exit_time),
          entryPrice: exec.price,
          exitPrice: avgExitPrice,
          quantity: exec.quantity,
          commission: 0,
          fees: (exec.fees || 0) + feeShare,
          executions: splitExecutions,
        };

        const newTrade = await Trade.create(req.user.id, tradeData, { skipAchievements: true, skipApiCalls: true, skipOptionGrouping: true });
        newTradeIds.push(newTrade.id);
      }

      if (isPartialSplit) {
        const selectedSet = new Set(execution_indices);
        const remainingExecutions = executions.filter((_, i) => !selectedSet.has(i));

        const splitTimezone = await getUserTimezone(req.user.id);
        const instrumentType = trade.instrument_type || trade.instrumentType || 'stock';
        const splitEngineResult = computeTradePnl({
          side,
          instrumentType,
          contractSize: trade.contract_size || trade.contractSize || (instrumentType === 'option' ? 100 : null),
          pointValue: trade.point_value || trade.pointValue,
          fallbackCommission: trade.commission != null ? trade.commission : null,
          fallbackFees: trade.fees != null ? trade.fees : null,
          executions: remainingExecutions,
          timezone: splitTimezone,
          tradeId: req.params.id
        });
        const splitAgg = splitEngineResult.aggregate;

        await db.query(
          `UPDATE trades SET executions = $1, entry_price = $2, exit_price = $3, quantity = $4, commission = $5, fees = $6, pnl = $7, pnl_percent = $8, exit_time = $9, entry_time = $10, trade_date = $11 WHERE id = $12 AND user_id = $13`,
          [
            JSON.stringify(splitEngineResult.annotatedExecutions),
            splitAgg.entry_price,
            splitAgg.exit_price,
            splitAgg.quantity,
            splitAgg.commission,
            splitAgg.fees,
            splitAgg.pnl,
            splitAgg.pnl_percent,
            splitAgg.is_fully_closed ? splitAgg.exit_time : null,
            splitAgg.entry_time,
            splitAgg.trade_date,
            req.params.id,
            req.user.id
          ]
        );
      } else {
        // Delete the original grouped trade (all entries were split)
        await Trade.delete(req.params.id, req.user.id, { skipOptionGrouping: true });
      }

      await OptionStrategyGroupingService.rebuildUserGroupsSafe(req.user.id, 'trade split');

      // Invalidate caches
      await AnalyticsCache.invalidate(req.user.id);

      // Per-row creates skip achievements; run one end-of-batch check instead
      if (newTradeIds.length > 0) {
        const AchievementService = require('../services/achievementService');
        AchievementService.checkAndAwardAchievements(req.user.id).catch(error => {
          console.warn(`Failed to check achievements after trade split for user ${req.user.id}:`, error.message);
        });
      }

      for (const newTradeId of newTradeIds) {
        publishTradeEvent('trade.created', req, { tradeId: newTradeId, splitFromTradeId: req.params.id });
      }
      publishTradeEvent(isPartialSplit ? 'trade.updated' : 'trade.deleted', req, {
        tradeId: req.params.id,
        splitIntoTradeIds: newTradeIds
      });

      res.json({
        message: isPartialSplit
          ? `Split ${newTradeIds.length} entry fill(s) into new trades, original trade updated`
          : `Trade split into ${newTradeIds.length} individual trades`,
        original_trade_id: req.params.id,
        original_trade_updated: isPartialSplit,
        new_trade_ids: newTradeIds,
        trades_created: newTradeIds.length
      });
    } catch (error) {
      console.error('[SPLIT] Error splitting trade:', error.message);
      console.error('[SPLIT] Stack:', error.stack);
      next(error);
    }
  },

  async bulkDeleteTrades(req, res, next) {
    try {
      const { tradeIds } = req.body;
      
      if (!tradeIds || !Array.isArray(tradeIds) || tradeIds.length === 0) {
        return res.status(400).json({ error: 'Trade IDs array is required' });
      }

      // Validate all trade IDs are UUIDs
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      for (const tradeId of tradeIds) {
        if (!uuidRegex.test(tradeId)) {
          return res.status(400).json({ error: `Invalid trade ID format: ${tradeId}` });
        }
      }

      let deletedCount = 0;
      let errors = [];

      // Single ownership-checked lookup for all requested trades
      const ownedResult = await db.query(
        'SELECT id FROM trades WHERE id = ANY($1::uuid[]) AND user_id = $2',
        [tradeIds, req.user.id]
      );
      const ownedIds = new Set(ownedResult.rows.map(row => row.id));

      // Partition found/not-found in request order; duplicate ids get the same
      // error the old per-id loop produced (second delete found nothing)
      const seenIds = new Set();
      const idsToDelete = [];
      for (const tradeId of tradeIds) {
        const normalizedId = tradeId.toLowerCase();
        if (!ownedIds.has(normalizedId) || seenIds.has(normalizedId)) {
          errors.push({ tradeId, error: 'Trade not found or access denied' });
          continue;
        }
        seenIds.add(normalizedId);
        idsToDelete.push(normalizedId);
      }

      if (idsToDelete.length > 0) {
        try {
          // Delete associated jobs and trades together in one transaction
          // (same job cleanup predicate as Trade.delete, batched)
          const deletedRows = await db.withTransaction(async (client) => {
            await BrokerTradeExclusions.recordDeleted(client, req.user.id, idsToDelete);
            const deletedJobs = await client.query(
              `DELETE FROM job_queue
               WHERE data->>'tradeId' = ANY($1::text[])
               OR (data->'tradeIds' ?| $1::text[])
               RETURNING id`,
              [idsToDelete]
            );

            if (deletedJobs.rows.length > 0) {
              console.log(`Deleted ${deletedJobs.rows.length} jobs for ${idsToDelete.length} trades`);
            }

            const result = await client.query(
              'DELETE FROM trades WHERE id = ANY($1::uuid[]) AND user_id = $2 RETURNING id',
              [idsToDelete, req.user.id]
            );

            return result.rows;
          });

          deletedCount = deletedRows.length;
          for (const row of deletedRows) {
            publishTradeEvent('trade.deleted', req, { tradeId: row.id, bulk: true });
          }

          // Any trade that vanished between the ownership check and the delete
          if (deletedRows.length < idsToDelete.length) {
            const deletedSet = new Set(deletedRows.map(row => row.id));
            for (const tradeId of idsToDelete) {
              if (!deletedSet.has(tradeId)) {
                errors.push({ tradeId, error: 'Failed to delete trade' });
              }
            }
          }
        } catch (error) {
          console.error('Failed to bulk delete trades:', error.message);
          for (const tradeId of idsToDelete) {
            errors.push({ tradeId, error: error.message });
          }
        }
      }

      if (deletedCount > 0) {
        await OptionStrategyGroupingService.rebuildUserGroupsSafe(req.user.id, 'bulk trade deletion');
      }


      // Invalidate analytics cache for this user
      await AnalyticsCache.invalidate(req.user.id);

      res.json({
        message: `Bulk delete completed. ${deletedCount} trades deleted successfully.`,
        deletedCount,
        totalRequested: tradeIds.length,
        errors
      });
    } catch (error) {
      next(error);
    }
  },

  async bulkAddTags(req, res, next) {
    try {
      const { tradeIds, tags } = req.body;

      if (!tradeIds || !Array.isArray(tradeIds) || tradeIds.length === 0) {
        return res.status(400).json({ error: 'Trade IDs array is required' });
      }

      if (!tags || !Array.isArray(tags) || tags.length === 0) {
        return res.status(400).json({ error: 'Tags array is required' });
      }

      // Validate all trade IDs are UUIDs
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      for (const tradeId of tradeIds) {
        if (!uuidRegex.test(tradeId)) {
          return res.status(400).json({ error: `Invalid trade ID format: ${tradeId}` });
        }
      }

      // Ensure tags exist in tags table
      await Trade.ensureTagsExist(req.user.id, tags);

      let updatedCount = 0;
      let errors = [];

      // Single ownership-checked lookup for all requested trades
      const ownedResult = await db.query(
        'SELECT id FROM trades WHERE id = ANY($1::uuid[]) AND user_id = $2',
        [tradeIds, req.user.id]
      );
      const ownedIds = new Set(ownedResult.rows.map(row => row.id));

      const idsToUpdate = new Set();
      for (const tradeId of tradeIds) {
        const normalizedId = tradeId.toLowerCase();
        if (!ownedIds.has(normalizedId)) {
          errors.push({ tradeId, error: 'Trade not found or access denied' });
          continue;
        }
        idsToUpdate.add(normalizedId);
        updatedCount++;
      }

      if (idsToUpdate.size > 0) {
        // Merge new tags into existing tags in one statement, preserving the
        // old JS-Set semantics: existing order kept, first occurrence wins,
        // case-sensitive dedupe, new tags appended
        await db.query(
          `UPDATE trades
           SET tags = (
             SELECT COALESCE(array_agg(t ORDER BY ord), '{}')
             FROM (
               SELECT DISTINCT ON (t) t, ord
               FROM unnest(COALESCE(trades.tags, '{}') || $1::text[]) WITH ORDINALITY AS u(t, ord)
               ORDER BY t, ord
             ) deduped
           )
           WHERE id = ANY($2::uuid[]) AND user_id = $3`,
          [tags, Array.from(idsToUpdate), req.user.id]
        );

        // Replicate the Trade.update post-update side effects once for the
        // whole batch instead of once per trade (async, don't wait)
        const AchievementService = require('../services/achievementService');
        AchievementService.checkAndAwardAchievements(req.user.id).catch(error => {
          console.warn(`Failed to check achievements for user ${req.user.id} after bulk tag update:`, error.message);
        });
        AchievementService.updateTradingStreak(req.user.id).catch(error => {
          console.warn(`Failed to update trading streak for user ${req.user.id} after bulk tag update:`, error.message);
        });

        // Invalidate analytics cache once for this trade mutation
        await AnalyticsCache.invalidate(req.user.id);

        for (const tradeId of idsToUpdate) {
          publishTradeEvent('trade.updated', req, { tradeId, bulk: true, changedFields: ['tags'] });
        }
      }

      res.json({
        message: `Bulk tag update completed. ${updatedCount} trades updated successfully.`,
        updatedCount,
        totalRequested: tradeIds.length,
        errors
      });
    } catch (error) {
      next(error);
    }
  },

  async bulkUpdateMetadata(req, res, next) {
    try {
      const result = await BulkTradeMetadataService.bulkUpdateMetadata(
        req.user.id,
        req.body?.trade_ids,
        req.body?.updates
      );
      res.json(result);

      // The service rejects the whole batch unless every id is owned, so all were updated
      const { ids, updates } = BulkTradeMetadataService.normalizeRequest(req.body?.trade_ids, req.body?.updates);
      const changedFields = Object.keys(updates);
      for (const tradeId of ids) {
        publishTradeEvent('trade.updated', req, { tradeId, bulk: true, changedFields });
      }
    } catch (error) {
      next(error);
    }
  },

  async bulkUpdateStops(req, res, next) {
    try {
      const result = await BulkTradeStopsService.update(
        req.user.id,
        req.body?.trade_ids,
        req.body?.stops,
        req.body?.apply_default_to_missing
      );
      res.json(result);
      for (const change of result.changes) {
        publishTradeEvent('trade.updated', req, {
          tradeId: change.trade_id,
          bulk: true,
          changedFields: ['stop_loss', 'r_value']
        });
      }
    } catch (error) { next(error); }
  },

  async bulkAddCharts(req, res, next) {
    try {
      const result = await BulkTradeChartsService.add(
        req.user.id, req.body?.trade_ids, req.body?.chart_url, req.body?.chart_title
      );
      res.json(result);
      for (const change of result.changes) {
        publishTradeEvent('trade.updated', req, {
          tradeId: change.trade_id, bulk: true, changedFields: ['charts']
        });
      }
    } catch (error) { next(error); }
  },

  async previewBulkStops(req, res, next) {
    try {
      res.json(await BulkTradeStopsService.preview(
        req.user.id,
        req.body?.trade_ids,
        req.body?.stops,
        req.body?.apply_default_to_missing
      ));
    } catch (error) { next(error); }
  },

  async getPublicTrades(req, res, next) {
    try {
      const { symbol, username, limit = 20, offset = 0 } = req.query;
      
      const filters = {
        symbol,
        username,
        viewerUserId: req.user?.id,
        limit: parseInt(limit),
        offset: parseInt(offset)
      };

      const trades = await Trade.getPublicTrades(filters);
      
      res.json({
        trades,
        count: trades.length,
        limit: filters.limit,
        offset: filters.offset
      });
    } catch (error) {
      next(error);
    }
  },

  async uploadAttachment(req, res, next) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade || trade.user_id !== req.user.id) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      if (!req.file.mimetype || !req.file.mimetype.startsWith('image/')) {
        return res.status(400).json({ error: 'Only image attachments are supported' });
      }

      await imageProcessor.validateImage(req.file.buffer);

      const uploadsDir = path.join(__dirname, '../../uploads/trades');
      const processedImage = await imageProcessor.processImage(
        req.file.buffer,
        req.file.originalname,
        req.user.id,
        req.params.id
      );
      const savedImage = await imageProcessor.saveImage(processedImage, uploadsDir);

      const fileUrl = `/api/trades/${req.params.id}/images/${savedImage.filename}`;
      const attachment = await Trade.addAttachment(req.params.id, {
        fileUrl,
        fileType: savedImage.mimeType,
        fileName: req.file.originalname,
        fileSize: savedImage.size
      });

      res.status(201).json({ attachment });
    } catch (error) {
      next(error);
    }
  },

  async deleteAttachment(req, res, next) {
    try {
      const result = await Trade.deleteAttachment(req.params.attachmentId, req.user.id);
      
      if (!result) {
        return res.status(404).json({ error: 'Attachment not found' });
      }

      res.json({ message: 'Attachment deleted successfully' });
    } catch (error) {
      next(error);
    }
  },

  async addComment(req, res, next) {
    try {
      const { comment } = req.body;

      if (!comment || comment.trim().length === 0) {
        return res.status(400).json({ error: 'Comment cannot be empty' });
      }

      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      const insertQuery = `
        INSERT INTO trade_comments (trade_id, user_id, comment)
        VALUES ($1, $2, $3)
        RETURNING *
      `;

      const insertResult = await db.query(insertQuery, [req.params.id, req.user.id, comment]);

      // For public trades, use anonymous names to protect privacy
      const usernameField = trade.is_public
        ? 'generate_anonymous_name(u.id) as username'
        : 'u.username';

      // Get the comment with user information
      const selectQuery = `
        SELECT tc.id, tc.trade_id, tc.comment, tc.created_at, tc.updated_at,
               ${usernameField},
               CASE WHEN $2::boolean THEN NULL ELSE u.avatar_url END AS avatar_url
        FROM trade_comments tc
        JOIN users u ON tc.user_id = u.id
        WHERE tc.id = $1
      `;

      const selectResult = await db.query(selectQuery, [insertResult.rows[0].id, trade.is_public]);

      res.status(201).json({ comment: selectResult.rows[0] });
    } catch (error) {
      next(error);
    }
  },

  async getComments(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user?.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // For public trades, use anonymous names to protect privacy
      const usernameField = trade.is_public
        ? 'generate_anonymous_name(u.id) as username'
        : 'u.username';

      const query = `
        SELECT tc.*, ${usernameField},
               CASE WHEN $2::boolean THEN NULL ELSE u.avatar_url END AS avatar_url
        FROM trade_comments tc
        JOIN users u ON tc.user_id = u.id
        WHERE tc.trade_id = $1
        ORDER BY tc.created_at DESC
      `;

      const result = await db.query(query, [req.params.id, trade.is_public]);

      res.json({ comments: result.rows });
    } catch (error) {
      next(error);
    }
  },

  async updateComment(req, res, next) {
    try {
      const { id: tradeId, commentId } = req.params;
      const { comment } = req.body;
      const userId = req.user.id;

      if (!comment || !comment.trim()) {
        return res.status(400).json({ error: 'Comment content is required' });
      }

      // Check if trade exists (pass userId so private trades owned by the user are found)
      const trade = await Trade.findById(tradeId, userId);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Check if comment exists and belongs to user
      const existingCommentQuery = `
        SELECT * FROM trade_comments
        WHERE id = $1 AND trade_id = $2 AND user_id = $3
      `;
      const existingResult = await db.query(existingCommentQuery, [commentId, tradeId, userId]);

      if (existingResult.rows.length === 0) {
        return res.status(404).json({ error: 'Comment not found or not authorized' });
      }

      // Update comment
      const updateQuery = `
        UPDATE trade_comments
        SET comment = $1, edited_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING *
      `;
      const updateResult = await db.query(updateQuery, [comment.trim(), commentId]);

      // For public trades, use anonymous names to protect privacy
      const usernameField = trade.is_public
        ? 'generate_anonymous_name(u.id) as username'
        : 'u.username';

      // Get updated comment with user info
      const query = `
        SELECT tc.*, ${usernameField},
               CASE WHEN $2::boolean THEN NULL ELSE u.avatar_url END AS avatar_url
        FROM trade_comments tc
        JOIN users u ON tc.user_id = u.id
        WHERE tc.id = $1
      `;
      const result = await db.query(query, [commentId, trade.is_public]);

      res.json({ comment: result.rows[0] });
    } catch (error) {
      next(error);
    }
  },

  async deleteComment(req, res, next) {
    try {
      const { id: tradeId, commentId } = req.params;
      const userId = req.user.id;

      // Check if trade exists (pass userId so private trades owned by the user are found)
      const trade = await Trade.findById(tradeId, userId);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Check if comment exists and belongs to user
      const existingCommentQuery = `
        SELECT * FROM trade_comments
        WHERE id = $1 AND trade_id = $2 AND user_id = $3
      `;
      const existingResult = await db.query(existingCommentQuery, [commentId, tradeId, userId]);

      if (existingResult.rows.length === 0) {
        return res.status(404).json({ error: 'Comment not found or not authorized' });
      }

      // Delete comment
      const deleteQuery = `DELETE FROM trade_comments WHERE id = $1`;
      await db.query(deleteQuery, [commentId]);
      
      res.json({ message: 'Comment deleted successfully' });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Check import requirements before uploading a file
   * Returns whether account selection is required and available accounts
   */
  async checkImportRequirements(req, res, next) {
    try {
      // Get user's trading accounts
      let accounts = await Account.findByUser(req.user.id);

      // Keep the Sample Account out of the picker while it holds only sample
      // trades. When it was a new user's only account, the picker forced them
      // to file real imports under it, mixing real and sample trades. Accounts
      // that users renamed or already import into stay listed.
      const { SAMPLE_ACCOUNT_IDENTIFIER, SAMPLE_ACCOUNT_NAME } = require('../services/sampleDataService');
      const sampleAccount = accounts.find(a =>
        a.account_identifier === SAMPLE_ACCOUNT_IDENTIFIER && a.account_name === SAMPLE_ACCOUNT_NAME
      );
      if (sampleAccount) {
        const realOnSample = await db.query(
          `SELECT 1 FROM trades
            WHERE user_id = $1 AND account_identifier = $2 AND COALESCE(broker, '') <> 'Sample'
            LIMIT 1`,
          [req.user.id, SAMPLE_ACCOUNT_IDENTIFIER]
        );
        if (realOnSample.rows.length === 0) {
          accounts = accounts.filter(a => a !== sampleAccount);
        }
      }

      res.json({
        requiresAccountSelection: accounts.length > 0,
        accounts: accounts.map(a => ({
          id: a.id,
          name: a.account_name,
          identifier: a.account_identifier,
          broker: a.broker,
          isPrimary: a.is_primary
        }))
      });
    } catch (error) {
      next(error);
    }
  },

  async analyzeImportAccounts(req, res, next) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const upload = normalizeUploadedImport(req, res);
      if (!upload) return;
      const result = detectImportAccounts(upload.buffer, upload.fileName);
      res.json({ ...result, fileName: upload.originalFileName, sourceFormat: upload.sourceFormat });
    } catch (error) {
      console.error('Import account analysis error:', error);
      next(error);
    }
  },

  /**
   * Pre-validate import file to detect broker format mismatch
   * Lightweight validation - does NOT import, just analyzes the file
   */
  async validateImportFile(req, res, next) {
    try {
      console.log('=== VALIDATE IMPORT FILE ===');

      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const { broker = 'auto' } = req.body;
      const upload = normalizeUploadedImport(req, res);
      if (!upload) return;
      const fileBuffer = normalizeCsvBuffer(upload.buffer);

      console.log('Selected broker:', broker);
      console.log('File name:', req.file.originalname);
      console.log('File size:', req.file.size);

      // Detect broker format
      const detectedBroker = detectBrokerFormat(fileBuffer);
      console.log('Detected broker:', detectedBroker);

      // Extract headers from CSV
      const headerLine = getCsvHeaderLine(fileBuffer);
      const detectedHeaders = headerLine ? headerLine.split(',').map(h => h.trim().replace(/^"|"$/g, '')) : [];

      // Count rows (excluding header)
      let csvString = fileBuffer.toString('utf-8');
      if (csvString.charCodeAt(0) === 0xFEFF) {
        csvString = csvString.slice(1);
      }
      const lines = csvString.split('\n').filter(line => line.trim() !== '');
      const rowCount = Math.max(0, lines.length - 1); // Exclude header

      // Determine if there's a mismatch
      // Mismatch only applies if user selected a specific broker (not 'auto' or 'generic')
      const brokersMatch = broker === detectedBroker ||
        (broker === 'projectx' && detectedBroker === 'projectx_orders');
      const isMismatch = broker !== 'auto' &&
                         broker !== 'generic' &&
                         detectedBroker !== 'generic' &&
                         !brokersMatch;

      const result = {
        detectedBroker,
        selectedBroker: broker,
        mismatch: isMismatch,
        detectedHeaders: detectedHeaders.slice(0, 30), // Limit headers to first 30
        rowCount,
        fileName: req.file.originalname,
        fileSize: req.file.size,
        sourceFormat: upload.sourceFormat,
        sheetName: upload.sheetName || null,
        archiveEntry: upload.archiveEntry || null
      };

      console.log('Validation result:', result);

      res.json(result);
    } catch (error) {
      console.error('Validation error:', error);
      next(error);
    }
  },

  async importTrades(req, res, next) {
    const { importFailureNotification, isServerFailure } = require('../services/importFailureNotification');
    const notifyFailure = importFailureNotification(req.user.id);
    let stage = 'input';
    try {
      console.log('=== IMPORT TRADES STARTED ===');
      console.log('User ID:', req.user.id);
      console.log('Content-Type:', req.headers['content-type']);
      console.log('Request body keys:', Object.keys(req.body || {}));
      console.log('Request file:', req.file ? req.file.originalname : 'none');
      console.log('File info:', req.file ? {
        originalname: req.file.originalname,
        mimetype: req.file.mimetype,
        size: req.file.size,
        buffer: req.file.buffer ? `Buffer length: ${req.file.buffer.length}` : 'No buffer'
      } : 'No file');

      if (!req.file) {
        console.log('ERROR: No file found in request');
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const upload = normalizeUploadedImport(req, res);
      if (!upload) return;
      if (upload.sourceFormat !== 'text') {
        console.log(`Converted ${upload.sourceFormat} upload "${upload.originalFileName}" to CSV` +
          (upload.sheetName ? ` (sheet "${upload.sheetName}")` : '') +
          (upload.archiveEntry ? ` (archive entry "${upload.archiveEntry}")` : ''));
      }

      stage = 'server';
      const importId = uuidv4();
      const {
        broker = 'generic',
        mappingId = null,
        accountId = null,
        account_mode: accountModeInput = null,
        strategy: importStrategy = null,
        strategy_mode: strategyMode = 'auto',
        include_notes: includeNotes = 'true',
        source_timezone: source_timezone_input = null,
        sourceTimezone: legacy_source_timezone = null
      } = req.body;
      const defaultImportStrategy = importStrategy && String(importStrategy).trim()
        ? String(importStrategy).trim()
        : null;
      const leaveImportedStrategyBlank = strategyMode === 'blank';
      const includeImportedNotes = String(includeNotes).toLowerCase() === 'true';
      const requestedSourceTimezone = source_timezone_input ?? legacy_source_timezone;
      const sourceTimezone = requestedSourceTimezone && String(requestedSourceTimezone).trim()
        ? String(requestedSourceTimezone).trim()
        : null;
      const accountMode = resolveAccountMode(accountModeInput, accountId);
      let selectedImportAccountIdentifier = null;

      if (accountMode === 'override') {
        if (!accountId || !isUuid(String(accountId))) {
          return res.status(400).json({ error: 'A valid account is required when account_mode is override' });
        }

        const selectedAccount = await Account.findById(accountId, req.user.id);
        if (!selectedAccount) {
          return res.status(400).json({ error: 'Selected account was not found' });
        }

        selectedImportAccountIdentifier = selectedAccount.account_identifier || selectedAccount.account_name?.trim() || null;
        if (!selectedImportAccountIdentifier) {
          return res.status(400).json({ error: 'Selected account does not have a usable identifier or name' });
        }

        // Trades are keyed by account_identifier throughout analytics and filtering.
        // Persist a stable name-based fallback for older managed accounts that lack one.
        if (!selectedAccount.account_identifier) {
          await Account.update(accountId, req.user.id, {
            accountIdentifier: selectedImportAccountIdentifier
          });
        }
      }

      if (sourceTimezone) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: sourceTimezone }).format();
        } catch (_) {
          return res.status(400).json({ error: 'Invalid source timezone' });
        }
      }

      console.log('Selected broker:', broker);
      console.log('Mapping ID:', mappingId);
      console.log('Account ID:', accountId);
      console.log('Account mode:', accountMode);
      console.log('Import ID:', importId);

      const insertQuery = `
        INSERT INTO import_logs (id, user_id, broker, file_name, status)
        VALUES ($1, $2, $3, $4, 'processing')
        RETURNING *
      `;

      const importLog = await db.query(insertQuery, [
        importId,
        req.user.id,
        broker,
        req.file.originalname
      ]);

      // Copy file buffer and metadata to prevent issues if request is cleaned up
      // UTF-16 exports are converted to UTF-8 so detection, parsing and the
      // diagnostics we store all see the same text.
      const fileBuffer = normalizeCsvBuffer(Buffer.from(upload.buffer));
      // Parsers that key off the file name (Sierra Chart account names) get
      // the extracted/converted name; import_logs above keeps the original.
      const fileName = upload.fileName;
      const fileUserId = req.user.id;

      // Ensure import continues in background regardless of client connection
      process.nextTick(async () => {
        let rowServerFailure = false;
        // Set up a timeout to prevent stuck imports
        const importTimeout = setTimeout(async () => {
          logger.logError(`Import ${importId} timed out after 10 minutes`);
          try {
            await db.query(`
              UPDATE import_logs SET status = 'failed', error_details = $1, completed_at = CURRENT_TIMESTAMP
              WHERE id = $2 AND status = 'processing'
            `, [{ error: 'Import timeout after 10 minutes' }, importId]);
          } catch (err) {
            logger.logError(`Could not record import timeout: ${err.message}`);
          }
          if (stage !== 'completed') await notifyFailure('timeout');
        }, 10 * 60 * 1000); // 10 minutes
        
        try {
          logger.logImport(`Starting import for user ${fileUserId}, broker: ${broker}, file: ${fileName}`);

          // Resolve selected account identifier early so we can scope duplicate detection per account
          const selectedAccountId = selectedImportAccountIdentifier;
          if (selectedAccountId) {
            logger.logImport(`Using selected account identifier: ${selectedAccountId}`);
          }

          // Fetch existing open positions for context-aware parsing
          // Include option fields to properly distinguish different option contracts
          // Scope to selected account when importing into a specific account
          logger.logImport(`Fetching existing open positions for context-aware import...`);
          const openPositionsParams = [fileUserId];
          let openPositionsQuery = `
            SELECT id, symbol, side, quantity, entry_price, entry_time, trade_date, commission, broker, executions,
                   instrument_type, strike_price, expiration_date, option_type, conid, account_identifier
            FROM trades
            WHERE ${realTradeSql()} AND user_id = $1
            AND exit_price IS NULL
            AND exit_time IS NULL
          `;
          const openPositionsAccountScope = buildImportAccountScope(accountMode, selectedAccountId, 2);
          openPositionsQuery += openPositionsAccountScope.clause;
          openPositionsParams.push(...openPositionsAccountScope.params);
          openPositionsQuery += ` ORDER BY symbol, entry_time`;
          const openPositionsResult = await db.query(openPositionsQuery, openPositionsParams);
          logger.logImport(`Found ${openPositionsResult.rows.length} existing open positions${selectedAccountId ? ` for account ${selectedAccountId}` : ''}`);

          // Also fetch completed trades to check for duplicate executions
          // Scope to selected account to allow same trades in different accounts
          logger.logImport(`Fetching completed trades for duplicate detection...`);
          const completedTradesParams = [fileUserId];
          let completedTradesQuery = `
            SELECT id, symbol, executions, instrument_type, strike_price, expiration_date, option_type, conid
            FROM trades
            WHERE ${realTradeSql()} AND user_id = $1
            AND exit_price IS NOT NULL
            AND executions IS NOT NULL
          `;
          const completedTradesAccountScope = buildImportAccountScope(accountMode, selectedAccountId, 2);
          completedTradesQuery += completedTradesAccountScope.clause;
          completedTradesParams.push(...completedTradesAccountScope.params);
          completedTradesQuery += ` ORDER BY symbol, entry_time`;
          const completedTradesResult = await db.query(completedTradesQuery, completedTradesParams);
          logger.logImport(`Found ${completedTradesResult.rows.length} completed trades for duplicate checking${selectedAccountId ? ` for account ${selectedAccountId}` : ''}`);

          // Helper function to build composite key for options
          // For options: symbol_strike_expiration_type (e.g., "DG_7.5_2024-02-16_put")
          // For stocks: just symbol
          const buildPositionKey = (row) => {
            // CFDs share tickers with stocks; key them apart (see ibkrCfdPositionKey).
            if (row.instrument_type === 'cfd') return `${row.symbol}__cfd`;
            if (row.instrument_type === 'option' && row.strike_price && row.expiration_date && row.option_type) {
              // Format expiration date consistently (YYYY-MM-DD)
              const expDate = row.expiration_date instanceof Date
                ? row.expiration_date.toISOString().split('T')[0]
                : String(row.expiration_date).split('T')[0];
              // Normalize strike price to remove trailing zeros (66.0000 -> 66)
              // This ensures consistent key format between database DECIMAL and parser calculations
              const normalizedStrike = parseFloat(row.strike_price);
              return `${row.symbol}_${normalizedStrike}_${expDate}_${row.option_type}`;
            }
            return row.symbol;
          };

          // Convert to context format
          const existingPositions = {};
          openPositionsResult.rows.forEach(row => {
            // Parse executions JSON if it's a string
            let parsedExecutions = [];
            if (row.executions) {
              try {
                parsedExecutions = typeof row.executions === 'string'
                  ? JSON.parse(row.executions)
                  : row.executions;
              } catch (e) {
                console.warn(`Failed to parse executions for trade ${row.id}:`, e);
                parsedExecutions = [];
              }
            }

            // Build composite key for options to keep different contracts separate
            const positionKey = buildPositionKey(row);

            const positionData = {
              id: row.id,
              symbol: row.symbol,
              side: row.side,
              quantity: parseFloat(row.quantity) || 0,
              entryPrice: parseFloat(row.entry_price),
              entryTime: row.entry_time,
              tradeDate: row.trade_date,
              commission: parseFloat(row.commission) || 0,
              broker: row.broker,
              account_identifier: row.account_identifier,
              executions: parsedExecutions,
              // Include option metadata for matching
              instrumentType: row.instrument_type,
              strikePrice: row.strike_price ? parseFloat(row.strike_price) : null,
              expirationDate: row.expiration_date,
              optionType: row.option_type,
              conid: row.conid
            };

            // Store by composite key (primary)
            existingPositions[positionKey] = positionData;

            // Also store by conid key if available (for IBKR reliable matching)
            if (row.conid) {
              existingPositions[`conid_${row.conid}`] = positionData;
              logger.logImport(`  [CONID] Added position with key conid_${row.conid} (${row.symbol}, ${row.quantity} @ $${row.entry_price})`);
            } else if (row.instrument_type === 'option') {
              logger.logImport(`  [WARNING] Option position ${positionKey} has NO conid stored`);
            }
          });

          logger.logImport(`Found ${Object.keys(existingPositions).length} existing open positions`);
          Object.entries(existingPositions).forEach(([key, pos]) => {
            const typeInfo = pos.instrumentType === 'option'
              ? ` (${pos.optionType} $${pos.strikePrice} exp:${pos.expirationDate})`
              : '';
            logger.logImport(`  ${key}: ${pos.side} ${pos.quantity} @ $${pos.entryPrice}${typeInfo}`);
          });

          // Build a map of all existing executions for duplicate detection
          // Use composite keys for options to keep different contracts separate
          const existingExecutions = {};
          completedTradesResult.rows.forEach(row => {
            let parsedExecutions = [];
            if (row.executions) {
              try {
                parsedExecutions = typeof row.executions === 'string'
                  ? JSON.parse(row.executions)
                  : row.executions;
              } catch (e) {
                console.warn(`Failed to parse executions for completed trade ${row.id}:`, e);
                parsedExecutions = [];
              }
            }

            // Use composite key for options
            const executionKey = buildPositionKey(row);
            if (!existingExecutions[executionKey]) {
              existingExecutions[executionKey] = [];
            }
            existingExecutions[executionKey].push(...parsedExecutions);

            // Also store by conid key if available (for IBKR reliable matching)
            if (row.conid) {
              const conidKey = `conid_${row.conid}`;
              if (!existingExecutions[conidKey]) {
                existingExecutions[conidKey] = [];
              }
              existingExecutions[conidKey].push(...parsedExecutions);
            }
          });

          // Also add executions from open positions (already using composite keys)
          Object.entries(existingPositions).forEach(([key, pos]) => {
            if (!existingExecutions[key]) {
              existingExecutions[key] = [];
            }
            existingExecutions[key].push(...pos.executions);
          });

          logger.logImport(`Built execution index for ${Object.keys(existingExecutions).length} symbols/contracts`);

          // Fetch user settings for trade grouping configuration
          let userSettings = await User.getSettings(req.user.id);
          if (!userSettings) {
            userSettings = await User.createSettings(req.user.id);
          }

          // Fetch custom mapping if provided
          let customMapping = null;
          if (mappingId) {
            logger.logImport(`Fetching custom CSV mapping: ${mappingId}`);
            const mappingQuery = `
              SELECT * FROM custom_csv_mappings
              WHERE id = $1 AND user_id = $2
            `;
            const mappingResult = await db.query(mappingQuery, [mappingId, fileUserId]);
            if (mappingResult.rows.length > 0) {
              customMapping = mappingResult.rows[0];
              logger.logImport(`Using custom mapping: ${customMapping.mapping_name}`);
            } else {
              logger.logWarn(`Custom mapping ${mappingId} not found for user ${fileUserId}`);
            }
          }

          // Fetch user's timezone for converting CSV times to UTC
          const userTimezone = await getUserTimezone(fileUserId);
          logger.logImport(`User timezone: ${userTimezone}`);

          const context = {
            existingPositions,
            existingExecutions,
            userId: req.user.id,
            fileName,
            importId,
            userTimezone,
            sourceTimezone,
            // This is the actual import worker, never the preview path.
            reconcile_ibkr_records: accountMode === 'none' ? undefined : require('../services/brokerSync/ibkrReconciliation').reconcileImportRecords,
            tradeGroupingSettings: {
              enabled: userSettings.enable_trade_grouping ?? true,
              timeGapMinutes: userSettings.trade_grouping_time_gap_minutes ?? 60
            },
            customMapping,
            selectedAccountId
          };

          stage = 'input';
          const parseResult = await parseCSV(fileBuffer, broker, context);
          stage = 'server';

          // Handle both old format (array) and new format (object with trades, unresolvedCusips, diagnostics)
          let trades = Array.isArray(parseResult) ? parseResult : parseResult.trades;
          const unresolvedCusips = parseResult.unresolvedCusips || [];
          let parseDiagnostics = parseResult.diagnostics || null;
          const manualReviewItems = Array.isArray(parseResult.manualReviewItems)
            ? parseResult.manualReviewItems
            : (Array.isArray(parseDiagnostics?.manual_review_items) ? parseDiagnostics.manual_review_items : []);

          // "None" must import without an account: clear any identifiers the
          // parser read from the file so no account is linked or auto-created.
          applyAccountModeToTrades(trades, accountMode);

          // Track additional scenarios for unknown_csv_headers
          if (parseDiagnostics) {
            const headerLine = getCsvHeaderLine(fileBuffer);

            // Track zero trades scenario
            if (trades.length === 0 && parseDiagnostics.totalRows > 0) {
              try {
                const sampleData = getCsvSampleRows(fileBuffer);
                await db.query(`
                  INSERT INTO unknown_csv_headers (user_id, header_line, broker_attempted, outcome, file_name, detected_broker, selected_broker, row_count, trades_parsed, diagnostics_json, sample_data)
                  VALUES ($1, $2, $3, 'zero_trades', $4, $5, $6, $7, $8, $9, $10)
                `, [
                  fileUserId,
                  headerLine?.substring(0, 10000),
                  broker,
                  fileName,
                  parseDiagnostics.detectedBroker,
                  parseDiagnostics.selectedBroker,
                  parseDiagnostics.totalRows,
                  0,
                  JSON.stringify(parseDiagnostics),
                  sampleData?.substring(0, 10000) || null
                ]);
                logger.logWarn(`[CSV] Recorded zero_trades scenario: ${parseDiagnostics.totalRows} rows but 0 trades parsed`);
              } catch (recordErr) {
                logger.logWarn(`[CSV] Failed to record zero_trades: ${recordErr.message}`);
              }
            }

            // Track high skip rate scenario (>50% actionable rows skipped).
            // Cancelled, pending, and other intentionally non-executed orders
            // remain visible in diagnostics but should not create parser alerts.
            const actionableSkippedRows = Math.max(
              0,
              parseDiagnostics.skippedRows - (parseDiagnostics.expected_skipped_rows || 0)
            );
            const skipRate = parseDiagnostics.totalRows > 0
              ? ((actionableSkippedRows + parseDiagnostics.invalidRows) / parseDiagnostics.totalRows) * 100
              : 0;
            if (skipRate > 50 && trades.length > 0) {
              try {
                const sampleData = getCsvSampleRows(fileBuffer);
                await db.query(`
                  INSERT INTO unknown_csv_headers (user_id, header_line, broker_attempted, outcome, file_name, detected_broker, selected_broker, row_count, trades_parsed, diagnostics_json, sample_data)
                  VALUES ($1, $2, $3, 'high_skip_rate', $4, $5, $6, $7, $8, $9, $10)
                `, [
                  fileUserId,
                  headerLine?.substring(0, 10000),
                  broker,
                  fileName,
                  parseDiagnostics.detectedBroker,
                  parseDiagnostics.selectedBroker,
                  parseDiagnostics.totalRows,
                  trades.length,
                  JSON.stringify(parseDiagnostics),
                  sampleData?.substring(0, 10000) || null
                ]);
                logger.logWarn(`[CSV] Recorded high_skip_rate scenario: ${skipRate.toFixed(1)}% of rows skipped`);
              } catch (recordErr) {
                logger.logWarn(`[CSV] Failed to record high_skip_rate: ${recordErr.message}`);
              }
            }
          }

          logger.logImport(`Parsed ${trades.length} trades from CSV`);
          if (parseDiagnostics) {
            logger.logImport(`[DIAGNOSTICS] Total rows: ${parseDiagnostics.totalRows}, Skipped: ${parseDiagnostics.skippedRows}, Invalid: ${parseDiagnostics.invalidRows}`);
          }

          // Auto-create accounts for new account identifiers found in the import.
          // Skipped entirely for "none" so no account is created.
          if (accountMode !== 'none') try {
            // Collect unique account identifiers from parsed trades
            const accountIdentifiers = new Set();
            logger.logImport(`[ACCOUNTS] Checking ${trades.length} trades for account identifiers`);
            trades.forEach((trade, index) => {
              if (index < 3) {
                logger.logImport(`[ACCOUNTS] Trade ${index} accountIdentifier: ${trade.accountIdentifier || 'NOT SET'}`);
              }
              if (trade.accountIdentifier) {
                accountIdentifiers.add(trade.accountIdentifier);
              }
            });

            if (accountIdentifiers.size > 0) {
              logger.logImport(`[ACCOUNTS] Found ${accountIdentifiers.size} unique account identifier(s) in import`);

              // Get existing accounts for this user
              const existingAccounts = await Account.findByUser(req.user.id);
              const existingIdentifiers = new Set(
                existingAccounts
                  .filter(a => a.account_identifier)
                  .map(a => a.account_identifier)
              );

              // Create accounts for new identifiers
              const brokerNames = {
                schwab: 'Schwab',
                thinkorswim: 'ThinkorSwim',
                ibkr: 'Interactive Brokers',
                lightspeed: 'Lightspeed',
                webull: 'Webull',
                etrade: 'E*TRADE',
                tradingview: 'TradingView',
                tradovate: 'Tradovate',
                ninjatrader: 'NinjaTrader',
                sierrachart: 'Sierra Chart'
              };
              const accountBroker = broker === 'auto'
                ? parseDiagnostics?.detectedBroker
                : broker;

              for (const identifier of accountIdentifiers) {
                if (!existingIdentifiers.has(identifier)) {
                  try {
                    const brokerName = brokerNames[accountBroker] || 'Trading';
                    await Account.create(req.user.id, {
                      accountName: `${brokerName} Account`,
                      accountIdentifier: identifier,
                      broker: accountBroker && accountBroker !== 'generic' ? accountBroker : null,
                      initialBalance: 0,
                      initialBalanceDate: new Date().toISOString().split('T')[0],
                      isPrimary: existingAccounts.length === 0 && accountIdentifiers.size === 1
                    });
                    logger.logImport(`[ACCOUNTS] Auto-created account for identifier: ${identifier}`);
                  } catch (createError) {
                    logger.logImport(`[ACCOUNTS] Failed to auto-create account for ${identifier}: ${createError.message}`);
                  }
                }
              }
            } else {
              // Log warning when no accounts found in any trades
              const tradesWithoutAccount = trades.filter(t => !t.accountIdentifier).length;
              if (tradesWithoutAccount > 0) {
                logger.logImport(`[ACCOUNTS WARNING] ${tradesWithoutAccount}/${trades.length} trades have no account identifier. Consider selecting an account during import or ensure your CSV includes account information.`);
              }
            }
          } catch (accountError) {
            logger.logImport(`[ACCOUNTS] Error during account auto-creation: ${accountError.message}`);
            // Don't fail the import if account creation fails
          }

          // Check tier limits for batch import
          const TierService = require('../services/tierService');
          const importCheck = await TierService.canImportTrades(fileUserId, trades.length);

          if (!importCheck.allowed) {
            logger.logImport(`Import blocked by tier limit: ${importCheck.message}`);
            await db.query(`
              UPDATE import_logs
              SET status = 'failed',
                  error_details = $1,
                  completed_at = CURRENT_TIMESTAMP
              WHERE id = $2
            `, [{ error: importCheck.message, tier: importCheck.tier }, importId]);

            throw Object.assign(new Error(importCheck.message), { status: 403 });
          }

          logger.logImport(`Tier check passed: ${importCheck.tier} tier, importing ${trades.length} trades (max per import: ${importCheck.max || 'unlimited'})`);

          // A CSV currency column is one source of currency information. Some
          // execution formats, notably TradingView forex order history, encode
          // the P&L currency in the symbol instead (EURJPY -> JPY). That
          // conversion is required for correct P&L and is not a tier feature.
          const hasRequiredTradeCurrency = trades.some(trade =>
            trade.currencyConversionRequired &&
            (trade.originalCurrency || trade.original_currency)
          );
          if ((context.hasCurrencyColumn && context.currencyRecords) || hasRequiredTradeCurrency) {
            logger.logImport('[CURRENCY] Applying currency conversion to parsed trades');

            // Build a map of currency values from the original CSV records
            const currencyMap = new Map();
            const currencyFieldPatterns = ['currency', 'curr', 'ccy', 'currency_code', 'currencycode'];

            (context.currencyRecords || []).forEach((record, index) => {
              for (const fieldName of Object.keys(record)) {
                const lowerFieldName = fieldName.toLowerCase().trim();

                if (currencyFieldPatterns.some(pattern => lowerFieldName.includes(pattern))) {
                  const value = record[fieldName];
                  if (value && value.toString().trim() !== '') {
                    const currencyValue = value.toString().toUpperCase().trim();
                    currencyMap.set(index, currencyValue);
                    break;
                  }
                }
              }
            });

            // Convert each trade
            const convertedTrades = [];
            for (let i = 0; i < trades.length; i++) {
              const trade = trades[i];
              const inferredCurrency = trade.currencyConversionRequired
                ? (trade.originalCurrency || trade.original_currency)
                : null;
              const currency = inferredCurrency || currencyMap.get(i) || 'USD';

              if (currency && currency !== 'USD') {
                try {
                  // Forex P&L becomes real on the exit, so cross-currency P&L
                  // uses that day's rate. Explicit CSV currencies retain the
                  // established trade-date behavior.
                  const conversionDate = inferredCurrency
                    ? (trade.exitTime?.split('T')[0] || trade.tradeDate || trade.entryTime?.split('T')[0])
                    : (trade.tradeDate || trade.entryTime?.split('T')[0]);
                  const convertedTrade = await currencyConverter.convertTradeToUSD(trade, currency, conversionDate);
                  convertedTrades.push(convertedTrade);
                  logger.logImport(`[CURRENCY] Converted trade ${i + 1}: ${currency} to USD (rate: ${convertedTrade.exchangeRate})`);
                } catch (error) {
                  logger.logImport(`[CURRENCY] Failed to convert trade ${i + 1}: ${error.message}`);
                  // Keep original trade if conversion fails
                  convertedTrades.push(trade);
                }
              } else {
                convertedTrades.push(trade);
              }
            }

            trades = convertedTrades;
            logger.logImport(`[CURRENCY] Completed currency conversion for ${trades.length} trades`);
          }

          // Apply named account fee profiles first, with the legacy broker fee
          // table retained as a fallback for accounts without a profile.
          // Supports per-instrument fees with fallback to broker-wide default
          // When broker is 'auto', we need to look up fees per-trade based on each trade's detected broker
          try {
            const { brokersToLookup, expandedBrokersToLookup } = getBrokerLookupNames(broker, trades);

            const accountIdentifiersForFees = [...new Set(
              trades
                .map(trade => trade.accountIdentifier || trade.account_identifier)
                .filter(Boolean)
                .map(identifier => String(identifier).trim())
            )];
            let feeProfileConfig = { assignments: [], feeRows: [] };
            try {
              feeProfileConfig = await FeeProfileService.getImportFeeConfiguration(fileUserId, accountIdentifiersForFees);
            } catch (profileError) {
              logger.logWarn(`[BROKER FEES] Fee profiles unavailable; using legacy broker settings: ${profileError.message}`);
            }

            const feeSummary = {
              unknownAccounts: new Map(),
              knownZeroAccounts: new Set()
            };

            logger.logImport(`[BROKER FEES] Looking up fees for brokers: ${expandedBrokersToLookup.join(', ')}`);

            // Fetch fee settings for all relevant brokers (case-insensitive match)
            // Use expandedBrokersToLookup to also find settings saved under old/misspelled names
            const brokerFeeQuery = `
              SELECT broker, instrument, commission_per_contract, commission_per_side, exchange_fee_per_contract,
                     nfa_fee_per_contract, clearing_fee_per_contract, platform_fee_per_contract
              FROM broker_fee_settings
              WHERE user_id = $1 AND LOWER(broker) = ANY($2)
              ORDER BY broker, instrument DESC
            `;
            const brokerFeeResult = await db.query(brokerFeeQuery, [fileUserId, expandedBrokersToLookup]);

            if (trades.length > 0) {
              trades = applyBrokerFeeSettingsToTrades({
                trades,
                broker,
                feeRows: brokerFeeResult.rows,
                feeProfileRows: feeProfileConfig.feeRows,
                feeProfileAssignments: feeProfileConfig.assignments,
                feeSummary,
                logger
              });

              logger.logImport(`[BROKER FEES] Completed fee application for ${trades.length} trades`);
            } else {
              logger.logImport(`[BROKER FEES] No fee settings found for broker(s): ${brokersToLookup.join(', ')}`);
            }

            const unknownFeeAccounts = [...feeSummary.unknownAccounts.values()];
            if (unknownFeeAccounts.length > 0) {
              const accountLabels = unknownFeeAccounts.map(item => item.account_identifier || 'trades without an account');
              const accountSummary = accountLabels.length > 3
                ? `${accountLabels.slice(0, 3).join(', ')} and ${accountLabels.length - 3} more`
                : accountLabels.join(', ');
              const feeWarning = `Fees unknown for ${accountSummary}. These trades were imported with $0 configured fees; assign a fee profile in Settings before your next import.`;
              if (!parseDiagnostics) {
                parseDiagnostics = {
                  totalRows: trades.length,
                  parsedRows: trades.length,
                  skippedRows: 0,
                  invalidRows: 0,
                  skippedReasons: [],
                  warnings: []
                };
              }
              parseDiagnostics.warnings = [...(parseDiagnostics.warnings || []), feeWarning];
              parseDiagnostics.fee_status = {
                status: 'unknown',
                unknown_accounts: unknownFeeAccounts,
                known_zero_accounts: [...feeSummary.knownZeroAccounts]
              };
              logger.logWarn(`[BROKER FEES] ${feeWarning}`);
            }
          } catch (feeError) {
            logger.logWarn(`[BROKER FEES] Error applying broker fees: ${feeError.message}`);
            // Continue without applying fees
          }

          let imported = parseResult.ibkr_reconciliation?.updated || 0;
          let failed = 0;
          let duplicates = parseResult.ibkr_reconciliation?.duplicates || 0;
          const failedTrades = [];
          // Warnings that concern one trade, linked to the stored row so the
          // results modal can take the user straight to it.
          const tradeWarnings = [];
          const recordTradeWarnings = (tradeId, tradeData) => {
            if (!tradeId || !Array.isArray(tradeData?.importWarnings)) return;
            for (const warning of tradeData.importWarnings) {
              tradeWarnings.push({
                tradeId,
                symbol: tradeData.symbol,
                side: tradeData.side,
                quantity: tradeData.quantity,
                entryTime: tradeData.entryTime,
                ...warning
              });
            }
          };


          // Check for existing trades to avoid duplicates
          // Scope to selected account so the same trade can exist in different accounts
          // Include executions data to check for exact execution timestamp matches
          // Include instrument_type and conid to distinguish stock trades from options on same underlying
          const existingTradesParams = [req.user.id];
          let existingTradesQuery = `
            SELECT id, symbol, entry_time, entry_price, exit_price, pnl, quantity, side, executions,
                   instrument_type, conid, account_identifier
            FROM trades
            WHERE ${realTradeSql()} AND user_id = $1
          `;

          // Get date range from trades
          const tradeDates = trades.map(t => new Date(t.tradeDate)).filter(d => !isNaN(d));
          const minDate = tradeDates.length > 0 ? new Date(Math.min(...tradeDates)) : new Date();
          const maxDate = tradeDates.length > 0 ? new Date(Math.max(...tradeDates)) : new Date();

          existingTradesParams.push(minDate.toISOString().split('T')[0], maxDate.toISOString().split('T')[0]);
          existingTradesQuery += ` AND trade_date >= $2 AND trade_date <= $3`;

          const existingTradesAccountScope = buildImportAccountScope(accountMode, selectedAccountId, 4);
          existingTradesQuery += existingTradesAccountScope.clause;
          existingTradesParams.push(...existingTradesAccountScope.params);

          const existingTrades = await db.query(existingTradesQuery, existingTradesParams);

          logger.logImport(`Found ${existingTrades.rows.length} existing trades in date range${selectedAccountId ? ` for account ${selectedAccountId}` : ''}`);

          // Pre-process existing trades ONCE into a lookup index (executions
          // parsed a single time per row) so duplicate detection is
          // O(new + existing) instead of O(new x existing).
          const existingTradeIndex = buildExistingTradeIndex(existingTrades.rows);

          logger.logImport(`Processing ${trades.length} trades for import...`);

          // Progress updates are throttled (every 25 rows or 2s) and run on the
          // normal pool: the frontend polls import status, so progress must
          // stay visible during the loop instead of an UPDATE per row.
          const PROGRESS_ROW_INTERVAL = 25;
          const PROGRESS_TIME_INTERVAL_MS = 2000;
          let processedRows = 0;
          let lastProgressUpdateAt = Date.now();
          const maybeUpdateImportProgress = async () => {
            if (processedRows % PROGRESS_ROW_INTERVAL !== 0 && (Date.now() - lastProgressUpdateAt) < PROGRESS_TIME_INTERVAL_MS) {
              return;
            }
            lastProgressUpdateAt = Date.now();
            try {
              await db.query(`
                UPDATE import_logs
                SET trades_imported = $1
                WHERE id = $2
              `, [imported, importId]);
            } catch (progressError) {
              logger.logWarn(`Failed to update import progress: ${progressError.message}`);
            }
          };

          // Rows are inserted/updated one at a time in autocommit (Trade.create
          // must not hold a shared transaction open across its default
          // stop-loss market-data lookups). A per-row try/catch keeps one bad
          // row from failing the rest of the import.
          for (const tradeData of trades) {
            processedRows++;
            try {
              // Skip duplicate detection for trades that are updates to existing
              // positions (isUpdate/existingTradeId set by the parser).
              if (tradeData.isUpdate && tradeData.existingTradeId) {
                logger.logImport(`Processing update for existing trade ${tradeData.existingTradeId}: ${tradeData.symbol}`);
              } else {
                // Duplicate detection via the pre-built index. Matching semantics
                // live in utils/importDuplicateDetection.js (unit tested for
                // equivalence with the previous inline predicate).
                const dupResult = classifyImportTrade(tradeData, existingTradeIndex, logger);

                if (dupResult.is_duplicate) {
                  const instrumentType = tradeData.instrumentType || tradeData.instrument_type || 'stock';
                  logger.logImport(`Skipping duplicate trade: ${tradeData.symbol} ${instrumentType} ${tradeData.side} ${tradeData.quantity} at $${tradeData.entryPrice} (${new Date(tradeData.entryTime).toISOString()})`);
                  duplicates++;
                  await maybeUpdateImportProgress();
                  continue;
                }

                if (dupResult.update_target) {
                  // The new trade has MORE executions than the stored one
                  // (additional partial closes) - handle as an update.
                  tradeData.isUpdate = true;
                  tradeData.existingTradeId = dupResult.update_target.id;
                  tradeData.existingExecutions = dupResult.update_target.executions;
                }
              }

              if (imported % 50 === 0) {
                logger.logImport(`Importing trade ${imported + 1}: ${tradeData.symbol} ${tradeData.side} ${tradeData.quantity} at ${tradeData.entryPrice}`);
              }

              // Handle updates to existing positions vs creating new trades
              if (tradeData.isUpdate && tradeData.existingTradeId) {
                logger.logImport(`Updating existing trade ${tradeData.existingTradeId}: ${tradeData.symbol} closed with P/L: $${tradeData.pnl}`);

                // Filter out non-database fields and calculated fields before updating
                // The Trade.update method will recalculate pnl and pnlPercent automatically
                // IMPORTANT: Preserve executions when updating existing trades
                const {
                  totalQuantity, entryValue, exitValue, isExistingPosition,
                  existingTradeId, isUpdate, executionData, totalFees, totalFeesForSymbol,
                  totalCommission, realizedPnl,
                  pnl, pnlPercent, profitLoss, newExecutionsAdded,
                  groupedTrades, originalNotes, existingExecutions,
                  ...cleanTradeData
                } = tradeData;

                // Keep executions for database update (use 'executions' not 'executionData')
                // Trade.update expects 'executions' which it will merge with existing executions
                if (tradeData.executions) {
                  cleanTradeData.executions = tradeData.executions;
                } else if (executionData) {
                  cleanTradeData.executions = executionData;
                }

                // Omitting imported notes must not erase notes the user has
                // already written on an existing trade.
                if (!includeImportedNotes || ['ibkr', 'captrader'].includes(tradeData.broker)) {
                  delete cleanTradeData.notes;
                }

                await Trade.update(tradeData.existingTradeId, req.user.id, cleanTradeData, { skipAchievements: true, skipApiCalls: true, skipOptionGrouping: true });
                recordTradeWarnings(tradeData.existingTradeId, tradeData);
              } else {
                // Add import ID to track which import this trade came from
                tradeData.importId = importId;
                if (defaultImportStrategy) {
                  tradeData.strategy = defaultImportStrategy;
                }
                if (!includeImportedNotes) {
                  tradeData.notes = '';
                }
                const createdTrade = await Trade.create(req.user.id, tradeData, {
                  skipAchievements: true,
                  skipApiCalls: true,
                  skipOptionGrouping: true,
                  skipStrategyClassification: leaveImportedStrategyBlank
                });
                recordTradeWarnings(createdTrade?.id, tradeData);
              }
              imported++;
            } catch (error) {
              logger.logError(
                `Failed to import trade (symbol=${tradeData?.symbol || 'unknown'}, date=${tradeData?.tradeDate || 'unknown'}, qty=${tradeData?.quantity || 'unknown'}): ${error.message}`
              );
              logger.logError(`Error stack: ${error.stack}`);
              if (isServerFailure(error, 'row')) rowServerFailure = true;
              failed++;
              failedTrades.push({
                trade: tradeData,
                error: error.message
              });
            }
            await maybeUpdateImportProgress();
          }

          logger.logImport(`Import completed: ${imported} imported, ${failed} failed, ${duplicates} duplicates skipped`);

          // Schedule background CUSIP resolution if there are unresolved CUSIPs
          if (unresolvedCusips.length > 0) {
            logger.logImport(`Scheduling background CUSIP resolution for ${unresolvedCusips.length} CUSIPs`);
            const cusipResolver = require('../utils/cusipResolver');
            cusipResolver.scheduleResolution(fileUserId, unresolvedCusips);
          }



          // Build error_details with diagnostics information
          const errorDetails = {
            duplicates,
            manualReviewItems,
            manualReviewCount: manualReviewItems.length,
            manual_review_items: manualReviewItems,
            manual_review_count: manualReviewItems.length,
            diagnostics: parseDiagnostics ? {
              totalRows: parseDiagnostics.totalRows,
              parsedRows: parseDiagnostics.parsedRows,
              skippedRows: parseDiagnostics.skippedRows,
              expected_skipped_rows: parseDiagnostics.expected_skipped_rows || 0,
              invalidRows: parseDiagnostics.invalidRows,
              skippedReasons: parseDiagnostics.skippedReasons?.slice(0, 50) || [], // Limit to first 50 skip reasons
              warnings: parseDiagnostics.warnings || [],
              trade_warnings: tradeWarnings,
              detectedBroker: parseDiagnostics.detectedBroker,
              selectedBroker: parseDiagnostics.selectedBroker,
              headerAnalysis: parseDiagnostics.headerAnalysis,
              reason_breakdown: parseDiagnostics.reason_breakdown || [],
              manual_review_count: parseDiagnostics.manual_review_count || manualReviewItems.length,
              manual_review_items: manualReviewItems,
              user_summary: parseDiagnostics.user_summary || null,
              fee_status: parseDiagnostics.fee_status || null
            } : null
          };

          // Add failed trades if any
          if (failedTrades.length > 0) {
            errorDetails.failedTrades = failedTrades;
          }

          // Track zero_imported scenario: parser produced trades but none were actually imported
          // Excludes: empty CSV (trades.length === 0), all duplicates (duplicates === trades.length)
          if (imported === 0 && trades.length > 0 && duplicates < trades.length) {
            try {
              const headerLine = getCsvHeaderLine(fileBuffer);
              const detectedBroker = detectBrokerFormat(fileBuffer);
              const sampleData = getCsvSampleRows(fileBuffer);
              await db.query(`
                INSERT INTO unknown_csv_headers (user_id, header_line, broker_attempted, outcome, file_name, detected_broker, selected_broker, row_count, trades_parsed, diagnostics_json, sample_data)
                VALUES ($1, $2, $3, 'zero_imported', $4, $5, $6, $7, $8, $9, $10)
              `, [
                fileUserId,
                headerLine?.substring(0, 10000),
                broker,
                fileName,
                detectedBroker,
                broker,
                parseDiagnostics?.totalRows || trades.length,
                trades.length,
                JSON.stringify({
                  ...(parseDiagnostics || {}),
                  imported,
                  failed,
                  duplicates,
                  failedTrades: failedTrades.slice(0, 20)
                }),
                sampleData?.substring(0, 10000) || null
              ]);
              logger.logWarn(`[CSV] Recorded zero_imported scenario: ${trades.length} trades parsed, 0 imported (${duplicates} duplicates, ${failed} failed)`);
            } catch (recordErr) {
              logger.logWarn(`[CSV] Failed to record zero_imported: ${recordErr.message}`);
            }
          }

          await db.query(`
            UPDATE import_logs
            SET status = 'completed', trades_imported = $1, trades_failed = $2, completed_at = CURRENT_TIMESTAMP, error_details = $4
            WHERE id = $3
          `, [imported, failed, importId, errorDetails]);
          clearTimeout(importTimeout);
          stage = 'completed';
          if (rowServerFailure) await notifyFailure();
          else await require('../services/inAppEvents').importResult(fileUserId, importId, {
            imported, failed, review: manualReviewItems.length
          });

          publishInBackground('import.completed', {
            importId,
            status: 'completed',
            broker,
            fileName,
            imported,
            failed,
            duplicates
          }, { source: 'app.import', userId: fileUserId });

          // The user's own trades are in: drop any sample trades so example
          // stock trades never sit beside them. Best-effort and never throws.
          if (imported > 0) {
            const SampleDataService = require('../services/sampleDataService');
            await SampleDataService.removeAfterRealImport(fileUserId, { source: 'csv_import' });
          }

          if (imported > 0) {
            await OptionStrategyGroupingService.rebuildUserGroupsSafe(fileUserId, 'CSV import');
          }

          // Invalidate analytics cache after successful import so counts/P&L update immediately
          try {
            await AnalyticsCache.invalidate(fileUserId);
            console.log('[SUCCESS] Analytics cache invalidated after import completion');
          } catch (cacheError) {
            console.warn('[WARNING] Failed to invalidate analytics cache:', cacheError.message);
          }
          

          // Check achievements and trigger leaderboard updates after import
          try {
            console.log('[ACHIEVEMENT] Checking achievements after import for user', fileUserId);
            const AchievementService = require('../services/achievementService');
            const newAchievements = await AchievementService.checkAndAwardAchievements(fileUserId);
            console.log(`[ACHIEVEMENT] Post-import achievements awarded: ${newAchievements.length}`);
          } catch (achievementError) {
            console.warn('[WARNING] Failed to check/award achievements after import:', achievementError.message);
          }

          // Background categorization of new symbols
          try {
            console.log('[PROCESS] Starting background symbol categorization after import...');
            // Run categorization in background without blocking the response
            symbolCategories.categorizeNewSymbols(fileUserId).then(result => {
              console.log(`[SUCCESS] Background categorization complete: ${result.processed} of ${result.total} symbols categorized`);
            }).catch(error => {
              console.warn('[WARNING] Background symbol categorization failed:', error.message);
            });
          } catch (error) {
            console.warn('[WARNING] Failed to start background symbol categorization:', error.message);
          }

          // Queue MAE/MFE + post-exit calculation for imported trades (Pro
          // only) via the durable, rate-limited mae_recalc job. The job is
          // scoped to this import and re-enqueues itself until the batch is
          // done, so it survives restarts (the old in-process loop lost all
          // remaining work when the server restarted mid-import).
          try {
            if (imported > 0) {
              const tier = await TierService.getUserTier(fileUserId);
              if (tier === 'pro') {
                const jobQueue = require('../utils/jobQueue');
                const jobId = await jobQueue.enqueueMAERecalc(fileUserId, { importId, includePostExit: true });
                console.log(`[MAE/MFE] Queued mae_recalc job ${jobId} for import ${importId} (${imported} trades)`);
              }
            }
          } catch (maeError) {
            console.warn('[WARNING] Failed to queue MAE/MFE calculation:', maeError.message);
          }

          // Background news enrichment for imported trades
          try {
            if (imported > 0) {
              console.log(`[PROCESS] Scheduling background news enrichment for ${imported} imported trades...`);
              const jobQueue = require('../utils/jobQueue');
              await jobQueue.addJob('news_enrichment', {
                userId: fileUserId,
                importId: importId,
                tradeCount: imported
              });
              console.log('[SUCCESS] News enrichment job queued');
            }
          } catch (error) {
            console.warn('[WARNING] Failed to queue news enrichment job:', error.message);
          }
        } catch (error) {
          clearTimeout(importTimeout);
          if (stage === 'completed') {
            logger.logError(`Post-import processing failed: ${error.message}`);
            return;
          }
          if (rowServerFailure || isServerFailure(error, stage)) await notifyFailure();

          const headerLine = getCsvHeaderLine(fileBuffer);
          if (headerLine) {
            try {
              // Attempt to detect broker even though parsing failed
              const detectedBroker = detectBrokerFormat(fileBuffer);
              const sampleData = getCsvSampleRows(fileBuffer);
              await db.query(`
                INSERT INTO unknown_csv_headers (user_id, header_line, broker_attempted, outcome, file_name, detected_broker, selected_broker, diagnostics_json, sample_data)
                VALUES ($1, $2, $3, 'parse_failed', $4, $5, $6, $7, $8)
              `, [
                fileUserId,
                headerLine.substring(0, 10000),
                broker,
                fileName,
                detectedBroker,
                broker,
                JSON.stringify(stripNullCharacters({ error: error.message })),
                sampleData?.substring(0, 10000) || null
              ]);
            } catch (recordErr) {
              logger.logWarn(`[CSV] Failed to record unknown headers on parse error: ${recordErr.message}`);
            }
          }

          logger.logError(`Import process failed: ${error.message}`);
          await db.query(`
            UPDATE import_logs
            SET status = 'failed', error_details = $1, completed_at = CURRENT_TIMESTAMP
            WHERE id = $2
          `, [stripNullCharacters({ error: error.message, stack: error.stack }), importId]).catch(err => {
            logger.logError(`Could not record import failure: ${err.message}`);
          });

          publishInBackground('import.completed', {
            importId,
            status: 'failed',
            broker,
            fileName,
            error: error.message
          }, { source: 'app.import', userId: fileUserId });
        }
      });

      res.status(202).json({ 
        message: 'Import started',
        importId,
        importLog: importLog.rows[0]
      });
    } catch (error) {
      if (isServerFailure(error, stage)) await notifyFailure();
      next(error);
    }
  },

  async getImportStatus(req, res, next) {
    try {
      const query = `
        SELECT current_import.*,
          CASE WHEN current_import.status = 'completed' AND current_import.trades_imported > 0 THEN
            current_import.id = (
              SELECT first_import.id FROM import_logs first_import
              WHERE first_import.user_id = current_import.user_id
                AND first_import.status = 'completed' AND first_import.trades_imported > 0
              ORDER BY first_import.completed_at ASC NULLS LAST, first_import.created_at ASC, first_import.id ASC
              LIMIT 1
            )
            ELSE false
          END AS is_first_successful_import
        FROM import_logs current_import
        WHERE current_import.id = $1 AND current_import.user_id = $2
      `;

      const result = await db.query(query, [req.params.importId, req.user.id]);
      
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Import not found' });
      }

      res.json({ importLog: result.rows[0] });
    } catch (error) {
      next(error);
    }
  },

  async resolveManualReviewTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const decisions = req.body?.decisions || [];
      const result = await AmbiguousTradeReviewService.applyManualReviewDecisions(userId, decisions);
      if (req.body.importId && decisions.length && !result.failed) {
        await require('../services/inAppEvents').resolve(userId, 'import_review', req.body.importId);
      }

      res.json({
        success: true,
        ...result
      });
    } catch (error) {
      next(error);
    }
  },

  async getImportHistory(req, res, next) {
    try {
      const query = `
        SELECT * FROM import_logs
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 20
      `;

      const result = await db.query(query, [req.user.id]);
      
      res.json({ imports: result.rows });
    } catch (error) {
      next(error);
    }
  },

  async getCusipResolutionStatus(req, res, next) {
    try {
      const cusipResolver = require('../utils/cusipResolver');
      const status = cusipResolver.getStatus();
      
      res.json({ cusipResolution: status });
    } catch (error) {
      next(error);
    }
  },

  async getOpenPositionsWithQuotes(req, res, next) {
    const requestStartedAt = Date.now();
    try {
      console.log('getOpenPositionsWithQuotes called for user:', req.user.id);
      const alpacaMarketData = require('../utils/alpacaMarketData');
      const { accounts, skipQuotes } = req.query;
      const accountFilters = accounts ? ensureString(accounts).split(',') : undefined;
      
      // Check if Finnhub is configured
      if (!finnhub.isConfigured()) {
        console.log('Finnhub not configured, proceeding without quotes');
      }

      // Get open trades
      console.log('Fetching open trades...');
      const openTrades = await timeAsyncOperation('openPositions.loadOpenTrades', () => Trade.findOpenPositionsByUser(req.user.id, {
        limit: 200,
        accounts: accountFilters
      }));

      console.log(`Found ${openTrades.length} open trades`);

      if (openTrades.length === 0) {
        console.log('[PERF] getOpenPositionsWithQuotes total time:', Date.now() - requestStartedAt, 'ms');
        return res.json({
          positions: [],
          quotesAvailable: 0,
          totalPositions: 0,
          quotePending: false,
          quoteFetchedAt: null
        });
      }

      // Parse executions JSON for each trade
      openTrades.forEach(trade => {
        if (trade.executions) {
          try {
            trade.executions = typeof trade.executions === 'string'
              ? JSON.parse(trade.executions)
              : trade.executions;
          } catch (error) {
            console.warn(`Failed to parse executions for trade ${trade.id}:`, error.message);
            trade.executions = [];
          }
        }
      });

      // Grouping, key normalization, metadata enrichment, and the heal-merge
      // for legacy split positions live in utils/openPositionGrouping.js
      // (issue #339) so the logic is unit-testable. Every surviving position
      // carries a stable position_key.
      const positionMap = groupTradesIntoPositions(openTrades);

      // If skipQuotes is requested, return positions immediately without Finnhub calls
      if (skipQuotes === 'true') {
        const positions = Object.values(positionMap).map(position => {
          if (position.instrumentType === 'option') {
            return { ...position, currentPrice: null, currentValue: null, unrealizedPnL: null, unrealizedPnLPercent: null, requires_manual_price: true, quotePending: true };
          }
          return { ...position, currentPrice: null, currentValue: null, unrealizedPnL: null, unrealizedPnLPercent: null, quotePending: true };
        });
        console.log('[PERF] getOpenPositionsWithQuotes total time:', Date.now() - requestStartedAt, 'ms');
        return res.json({
          positions,
          quotesAvailable: 0,
          totalPositions: positions.length,
          quotePending: positions.length > 0,
          quoteFetchedAt: null
        });
      }

      // Get unique stock/futures symbols for Finnhub quotes (options use Alpaca instead)
      const stockPositions = Object.values(positionMap).filter(p => p.instrumentType !== 'option');
      const symbols = [...new Set(stockPositions.map(p => p.symbol))];
      console.log('Symbols to get quotes for:', symbols);

      // Fetch Alpaca option quotes and Finnhub stock/futures quotes in parallel
      let alpacaQuotes = {};
      let pendingOptionPositionKeys = new Set();
      let quotes = {};
      let pendingStockSymbols = new Set();
      const optionPositions = Object.values(positionMap).filter(p => p.instrumentType === 'option');

      const fetchOptionQuotesTask = async () => {
        if (optionPositions.length > 0 && alpacaMarketData.isConfigured()) {
          const positionsWithKeys = optionPositions.map(p => ({
            ...p,
            // position_key is the positionMap key, so alpacaQuotes lookups by
            // posKey stay consistent without recomputing.
            _positionKey: p.position_key
          }));

          try {
            console.log(`[ALPACA] Fetching quotes for ${optionPositions.length} option positions`);
            alpacaQuotes = await timeAsyncOperation('openPositions.alpacaQuoteFetch', () => withTimeout(
              alpacaMarketData.getOptionSnapshots(positionsWithKeys),
              OPEN_POSITIONS_ALPACA_TIMEOUT_MS,
              'Open positions Alpaca quote fetch'
            ));
            console.log(`[ALPACA] Received quotes for ${Object.keys(alpacaQuotes).length} options`);
          } catch (alpacaError) {
            if (alpacaError.code === 'ETIMEOUT') {
              pendingOptionPositionKeys = new Set(positionsWithKeys.map(position => position._positionKey));
            }
            console.error('[ALPACA] Failed to fetch option quotes:', alpacaError.message);
          }
        } else if (optionPositions.length > 0) {
          console.log('[ALPACA] Alpaca not configured, skipping option quotes');
        }
      };

      const fetchStockQuotesTask = async () => {
        if (symbols.length > 0 && finnhub.isConfigured()) {
          try {
            // Try cached prices from price_monitoring first, fallback to Finnhub for uncached
            const cacheResult = await timeAsyncOperation('openPositions.priceMonitoringCacheLookup', () => db.query(
              `SELECT symbol, current_price, previous_price, price_change, percent_change,
                      high_of_day, low_of_day, open_price
               FROM price_monitoring
               WHERE symbol = ANY($1)
                 AND last_updated > NOW() - INTERVAL '2 minutes'`,
              [symbols]
            ));

            for (const row of cacheResult.rows) {
              quotes[row.symbol] = {
                c: parseFloat(row.current_price),
                pc: parseFloat(row.previous_price) || 0,
                d: parseFloat(row.price_change) || 0,
                dp: parseFloat(row.percent_change) || 0,
                h: row.high_of_day ? parseFloat(row.high_of_day) : null,
                l: row.low_of_day ? parseFloat(row.low_of_day) : null,
                o: row.open_price ? parseFloat(row.open_price) : null
              };
            }

            const uncachedSymbols = symbols.filter(s => !quotes[s]);

            // Fallback to Finnhub for any uncached symbols
            if (uncachedSymbols.length > 0) {
              try {
                const freshQuotes = await timeAsyncOperation('openPositions.finnhubQuoteFetch', () => withTimeout(
                  finnhub.getBatchQuotes(uncachedSymbols, {
                    source: 'open_positions',
                    priority: 0,
                    userId: req.user.id,
                    maxQueueWaitMs: OPEN_POSITIONS_FINNHUB_TIMEOUT_MS
                  }),
                  OPEN_POSITIONS_FINNHUB_TIMEOUT_MS,
                  'Open positions Finnhub quote fetch'
                ));
                Object.assign(quotes, freshQuotes);
                const quoteFailures = freshQuotes?._failures || {};
                for (const [symbol, failure] of Object.entries(quoteFailures)) {
                  if (failure?.code === 'FINNHUB_SCHEDULER_TIMEOUT' || failure?.code === 'FINNHUB_SCHEDULER_SKIPPED') {
                    pendingStockSymbols.add(symbol);
                  }
                }
              } catch (quoteError) {
                if (quoteError.code === 'ETIMEOUT') {
                  pendingStockSymbols = new Set(uncachedSymbols);
                } else {
                  console.error('Failed to get stock quotes:', quoteError.message);
                }
              }
            }
          } catch (quoteError) {
            console.error('Failed to get stock quotes:', quoteError.message);
          }
        } else if (symbols.length > 0) {
          console.log('Finnhub not configured, skipping stock quotes');
        }
      };

      await Promise.all([fetchOptionQuotesTask(), fetchStockQuotesTask()]);

      // Aggregates across currencies are only meaningful once normalised, so
      // resolve the account's display currency and a rate per position. Rows
      // stay in their native currency; the UI converts only the totals.
      let accountCurrency = 'USD';
      try {
        const settings = await User.getSettings(req.user.id);
        accountCurrency = (settings?.display_currency || 'USD').toUpperCase();
      } catch (settingsError) {
        console.warn(`[CURRENCY] Could not read display currency, assuming USD: ${settingsError.message}`);
      }

      const positionCurrencies = [...new Set(
        Object.values(positionMap)
          .map(position => (position.currency || accountCurrency).toUpperCase())
          .filter(currency => currency !== accountCurrency)
      )];

      const fxRates = { [accountCurrency]: 1 };
      if (positionCurrencies.length > 0) {
        await Promise.all(positionCurrencies.map(async (currency) => {
          try {
            fxRates[currency] = await currencyConverter.getForexRate(currency, accountCurrency);
          } catch (rateError) {
            // No rate means the UI must not fabricate a converted total.
            console.warn(`[CURRENCY] No ${currency}/${accountCurrency} rate: ${rateError.message}`);
            fxRates[currency] = null;
          }
        }));
      }

      // Anything the configured provider could not price falls to Yahoo, which
      // needs no key and covers the non-US listings Finnhub's free tier
      // refuses. Without this a European position shows no price at all.
      //
      // A converted quote belongs to a position, not a symbol: two positions on
      // one symbol can be booked in different currencies.
      const convertedQuotesByPosition = {};

      // Self-hosted only, matching the gate the chart fallbacks already use: a
      // hosted instance must never reach this provider.
      const billingEnabled = await TierService.isBillingEnabled(req.headers.host);
      const unquotedSymbols = billingEnabled
        ? []
        : symbols.filter(symbol => !quotes[symbol] && !pendingStockSymbols.has(symbol));
      if (unquotedSymbols.length > 0 && yahooFinance.isEnabled()) {
        // A quote arrives in the instrument's own currency, which is NOT
        // necessarily the currency the position is booked in: a broker may book
        // a EUR-quoted listing in USD. Comparing those directly invents P&L,
        // so convert first.
        // One raw quote per symbol, converted once PER POSITION. Positions are
        // split by stored currency, so the same symbol can appear twice with
        // different targets; keying the converted quote by symbol would give
        // both positions whichever conversion ran last.
        const unquoted = new Set(unquotedSymbols);
        const rawQuotes = new Map();
        await Promise.all(
          unquotedSymbols.map(async (symbol) => {
            const quote = await yahooFinance.getQuote(symbol).catch(() => null);
            if (quote) rawQuotes.set(symbol, quote);
          })
        );

        await Promise.all(
          Object.entries(positionMap).map(async ([posKey, position]) => {
            if (!unquoted.has(position.symbol)) return;
            const quote = rawQuotes.get(position.symbol);
            if (!quote) return;

            // A position with no established currency has no target to convert
            // into; assuming the account's would invent the comparison this
            // exists to prevent.
            const target = position.currency ? String(position.currency).toUpperCase() : null;
            if (!target) return;

            try {
              convertedQuotesByPosition[posKey] = await convertQuoteCurrency(quote, target);
            } catch (conversionError) {
              // Never show a number we cannot state the currency of.
              console.warn(`[QUOTES] Dropping ${position.symbol} quote: cannot convert ${quote.currency} to ${target}: ${conversionError.message}`);
            }
          })
        );
      }

      // Enhance positions with real-time data
      const enhancedPositions = Object.entries(positionMap).map(([posKey, position]) => {
        // Options: use Alpaca quotes keyed by position key
        if (position.instrumentType === 'option') {
          const alpacaQuote = alpacaQuotes[posKey];
          if (alpacaQuote && alpacaQuote.price > 0) {
            const currentPrice = alpacaQuote.price;
            const valueMultiplier = position.contractSize || 100;
            const currentValue = currentPrice * position.totalQuantity * valueMultiplier;
            const unrealizedPnL = position.side === 'short'
              ? position.totalCost - currentValue
              : currentValue - position.totalCost;
            const unrealizedPnLPercent = position.totalCost > 0
              ? (unrealizedPnL / position.totalCost) * 100
              : 0;
            return {
              ...position,
              currentPrice,
              currentValue,
              unrealizedPnL,
              unrealizedPnLPercent,
              quoteSource: 'alpaca',
              bid: alpacaQuote.bid,
              ask: alpacaQuote.ask,
              quoteTime: new Date().toISOString()
            };
          }
          // No Alpaca quote available - fall back to manual price
          return {
            ...position,
            currentPrice: null,
            currentValue: null,
            unrealizedPnL: null,
            unrealizedPnLPercent: null,
            requires_manual_price: true,
            quotePending: pendingOptionPositionKeys.has(posKey)
          };
        }

        const quote = convertedQuotesByPosition[posKey] || quotes[position.symbol];

        if (quote) {
          const currentPrice = quote.c; // Current price
          // Account for multiplier in current value calculation
          let valueMultiplier;
          if (position.instrumentType === 'future') {
            valueMultiplier = position.pointValue || 1;
          } else {
            valueMultiplier = 1;
          }
          const currentValue = currentPrice * position.totalQuantity * valueMultiplier;
          // For short positions, profit is made when price goes down
          const unrealizedPnL = position.side === 'short'
            ? position.totalCost - currentValue
            : currentValue - position.totalCost;
          const unrealizedPnLPercent = (unrealizedPnL / position.totalCost) * 100;

          return {
            ...position,
            currentPrice,
            currentValue,
            unrealizedPnL,
            unrealizedPnLPercent,
            dayChange: quote.d,
            dayChangePercent: quote.dp,
            high: quote.h,
            low: quote.l,
            open: quote.o,
            previousClose: quote.pc,
            quoteTime: new Date().toISOString()
          };
        } else {
          return {
            ...position,
            currentPrice: null,
            currentValue: null,
            unrealizedPnL: null,
            unrealizedPnLPercent: null,
            quotePending: pendingStockSymbols.has(position.symbol),
            error: pendingStockSymbols.has(position.symbol) ? null : `No quote available for ${position.symbol}`
          };
        }
      });

      // Sort by unrealized P&L (biggest gains/losses first)
      enhancedPositions.sort((a, b) => {
        if (a.unrealizedPnL === null) return 1;
        if (b.unrealizedPnL === null) return -1;
        return Math.abs(b.unrealizedPnL) - Math.abs(a.unrealizedPnL);
      });

      const quotePending = pendingStockSymbols.size > 0 || pendingOptionPositionKeys.size > 0;

      console.log('[PERF] getOpenPositionsWithQuotes total time:', Date.now() - requestStartedAt, 'ms');

      // fx_rate converts this position's own currency into the account's. null
      // means no usable rate, which the UI must surface rather than quietly
      // dropping the position from a total or counting it at zero. A position
      // with no established currency never gets a rate.
      const usableRate = (value) => {
        const rate = Number(value);
        return Number.isFinite(rate) && rate > 0 ? rate : null;
      };
      const normalisedPositions = enhancedPositions.map(position => {
        const currency = position.currency ? String(position.currency).toUpperCase() : null;
        return {
          ...position,
          currency,
          account_currency: accountCurrency,
          fx_rate: currency ? usableRate(fxRates[currency]) : null
        };
      });

      res.json({
        positions: normalisedPositions,
        account_currency: accountCurrency,
        // Fallback quotes are keyed per position rather than per symbol, so they
        // have to be counted alongside the provider's own.
        quotesAvailable: Object.keys(quotes).length
          + Object.keys(alpacaQuotes).length
          + Object.keys(convertedQuotesByPosition).length,
        totalPositions: normalisedPositions.length,
        quotePending,
        quoteFetchedAt: new Date().toISOString()
      });

    } catch (error) {
      console.log('[PERF] getOpenPositionsWithQuotes total time before error:', Date.now() - requestStartedAt, 'ms');
      console.error('Failed to get open positions:', error);
      next(error);
    }
  },

  // 52-week high/low per symbol for the open positions range view. Kept off
  // the polled quotes endpoint: the values move once a day (getBasicFinancials
  // caches them for 24h) and only users who open the range view pay for them.
  async getOpenPositionRanges(req, res, next) {
    try {
      const symbols = [...new Set(
        ensureString(req.query.symbols || '')
          .split(',')
          .map(symbol => symbol.trim().toUpperCase())
          .filter(symbol => /^[A-Z0-9.\-]{1,20}$/.test(symbol))
      )].slice(0, 50);

      const ranges = {};
      if (symbols.length === 0 || !finnhub.isConfigured()) {
        return res.json({ ranges });
      }

      const finite = (value) => {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : null;
      };

      await Promise.all(symbols.map(async (symbol) => {
        try {
          const data = await withTimeout(
            finnhub.getBasicFinancials(symbol, {
              source: 'open_positions_ranges',
              priority: 0,
              background: false,
              userId: req.user.id,
              maxQueueWaitMs: OPEN_POSITIONS_RANGE_TIMEOUT_MS
            }),
            OPEN_POSITIONS_RANGE_TIMEOUT_MS,
            'Open positions 52-week range fetch'
          );
          const week_52_high = finite(data?.metric?.['52WeekHigh']);
          const week_52_low = finite(data?.metric?.['52WeekLow']);
          ranges[symbol] = week_52_high && week_52_low && week_52_high > week_52_low
            ? { week_52_high, week_52_low }
            : null;
        } catch (rangeError) {
          console.warn(`[RANGES] No 52-week range for ${symbol}: ${rangeError.message}`);
          ranges[symbol] = null;
        }
      }));

      res.json({ ranges });
    } catch (error) {
      next(error);
    }
  },

  async deleteImport(req, res, next) {
    try {
      const importId = req.params.importId;
      
      // First, verify the import belongs to the user
      const importQuery = `
        SELECT * FROM import_logs
        WHERE id = $1 AND user_id = $2
      `;
      
      const importResult = await db.query(importQuery, [importId, req.user.id]);
      
      if (importResult.rows.length === 0) {
        return res.status(404).json({ error: 'Import not found' });
      }

      // Find all trades from this import by using notes that contain the import ID or trade numbers
      // For Lightspeed, we can identify them by the broker and timeframe
      const importLog = importResult.rows[0];
      const importDate = importLog.created_at;

      logger.logImport(`Deleting import ${importId} for user ${req.user.id}`);

      // Delete trades using the import_id foreign key (CASCADE will handle this automatically)
      // But we'll explicitly delete to count the trades removed
      const deleteTradesQuery = `
        DELETE FROM trades
        WHERE user_id = $1 AND import_id = $2
        RETURNING id
      `;

      const deletedTrades = await db.query(deleteTradesQuery, [
        req.user.id,
        importId
      ]);

      // Delete the import log (CASCADE will delete any remaining trades if any)
      await db.query(`DELETE FROM import_logs WHERE id = $1`, [importId]);

      if (deletedTrades.rows.length > 0) {
        await OptionStrategyGroupingService.rebuildUserGroupsSafe(req.user.id, 'import deletion');
      }

      // Invalidate analytics cache for this user so totals recalculate
      await AnalyticsCache.invalidate(req.user.id);


      logger.logImport(`Deleted ${deletedTrades.rows.length} trades from import ${importId}`);

      res.json({ 
        message: 'Import and associated trades deleted successfully',
        deletedTrades: deletedTrades.rows.length
      });
    } catch (error) {
      logger.logError(`Failed to delete import: ${error.message}`);
      next(error);
    }
  },

  async bulkDeleteImports(req, res, next) {
    try {
      const { importIds } = req.body;

      if (!Array.isArray(importIds) || importIds.length === 0) {
        return res.status(400).json({ error: 'importIds must be a non-empty array' });
      }

      if (importIds.length > 50) {
        return res.status(400).json({ error: 'Cannot delete more than 50 imports at once' });
      }

      // Validate UUID import log IDs
      const safeImportIds = importIds
        .map(id => String(id || '').trim())
        .filter(isUuid);
      if (safeImportIds.length === 0) {
        return res.status(400).json({ error: 'No valid import IDs provided' });
      }

      // Verify all imports belong to the user
      const placeholders = safeImportIds.map((_, i) => `$${i + 2}`).join(',');
      const verifyQuery = `
        SELECT id FROM import_logs
        WHERE user_id = $1 AND id IN (${placeholders})
      `;
      const verifyResult = await db.query(verifyQuery, [req.user.id, ...safeImportIds]);

      const validIds = verifyResult.rows.map(r => r.id);
      if (validIds.length === 0) {
        return res.status(404).json({ error: 'No valid imports found' });
      }

      logger.logImport(`Bulk deleting ${validIds.length} imports for user ${req.user.id}`);

      // Delete trades for all valid imports
      const tradePlaceholders = validIds.map((_, i) => `$${i + 2}`).join(',');
      const deleteTradesQuery = `
        DELETE FROM trades
        WHERE user_id = $1 AND import_id IN (${tradePlaceholders})
        RETURNING id
      `;
      const deletedTrades = await db.query(deleteTradesQuery, [req.user.id, ...validIds]);

      // Delete the import logs
      const importPlaceholders = validIds.map((_, i) => `$${i + 1}`).join(',');
      await db.query(`DELETE FROM import_logs WHERE id IN (${importPlaceholders})`, validIds);

      if (deletedTrades.rows.length > 0) {
        await OptionStrategyGroupingService.rebuildUserGroupsSafe(req.user.id, 'bulk import deletion');
      }

      // Invalidate caches
      await AnalyticsCache.invalidate(req.user.id);

      logger.logImport(`Bulk deleted ${deletedTrades.rows.length} trades from ${validIds.length} imports`);

      res.json({
        message: `${validIds.length} imports and associated trades deleted successfully`,
        deletedImports: validIds.length,
        deletedTrades: deletedTrades.rows.length
      });
    } catch (error) {
      logger.logError(`Failed to bulk delete imports: ${error.message}`);
      next(error);
    }
  },

  async getImportLogs(req, res, next) {
    try {
      const { showAll = 'false', page = 1, limit = 10 } = req.query;
      const showAllBool = showAll === 'true';
      const pageNum = parseInt(page);
      const limitNum = parseInt(limit);
      
      const result = logger.getLogFiles(showAllBool, pageNum, limitNum, {
        allowedPrefixes: ['import']
      });
      
      res.json({ 
        logFiles: result.files.map(f => ({ name: f.name })),
        pagination: result.pagination
      });
    } catch (error) {
      next(error);
    }
  },

  async getLogFile(req, res, next) {
    try {
      const filename = req.params.filename;
      const { page = 1, limit = 100, showAll = 'false', search = '' } = req.query;
      const showAllBool = showAll === 'true';
      const pageNum = parseInt(page);
      const limitNum = parseInt(limit);
      
      const result = logger.readLogFile(filename, pageNum, limitNum, showAllBool, search, {
        allowedPrefixes: ['import']
      });
      
      if (!result) {
        return res.status(404).json({ error: 'Log file not found' });
      }

      res.json({ 
        filename, 
        content: result.content,
        pagination: result.pagination
      });
    } catch (error) {
      if (error.code === 'INVALID_LOG_FILENAME') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  },

  async getAnalytics(req, res, next) {
    try {
      console.log('=== ANALYTICS ENDPOINT CALLED ===');
      console.log('Query params:', req.query);
      console.log('User ID:', req.user.id);
      console.log('Side filter specifically:', req.query.side);

      const { minHoldTime, maxHoldTime } = req.query;

      let filters = {
        ...parseTradeFilters(req.query, tradeFilterProfiles.analytics),
        includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1'
      };

      console.log('[ANALYTICS] Raw query:', req.query);
      console.log('[ANALYTICS] Parsed filters:', JSON.stringify(filters, null, 2));

      // Convert minHoldTime/maxHoldTime to holdTime range if provided
      if (minHoldTime || maxHoldTime) {
        const minTime = parseInt(minHoldTime) || 0;
        const maxTime = parseInt(maxHoldTime) || Infinity;
        const holdTimeRange = Trade.convertHoldTimeRange(minTime, maxTime);

        if (holdTimeRange) {
          filters.holdTime = holdTimeRange;
        }
      }

      // Drop Pro-only filters before keying the cache so a free user's key
      // matches the population TradeQueries actually computes.
      filters = await restrictFiltersToTier(req.user.id, filters);
      // Onboarding needs a fresh snapshot of real trades even while the normal
      // dashboard cache is still being invalidated after an import.
      if (req.query.excludeSample === 'true') {
        const analytics = await TradeQueries.getAnalytics(req.user.id, { ...filters, excludeSample: true });
        return res.json(await withPerformanceScore(req, analytics));
      }
      const cacheKey = TradeQueries.cacheKey(req.user.id, filters);

      const cached = cache.get(cacheKey);
      if (cached) {
        console.log('[CACHE] Analytics cache hit for user:', req.user.id);
        return res.json(await withPerformanceScore(req, cached));
      }

      console.log('[CACHE] Analytics cache miss for user:', req.user.id);
      // Analytics fans out to eight database queries. The dashboard, trade
      // list, calendar, and iOS client can all ask for the same aggregate at
      // once after an invalidation, so share one computation per process.
      const analytics = await coalesceInFlight(`trades_analytics:${cacheKey}`, async () => {
        const inProcess = cache.get(cacheKey);
        if (inProcess) return inProcess;

        const persistedInFlight = await AnalyticsCache.get(req.user.id, cacheKey);
        if (persistedInFlight) {
          console.log('[CACHE] Persistent analytics cache hit for user:', req.user.id);
          cache.set(cacheKey, persistedInFlight, 86400000);
          return persistedInFlight;
        }

        const computed = await TradeQueries.getAnalytics(req.user.id, filters);
        // 24h TTL — AnalyticsCache.invalidate() clears on trade mutations.
        cache.set(cacheKey, computed, 86400000);
        await AnalyticsCache.set(req.user.id, cacheKey, computed, 24 * 60);
        return computed;
      });

      res.json(await withPerformanceScore(req, analytics));
    } catch (error) {
      console.error('Analytics error:', error);
      next(error);
    }
  },

  async getPartialExitAnalytics(req, res, next) {
    try {
      console.log('[PARTIAL-EXIT] Endpoint called, query:', req.query);

      const filters = {
        ...parseTradeFilters(req.query, tradeFilterProfiles.partialExit),
        includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1'
      };

      const cacheKey = `partial_exit_analytics:user_${req.user.id}:${JSON.stringify(filters)}`;
      const cached = cache.get(cacheKey);
      if (cached) {
        console.log('[CACHE] Partial exit analytics cache hit');
        return res.json(await convertForDisplay(req, cached));
      }

      const analytics = await Trade.getPartialExitAnalytics(req.user.id, filters);
      cache.set(cacheKey, analytics, 86400000);

      res.json(await convertForDisplay(req, analytics));
    } catch (error) {
      console.error('[ERROR] Partial exit analytics error:', error);
      next(error);
    }
  },

  /**
   * First diagnosis after an import (biggest net leak or strongest edge).
   * GET /api/trades/import-insight?importId=<uuid>
   */
  async getImportInsight(req, res, next) {
    try {
      const ImportInsightService = require('../services/importInsightService');
      const rawImportId = typeof req.query.importId === 'string' ? req.query.importId.trim() : '';
      let importId = null;
      if (rawImportId) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawImportId)) {
          return res.status(400).json({ error: 'Invalid importId format' });
        }
        importId = rawImportId;
      }
      const result = await ImportInsightService.getImportInsight(req.user.id, { importId });
      res.json(result);
    } catch (error) {
      console.error('[ERROR] Import insight error:', error);
      next(error);
    }
  },

  async getMonthlyPerformance(req, res, next) {
    try {
      const year = parseInt(req.query.year) || new Date().getFullYear();
      const { accounts, tags, strategies } = req.query;
      const accountsArray = accounts ? ensureString(accounts).split(',').filter(Boolean) : null;
      // tags / strategies arrive as comma-separated strings from the query string;
      // normalize to arrays so the model's filter clauses can splice them in.
      const tagsArray = tags ? ensureString(tags).split(',').filter(Boolean) : null;
      const strategiesArray = strategies ? ensureString(strategies).split(',').filter(Boolean) : null;

      console.log('[MONTHLY] Getting monthly performance for user:', req.user.id, 'year:', year, 'accounts:', accountsArray, 'tags:', tagsArray, 'strategies:', strategiesArray);

      const data = await Trade.getMonthlyPerformance(req.user.id, year, accountsArray, {
        tags: tagsArray,
        strategies: strategiesArray,
        includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1'
      });

      res.json(await convertForDisplay(req, {
        year,
        ...data
      }, { clone: false }));
    } catch (error) {
      console.error('[ERROR] Monthly performance error:', error);
      next(error);
    }
  },

  async getSymbolList(req, res, next) {
    try {
      const symbols = await Trade.getSymbolList(req.user.id);
      res.json({ symbols });
    } catch (error) {
      next(error);
    }
  },

  async getStrategyList(req, res, next) {
    try {
      const usage = await Trade.getStrategyList(req.user.id);
      // `strategies` keeps the legacy string-array shape (now most-used first);
      // `usage` adds per-item trade counts for the manage/hide UI.
      res.json({ strategies: usage.map(u => u.name), usage });
    } catch (error) {
      next(error);
    }
  },

  async getSetupList(req, res, next) {
    try {
      const usage = await Trade.getSetupList(req.user.id);
      res.json({ setups: usage.map(u => u.name), usage });
    } catch (error) {
      next(error);
    }
  },

  async getBrokerList(req, res, next) {
    try {
      const brokers = await Trade.getBrokerList(req.user.id);
      res.json({ brokers });
    } catch (error) {
      next(error);
    }
  },

  async getAccountList(req, res, next) {
    try {
      const accounts = await Trade.getAccountList(req.user.id);
      res.json({ accounts });
    } catch (error) {
      next(error);
    }
  },

  async lookupCusip(req, res, next) {
    try {
      const { cusip } = req.params;
      
      if (!cusip || cusip.length !== 9) {
        return res.status(400).json({ error: 'Valid CUSIP must be 9 characters' });
      }

      // Check if market data provider is configured before attempting lookup
      if (!finnhub.isConfigured()) {
        return res.status(503).json({ 
          error: 'CUSIP lookup service not configured', 
          details: marketDataConfigDetails('CUSIP resolution'),
          cusip,
          found: false
        });
      }

      const ticker = await finnhub.lookupCusip(cusip);
      
      if (ticker) {
        res.json({ cusip, ticker, found: true });
      } else {
        res.json({ cusip, ticker: null, found: false });
      }
    } catch (error) {
      // Provide more descriptive error messages for CUSIP lookup failures
      if (error.message.includes('API key not configured')) {
        return res.status(503).json({ 
          error: 'CUSIP lookup service not configured', 
          details: `Add ${marketDataApiKeyName()} to your environment variables.`,
          cusip: req.params.cusip,
          found: false
        });
      }
      next(error);
    }
  },

  async addCusipMapping(req, res, next) {
    try {
      const { cusip, ticker } = req.body;
      
      if (!cusip || !ticker) {
        return res.status(400).json({ error: 'Both CUSIP and ticker are required' });
      }

      if (cusip.length !== 9) {
        return res.status(400).json({ error: 'CUSIP must be 9 characters' });
      }

      const cleanCusip = cusip.replace(/\s/g, '').toUpperCase();
      const cleanTicker = ticker.toUpperCase();

      // Cache the mapping in the cache module
      const cache = require('../utils/cache');
      await cache.set('cusip_resolution', cleanCusip, cleanTicker);
      
      // Retroactively update existing trades that have this CUSIP as symbol
      const updateResult = await Trade.updateSymbolForCusip(req.user.id, cleanCusip, cleanTicker);
      
      res.json({ 
        message: 'CUSIP mapping added successfully',
        cusip: cleanCusip,
        ticker: cleanTicker,
        tradesUpdated: updateResult.affectedRows || 0
      });
    } catch (error) {
      next(error);
    }
  },

  async getCusipMappings(req, res, next) {
    try {
      // Get cached CUSIP mappings from database cache
      const cache = require('../utils/cache');
      const mappings = {};
      
      // Since we can't iterate over cache entries easily, we'll get this from the database directly
      const db = require('../config/database');
      const query = `
        SELECT cache_key, data 
        FROM api_cache 
        WHERE cache_type = 'cusip_resolution' AND expires_at > NOW()
      `;
      const result = await db.query(query);
      
      for (const row of result.rows) {
        const cusip = row.cache_key.replace('cusip_resolution:', '');
        mappings[cusip] = JSON.parse(row.data);
      }
      res.json({ mappings });
    } catch (error) {
      next(error);
    }
  },

  async deleteCusipMapping(req, res, next) {
    try {
      const { cusip } = req.params;
      
      if (!cusip) {
        return res.status(400).json({ error: 'CUSIP parameter is required' });
      }

      if (cusip.length !== 9) {
        return res.status(400).json({ error: 'CUSIP must be 9 characters' });
      }

      const cleanCusip = cusip.replace(/\s/g, '').toUpperCase();
      
      // Check if mapping exists in shared CUSIP cache
      const cachedMapping = cache.get('cusip_resolution', cleanCusip);
      
      if (!cachedMapping) {
        return res.status(404).json({ error: 'CUSIP mapping not found' });
      }

      const deletedTicker = cachedMapping;
      
      // Remove the mapping from cache
      cache.del('cusip_resolution', cleanCusip);
      res.json({ 
        message: 'CUSIP mapping deleted successfully',
        cusip: cleanCusip,
        ticker: deletedTicker
      });
    } catch (error) {
      next(error);
    }
  },

  async resolveUnresolvedCusips(req, res, next) {
    try {
      // Find all CUSIP-like symbols that don't have mappings
      const cusipQuery = `
        SELECT DISTINCT t.symbol 
        FROM trades t
        LEFT JOIN cusip_mappings cm ON cm.cusip = t.symbol AND (cm.user_id = $1 OR cm.user_id IS NULL)
        WHERE t.user_id = $1 
          AND LENGTH(t.symbol) = 9 
          AND t.symbol ~ '^[0-9A-Z]{9}$'
          AND cm.cusip IS NULL
      `;
      
      const result = await db.query(cusipQuery, [req.user.id]);
      const unresolvedCusips = result.rows.map(row => row.symbol);
      
      if (unresolvedCusips.length === 0) {
        return res.json({ 
          message: 'No unresolved CUSIPs found',
          resolved: 0,
          total: 0
        });
      }

      console.log(`Found ${unresolvedCusips.length} unresolved CUSIPs, attempting to resolve...`);
      
      // Send immediate response and continue in background
      res.json({
        message: `Starting resolution of ${unresolvedCusips.length} CUSIPs in background`,
        total: unresolvedCusips.length,
        status: 'processing'
      });
      
      // Copy user ID to avoid reference issues
      const userId = req.user.id;
      
      // Continue processing in background
      process.nextTick(async () => {
        try {
          console.log(`[BACKGROUND] Starting CUSIP resolution for ${unresolvedCusips.length} CUSIPs...`);
          
          let totalMappingsCreated = 0;
          let totalTradesUpdated = 0;
          
          // Define callback function to create mapping immediately when CUSIP is resolved
          const onResolveCallback = async (cusip, ticker, userId) => {
            try {
              // Update trades to replace CUSIP with ticker
              const updateResult = await Trade.updateSymbolForCusip(userId, cusip, ticker);
              const tradesUpdated = updateResult.affectedRows || 0;
              totalTradesUpdated += tradesUpdated;
              
              // Create mapping entry in cusip_mappings table
              console.log(`[MAPPING] Creating immediate mapping: ${cusip} → ${ticker} for user ${userId}`);
              
              const mappingResult = await db.query(
                `INSERT INTO cusip_mappings (cusip, ticker, user_id, verified, resolution_source, created_by) 
                 VALUES ($1, $2, $3, true, 'system_ai', $3) 
                 ON CONFLICT (cusip, user_id) DO NOTHING
                 RETURNING id`,
                [cusip, ticker, userId]
              );
              
              if (mappingResult.rows.length > 0) {
                totalMappingsCreated++;
                console.log(`[MAPPING] [SUCCESS] Immediately created mapping: ${cusip} → ${ticker} (ID: ${mappingResult.rows[0].id}) - ${tradesUpdated} trades updated`);
              } else {
                console.log(`[MAPPING] [WARNING] Mapping already exists: ${cusip} → ${ticker} - ${tradesUpdated} trades updated`);
              }
            } catch (mappingError) {
              console.error(`[MAPPING] [ERROR] Failed to create immediate mapping for ${cusip} → ${ticker}:`, mappingError.message);
              console.error(`[MAPPING] Error details:`, mappingError);
            }
          };
          
          // Resolve CUSIPs using Finnhub batch lookup with immediate callback
          const resolvedMappings = await finnhub.batchLookupCusips(unresolvedCusips, userId, onResolveCallback);
          const resolvedCount = Object.keys(resolvedMappings).length;
          
          console.log(`[BACKGROUND] [SUCCESS] CUSIP resolution complete: ${resolvedCount} of ${unresolvedCusips.length} resolved, ${totalTradesUpdated} trades updated, ${totalMappingsCreated} mappings created immediately`);
        } catch (error) {
          console.error('[BACKGROUND] [ERROR] Error in background CUSIP resolution:', error.message);
          console.error('[BACKGROUND] Full error:', error);
        }
      });
    } catch (error) {
      next(error);
    }
  },

  async getTradeJournalEntries(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      return sendV1NotImplemented(res, 'Trade journal entries are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async createJournalEntry(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      return sendV1NotImplemented(res, 'Trade journal entry creation is not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async updateJournalEntry(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      return sendV1NotImplemented(res, 'Trade journal entry updates are not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async deleteJournalEntry(req, res, next) {
    try {
      const trade = await Trade.findById(req.params.id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      return sendV1NotImplemented(res, 'Trade journal entry deletion is not part of the supported public API yet');
    } catch (error) {
      next(error);
    }
  },

  async exportTrades(req, res, next) {
    try {
      const { startDate, endDate, format = 'csv' } = req.query;

      // Build filters
      const filters = {};
      if (startDate) filters.startDate = startDate;
      if (endDate) filters.endDate = endDate;

      // Fetch all trades for the user
      const trades = await TradeQueries.findByUser(req.user.id, filters);

      if (format === 'csv') {
        // Define CSV headers - include ALL fields
        const headers = [
          'Symbol',
          'Entry Time',
          'Exit Time',
          'Entry Price',
          'Exit Price',
          'Quantity',
          'Side',
          'Instrument Type',
          'P&L',
          'P&L %',
          'Commission',
          'Entry Commission',
          'Exit Commission',
          'Fees',
          'Broker',
          'Strategy',
          'Setup',
          'Notes',
          'MAE',
          'MFE',
          'Confidence',
          'Tags',
          'Trade Date',
          'Hold Time (minutes)',
          // Options fields
          'Underlying Symbol',
          'Option Type',
          'Strike Price',
          'Expiration Date',
          'Contract Size',
          // Futures fields
          'Underlying Asset',
          'Contract Month',
          'Contract Year',
          'Tick Size',
          'Point Value',
          // Currency fields
          'Currency',
          'Exchange Rate',
          'Original Entry Price (Currency)',
          'Original Exit Price (Currency)',
          'Original P&L (Currency)',
          'Original Commission (Currency)',
          'Original Fees (Currency)'
        ];

        // Convert trades to CSV rows
        const rows = trades.map(trade => [
          trade.symbol,
          trade.entry_time,
          trade.exit_time || '',
          trade.entry_price,
          trade.exit_price || '',
          trade.quantity,
          trade.side,
          trade.instrument_type || 'stock',
          trade.pnl || '',
          trade.pnl_percent || '',
          trade.commission || 0,
          trade.entry_commission || 0,
          trade.exit_commission || 0,
          trade.fees || 0,
          trade.broker || '',
          trade.strategy || '',
          trade.setup || '',
          (trade.notes || '').replace(/"/g, '""'), // Escape quotes in notes
          trade.mae || '',
          trade.mfe || '',
          trade.confidence || '',
          Array.isArray(trade.tags) ? trade.tags.join(';') : '',
          trade.trade_date || '',
          trade.hold_time_minutes || '',
          // Options fields
          trade.underlying_symbol || '',
          trade.option_type || '',
          trade.strike_price || '',
          trade.expiration_date || '',
          trade.contract_size || '',
          // Futures fields
          trade.underlying_asset || '',
          trade.contract_month || '',
          trade.contract_year || '',
          trade.tick_size || '',
          trade.point_value || '',
          // Currency fields
          trade.currency || 'USD',
          trade.exchange_rate || 1,
          trade.original_entry_price_currency || '',
          trade.original_exit_price_currency || '',
          trade.original_pnl_currency || '',
          trade.original_commission_currency || '',
          trade.original_fees_currency || ''
        ]);

        // Build CSV content
        const csvContent = [
          headers.map(h => `"${h}"`).join(','),
          ...rows.map(row => row.map(cell => {
            // Handle null/undefined
            if (cell === null || cell === undefined) return '';
            // Wrap in quotes and escape existing quotes
            return `"${String(cell).replace(/"/g, '""')}"`;
          }).join(','))
        ].join('\n');

        // Set headers for file download
        const filename = `tradetally_export_${new Date().toISOString().split('T')[0]}.csv`;
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(csvContent);
      } else {
        // JSON format
        res.json({
          trades,
          count: trades.length,
          exportDate: new Date().toISOString()
        });
      }
    } catch (error) {
      next(error);
    }
  },

  async getTradeNews(req, res, next) {
    try {
      const { symbols } = req.query;

      if (!symbols) {
        return res.status(400).json({ error: 'Symbols parameter is required' });
      }

      const symbolList = ensureString(symbols).split(',').map(s => s.trim()).filter(s => s);

      if (symbolList.length === 0) {
        return res.json([]);
      }

      const NewsService = require('../services/newsService');
      const allNews = await NewsService.getNewsForSymbols(symbolList);

      res.json(allNews);
    } catch (error) {
      next(error);
    }
  },

  async refreshTradeNews(req, res, next) {
    try {
      const { symbols } = req.body;

      if (!symbols) {
        return res.status(400).json({ error: 'Symbols parameter is required' });
      }

      const symbolList = ensureString(symbols).split(',').map(s => s.trim()).filter(s => s);

      if (symbolList.length === 0) {
        return res.json([]);
      }

      if (!finnhub.isConfigured()) {
        return res.status(503).json({
          error: 'News service not configured',
          details: marketDataConfigDetails('news data')
        });
      }

      const NewsService = require('../services/newsService');
      const allNews = await NewsService.refreshNewsForSymbols(symbolList);

      res.json(allNews);
    } catch (error) {
      next(error);
    }
  },

  async getUpcomingEarnings(req, res, next) {
    try {
      const { symbols } = req.query;

      if (!symbols) {
        return res.status(400).json({ error: 'Symbols parameter is required' });
      }

      const symbolList = ensureString(symbols).split(',').map(s => s.trim()).filter(s => s);

      if (symbolList.length === 0) {
        return res.json([]);
      }

      const EarningsService = require('../services/earningsService');
      const relevantEarnings = await EarningsService.getEarningsForSymbols(symbolList);

      res.json(relevantEarnings);
    } catch (error) {
      next(error);
    }
  },

  async refreshUpcomingEarnings(req, res, next) {
    try {
      const { symbols } = req.body;

      if (!symbols) {
        return res.status(400).json({ error: 'Symbols parameter is required' });
      }

      const symbolList = ensureString(symbols).split(',').map(s => s.trim()).filter(s => s);

      if (symbolList.length === 0) {
        return res.json([]);
      }

      if (!finnhub.isConfigured()) {
        return res.status(503).json({
          error: 'Earnings service not configured',
          details: marketDataConfigDetails('earnings data')
        });
      }

      const EarningsService = require('../services/earningsService');
      const relevantEarnings = await EarningsService.refreshEarnings(symbolList);

      res.json(relevantEarnings);
    } catch (error) {
      next(error);
    }
  },

  async getTradeChartData(req, res, next) {
    try {
      const userId = req.user.id;
      const tradeId = req.params.id;
      const resolution = String(req.query?.resolution || '1').toUpperCase();
      const supportedResolutions = new Set(['1', '5', '15', '60', 'D']);

      if (!supportedResolutions.has(resolution)) {
        return res.status(400).json({ error: 'Unsupported chart resolution' });
      }
      
      // Validate UUID format
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(tradeId)) {
        return res.status(400).json({ error: 'Invalid trade ID format' });
      }

      // First, get the trade to verify ownership and get symbol/dates
      const trade = await Trade.findById(tradeId, userId);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Debug: Log what fields we actually get from the database
      console.log('=== TRADE RECORD DEBUG ===');
      console.log('Available trade fields:', Object.keys(trade));
      console.log('Time-related fields:', {
        trade_date: trade.trade_date,
        entry_time: trade.entry_time,
        exit_time: trade.exit_time,
        entry_date: trade.entry_date,
        exit_date: trade.exit_date,
        created_at: trade.created_at,
        updated_at: trade.updated_at
      });

      // Extract symbol and dates from the trade
      const symbol = trade.symbol;
      
      // Use the actual entry_time and exit_time from the database directly for chart data
      // These are already in UTC and the chart service will handle timezone conversion
      const entryDate = trade.entry_time || trade.trade_date;
      const exitDate = trade.exit_time || null;

      if (!symbol) {
        return res.status(400).json({ error: 'Trade missing symbol information' });
      }

      if (!entryDate) {
               return res.status(400).json({ error: 'Trade missing entry date information' });
      }

      // Get chart data using the ChartService (for both stocks and options)
      // For options, this fetches the underlying stock's candlestick data (e.g., SPY)
      const chartData = await ChartService.getTradeChartData(
        userId,
        symbol,
        entryDate,
        exitDate,
        req.headers.host,
        resolution,
        trade
      );

      // Add trade information to the response
      chartData.trade = {
        id: trade.id,
        symbol: symbol,
        entryDate: entryDate,
        exitDate: exitDate,
        // Include ALL time-related fields for debugging
        entryTime: trade.entry_time,
        exitTime: trade.exit_time,
        tradeDate: trade.trade_date,
        entryDateField: trade.entry_date,
        exitDateField: trade.exit_date,
        createdAt: trade.created_at,
        updatedAt: trade.updated_at,
        // Trade details
        entryPrice: trade.price || trade.entry_price,
        exitPrice: trade.exit_price,
        // Stored money fields use this base; native_prices below is derived
        // separately from the original currency and historical import rate.
        currency: storedCurrency(trade) || trade.currency || null,
        // Preserve import provenance so native price snapshots can recover
        // historical quote prices while P&L uses the display currency.
        original_currency: trade.original_currency || 'USD',
        exchange_rate: trade.exchange_rate,
        original_entry_price_currency: trade.original_entry_price_currency,
        original_exit_price_currency: trade.original_exit_price_currency,
        original_pnl_currency: trade.original_pnl_currency,
        quantity: trade.quantity,
        side: trade.side,
        pnl: trade.pnl,
        pnlPercent: trade.pnl_percent,
        stop_loss: trade.stop_loss,
        take_profit: trade.take_profit,
        // Stored net R-multiple, the same value the trade detail page shows.
        r_value: trade.r_value,
        // Options-specific fields
        instrumentType: trade.instrument_type,
        strikePrice: trade.strike_price,
        expirationDate: trade.expiration_date,
        optionType: trade.option_type,
        contractSize: trade.contract_size,
        point_value: trade.point_value,
        // Include executions for options trades (to display actual option prices instead of underlying stock)
        executions: trade.executions ? (typeof trade.executions === 'string' ? JSON.parse(trade.executions) : trade.executions) : null
      };

      console.log('Sending trade data to frontend:', {
        entryDate: chartData.trade.entryDate,
        exitDate: chartData.trade.exitDate,
        entryTime: chartData.trade.entryTime,
        exitTime: chartData.trade.exitTime
      });

      // Get usage statistics for the response
      const usageStats = await ChartService.getUsageStats(userId, req.headers.host);
      chartData.usage = usageStats;
      if (!Array.isArray(chartData.available_resolutions)) {
        chartData.available_resolutions = (
          ['fmp', 'finnhub', 'databento', 'cache:databento'].includes(chartData.source) || chartData.fallback
        ) ? ['1', '5', '15', '60', 'D'] : ['D'];
      }

      // Candles are quoted in the SYMBOL's trading currency (provider data) -
      // a different source than the stored trade row's base currency. Scale
      // candles from that source and skip them in the row walker so price
      // bars and entry/exit markers land in the same quote currency.
      let candlesSource = 'USD';
      try {
        if (trade.instrument_type === 'forex') {
          candlesSource = require('../utils/forexSymbols').parseForexPair(symbol).quote;
        } else {
          const FundamentalDataService = require('../services/fundamentalDataService');
          const profile = await FundamentalDataService.getProfile(symbol);
          candlesSource = String(profile?.currency || 'USD').toUpperCase();
        }
      } catch { /* provider currency unavailable - assume USD quotes */ }
      const convertedChart = await ChartService.convertTradeChartForDisplay(req, chartData, candlesSource);
      res.json(convertedChart);
    } catch (error) {
      console.error('Error fetching trade chart data:', error);
      
      // Handle specific errors
      if (error.statusCode === 403) {
        return res.status(403).json({
          error: error.message,
          requiresPro: true
        });
      }

      if (error.message && error.message.includes('not configured')) {
        return res.status(503).json({
          error: 'Chart service not configured',
          message: error.message
        });
      }
      
      if (error.message && (error.message.includes('limit') || error.message.includes('rate'))) {
        return res.status(429).json({
          error: 'Chart service rate limit exceeded',
          message: error.message
        });
      }
      
      // Handle symbol not found or data unavailable
      if (error.message && (error.message.includes('unavailable') || error.message.includes('not supported') || error.message.includes('delisted'))) {
        return res.status(404).json({
          error: 'Chart data unavailable',
          message: error.message,
          symbol: req.params.id ? 'Unknown' : undefined
        });
      }

      if ([400, 404, 422].includes(error.statusCode)) {
        return res.status(error.statusCode).json({
          error: error.message
        });
      }

      // Services mark "no provider available / provider down" as 503 so it is
      // not logged and surfaced as an application fault.
      if (error.statusCode === 503) {
        return res.status(503).json({
          error: 'Chart data unavailable',
          message: error.message
        });
      }

      res.status(500).json({
        error: 'Failed to fetch chart data',
        message: error.message
      });
    }
  },

  // CUSIP Queue Management
  async getCusipQueueStats(req, res, next) {
    try {
      const cusipQueue = require('../utils/cusipQueue');
      const stats = await cusipQueue.getQueueStats();
      res.json({ stats });
    } catch (error) {
      next(error);
    }
  },

  async addCusipToQueue(req, res, next) {
    try {
      const { cusips, priority = 1 } = req.body;
      
      if (!cusips || (Array.isArray(cusips) && cusips.length === 0)) {
        return res.status(400).json({ error: 'CUSIPs are required' });
      }

      const cusipQueue = require('../utils/cusipQueue');
      await cusipQueue.addToQueue(cusips, priority);
      
      res.json({ 
        message: 'CUSIPs added to processing queue',
        cusips: Array.isArray(cusips) ? cusips : [cusips],
        priority
      });
    } catch (error) {
      next(error);
    }
  },

  async retryFailedCusips(req, res, next) {
    try {
      const cusipQueue = require('../utils/cusipQueue');
      const db = require('../config/database');
      
      // Reset failed CUSIPs to pending
      const query = `
        UPDATE cusip_lookup_queue 
        SET status = 'pending', attempts = 0, error_message = NULL
        WHERE status = 'failed'
        RETURNING cusip
      `;
      
      const result = await db.query(query);
      const retriedCusips = result.rows.map(row => row.cusip);
      
      res.json({ 
        message: `Reset ${retriedCusips.length} failed CUSIPs for retry`,
        cusips: retriedCusips
      });
    } catch (error) {
      next(error);
    }
  },

  // Image upload endpoints
  async uploadTradeImages(req, res, next) {
    try {
      const tradeId = req.params.id;
      
      // Verify trade belongs to user (findById also returns public trades — reject those)
      const trade = await Trade.findById(tradeId, req.user.id);
      if (!trade || trade.user_id !== req.user.id) {
        return sendTradeMediaError(req, res, 404, 'Trade not found');
      }

      if (!req.files || req.files.length === 0) {
        return sendTradeMediaError(req, res, 400, 'No images uploaded');
      }

      const uploadsDir = path.join(__dirname, '../../uploads/trades');
      const processedImages = [];

      // Process each uploaded image
      for (const file of req.files) {
        let saved_image;
        try {
          // Validate image
          await imageProcessor.validateImage(file.buffer);

          // Process and compress image
          const processedImage = await imageProcessor.processImage(
            file.buffer, 
            file.originalname, 
            req.user.id, 
            tradeId
          );

          // Save to disk
          const savedImage = await imageProcessor.saveImage(processedImage, uploadsDir);
          saved_image = savedImage;

          // Save to database
          const attachmentData = {
            fileUrl: `/api/trades/${tradeId}/images/${savedImage.filename}`,
            fileType: savedImage.mimeType,
            fileName: file.originalname,
            fileSize: savedImage.size
          };

          const attachment = await Trade.addAttachment(tradeId, attachmentData);
          
          processedImages.push(isV1Request(req) ? {
            ...attachment,
            original_size: savedImage.originalSize,
            compressed_size: savedImage.size,
            compression_ratio: savedImage.compressionRatio
          } : {
            ...attachment,
            originalSize: savedImage.originalSize,
            compressedSize: savedImage.size,
            compressionRatio: savedImage.compressionRatio
          });

        } catch (error) {
          // A failed DB insert must not leave an unreferenced file on disk.
          if (saved_image) await imageProcessor.deleteImage(saved_image.filePath);
          console.error('Failed to process image %s:', file.originalname, error);
          processedImages.push({
            filename: file.originalname,
            error: error.message
          });
        }
      }

      const successful_uploads = processedImages.filter(img => !img.error).length;
      if (successful_uploads > 0) {
        await AnalyticsCache.invalidate(req.user.id);
        publishTradeEvent('trade.updated', req, { tradeId });
      }

      if (isV1Request(req)) {
        if (successful_uploads === 0) {
          return sendV1Error(res, 422, 'IMAGE_UPLOAD_FAILED', 'No images could be processed', { images: processedImages });
        }
        return res.json({
          message: 'Images processed successfully',
          images: processedImages,
          total_images: processedImages.length,
          successful_uploads
        });
      }

      res.json({
        message: 'Images processed successfully',
        images: processedImages,
        totalImages: processedImages.length,
        successfulUploads: successful_uploads
      });

    } catch (error) {
      next(error);
    }
  },

  async getTradeImage(req, res, next) {
    try {
      const tradeId = req.params.id;
      const filename = req.params.image_id ?? req.params.filename;

      // Sanitize filename to prevent path traversal attacks
      const sanitizedFilename = path.basename(filename);
      if (sanitizedFilename !== filename || filename.includes('..')) {
        return sendTradeMediaError(req, res, 400, 'Invalid filename');
      }

      console.log('getTradeImage called:', {
        tradeId,
        filename: sanitizedFilename,
        hasAuthHeader: !!req.header('Authorization'),
        hasQueryToken: !!req.query.token,
        userFromMiddleware: req.user?.id
      });

      // Check if token is provided as query parameter. Require an access-purpose
      // JWT so pre_2fa temp tokens cannot be used to pull private images.
      let user = req.user;
      if (!user && req.query.token) {
        try {
          const decoded = verifyJwtToken(req.query.token, { requiredPurpose: TOKEN_PURPOSES.ACCESS });
          const tokenUser = await User.findById(decoded.id);
          if (tokenUser && tokenUser.is_active && isTokenSessionValid(decoded, tokenUser)) {
            user = tokenUser;
          }
        } catch (error) {
          console.log('JWT verification failed for query token:', error.message);
          // Token is invalid, continue without user context
        }
      }

      // Check if the attachment exists and belongs to the specified trade
      const attachmentQuery = `
        SELECT ta.*, t.is_public, t.user_id
        FROM trade_attachments ta
        JOIN trades t ON ta.trade_id = t.id
        WHERE ta.trade_id = $1 AND ta.file_url IN ($2, $3)
      `;

      const attachmentResult = await db.query(attachmentQuery, [
        tradeId,
        `/api/trades/${tradeId}/images/${sanitizedFilename}`,
        `/api/v1/trades/${tradeId}/images/${sanitizedFilename}`
      ]);

      if (attachmentResult.rows.length === 0) {
        return sendTradeMediaError(req, res, 404, 'Image not found');
      }

      const attachment = attachmentResult.rows[0];

      // Check access permissions - allow if trade is public, or if user owns the trade
      const hasAccess = attachment.is_public || (user && user.id === attachment.user_id);

      if (!hasAccess) {
        console.log('Access denied for image:', {
          filename: sanitizedFilename,
          tradeId,
          userId: user?.id,
          tradeOwnerId: attachment.user_id,
          isPublic: attachment.is_public,
          hasUser: !!user
        });
        return sendTradeMediaError(req, res, 403, 'Access denied');
      }

      // Build and validate file path to prevent path traversal
      const uploadsDir = path.resolve(__dirname, '../../uploads/trades');
      const imagePath = path.join(uploadsDir, sanitizedFilename);
      const resolvedPath = path.resolve(imagePath);

      // Verify the resolved path is within the uploads directory
      if (!resolvedPath.startsWith(uploadsDir + path.sep) && resolvedPath !== uploadsDir) {
        return sendTradeMediaError(req, res, 400, 'Invalid file path');
      }

      // Check if file exists
      try {
        await fs.access(resolvedPath);
      } catch (error) {
        return sendTradeMediaError(req, res, 404, 'Image file not found on disk');
      }

      // Set appropriate headers
      res.setHeader('Content-Type', attachment.file_type || 'image/webp');
      res.setHeader(
        'Cache-Control',
        attachment.is_public
          ? 'public, max-age=31536000, immutable'
          : 'private, no-store, max-age=0'
      );

      // Send file
      res.sendFile(resolvedPath);

    } catch (error) {
      next(error);
    }
  },

  async deleteTradeImage(req, res, next) {
    try {
      const tradeId = req.params.id;
      const attachmentId = req.params.image_id ?? req.params.attachmentId;
      
      // Verify trade belongs to user
      const trade = await Trade.findById(tradeId, req.user.id);
      if (!trade || trade.user_id !== req.user.id) {
        return sendTradeMediaError(req, res, 404, 'Trade not found');
      }

      // Get attachment details before deletion
      const attachmentQuery = `
        SELECT ta.* FROM trade_attachments ta
        JOIN trades t ON ta.trade_id = t.id
        WHERE ta.id = $1 AND t.user_id = $2 AND ta.trade_id = $3
      `;
      const attachmentResult = await db.query(attachmentQuery, [attachmentId, req.user.id, tradeId]);
      
      if (attachmentResult.rows.length === 0) {
        return sendTradeMediaError(req, res, 404, 'Image not found');
      }

      const attachment = attachmentResult.rows[0];

      // Delete from database
      await Trade.deleteAttachment(attachmentId, req.user.id);

      // Delete file from disk
      const filename = path.basename(attachment.file_url);
      const filePath = path.join(__dirname, '../../uploads/trades', filename);
      await imageProcessor.deleteImage(filePath);

      await AnalyticsCache.invalidate(req.user.id);
      publishTradeEvent('trade.updated', req, { tradeId });
      res.json({ message: 'Image deleted successfully' });

    } catch (error) {
      next(error);
    }
  },

  // Chart management endpoints
  async addTradeChart(req, res, next) {
    try {
      const tradeId = req.params.id;
      const chartUrl = req.body?.chart_url ?? req.body?.chartUrl;
      const chartTitle = req.body?.chart_title ?? req.body?.chartTitle;

      // Validate chart URL
      if (!chartUrl || typeof chartUrl !== 'string' || chartUrl.trim().length === 0) {
        return sendTradeMediaError(req, res, 400, 'Chart URL is required');
      }
      // Same rules as the bulk chart endpoint: the link is rendered into an
      // href, so only http(s) without embedded credentials is accepted.
      let parsedChartUrl;
      try { parsedChartUrl = new URL(chartUrl.trim()); } catch (_) { /* rejected below */ }
      if (chartUrl.length > 1000 || !parsedChartUrl ||
          !['http:', 'https:'].includes(parsedChartUrl.protocol) || parsedChartUrl.username || parsedChartUrl.password) {
        return sendTradeMediaError(req, res, 400, 'Enter a valid HTTP or HTTPS chart link');
      }
      if (chartTitle != null && (typeof chartTitle !== 'string' || chartTitle.length > 255)) {
        return sendTradeMediaError(req, res, 400, 'Chart title must be a string of at most 255 characters');
      }

      // Verify trade belongs to user (findById also returns public trades — reject those)
      const trade = await Trade.findById(tradeId, req.user.id);
      if (!trade || trade.user_id !== req.user.id) {
        return sendTradeMediaError(req, res, 404, 'Trade not found');
      }

      // Add chart to database
      const chartData = {
        chartUrl: chartUrl.trim(),
        chartTitle: chartTitle?.trim() || null
      };

      const chart = await Trade.addChart(tradeId, chartData);
      await AnalyticsCache.invalidate(req.user.id);
      publishTradeEvent('trade.updated', req, { tradeId });

      // Convert to camelCase for frontend consistency
      const chartResponse = isV1Request(req) ? chart : {
        id: chart.id,
        chartUrl: chart.chart_url,
        chartTitle: chart.chart_title,
        uploadedAt: chart.uploaded_at
      };

      res.status(201).json({
        message: 'Chart added successfully',
        chart: chartResponse
      });

    } catch (error) {
      console.error('Add chart error:', error);
      next(error);
    }
  },

  async deleteTradeChart(req, res, next) {
    try {
      const { id: tradeId, chartId } = req.params;

      // Verify trade belongs to user
      const trade = await Trade.findById(tradeId, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Delete chart from database
      const deletedChart = await Trade.deleteChart(chartId, req.user.id);

      if (!deletedChart) {
        return res.status(404).json({ error: 'Chart not found' });
      }

      res.json({ message: 'Chart deleted successfully' });

    } catch (error) {
      console.error('Delete chart error:', error);
      next(error);
    }
  },

  async proxyTradingViewSnapshot(req, res, next) {
    try {
      const snapshotId = req.params.snapshotId || req.query.snapshotId;

      if (!snapshotId || !/^[a-zA-Z0-9]+$/.test(snapshotId)) {
        return res.status(400).json({ error: 'Invalid snapshot id' });
      }

      const fetchSnapshotStream = async (url) => {
        return axios.get(url, {
          responseType: 'stream',
          timeout: 10000,
          validateStatus: status => status >= 200 && status < 400
        });
      };

      let response;
      let snapshotUrl = `https://s3.tradingview.com/snapshots/x/${snapshotId}.png`;

      try {
        response = await fetchSnapshotStream(snapshotUrl);
      } catch (error) {
        const status = error.response?.status || 0;
        const shouldFallback = status === 403 || status === 404;
        if (!shouldFallback) {
          throw error;
        }

        // Fallback: fetch the TradingView snapshot page and extract og:image
        const pageResponse = await axios.get(`https://www.tradingview.com/x/${snapshotId}/`, {
          timeout: 10000,
          headers: {
            'User-Agent': 'TradeTallySnapshotProxy/1.0'
          },
          validateStatus: status => status >= 200 && status < 400
        });

        const html = pageResponse.data || '';
        const ogImageMatch = html.match(/property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
          html.match(/content=["']([^"']+)["']\s+property=["']og:image["']/i) ||
          html.match(/name=["']twitter:image["']\s+content=["']([^"']+)["']/i);

        const extractedUrl = ogImageMatch ? ogImageMatch[1] : null;
        if (!extractedUrl) {
          return res.status(404).json({ error: 'Snapshot image not found' });
        }

        const parsedUrl = new URL(extractedUrl);
        if (parsedUrl.hostname !== 's3.tradingview.com') {
          return res.status(400).json({ error: 'Invalid snapshot image host' });
        }

        snapshotUrl = extractedUrl;
        response = await fetchSnapshotStream(snapshotUrl);
      }

      res.setHeader('Content-Type', response.headers['content-type'] || 'image/png');
      if (response.headers['content-length']) {
        res.setHeader('Content-Length', response.headers['content-length']);
      }
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=86400');

      response.data.on('error', (streamError) => {
        console.error('[TradingView] Snapshot stream error:', streamError);
        if (!res.headersSent) {
          res.status(502).json({ error: 'Failed to fetch snapshot' });
        } else {
          res.end();
        }
      });

      response.data.pipe(res);
    } catch (error) {
      const status = error.response?.status || 502;
      console.warn('[TradingView] Snapshot proxy failed:', {
        status,
        message: error.message
      });
      res.status(status).json({ error: 'Failed to fetch snapshot' });
    }
  },

  async getEnrichmentStatus(req, res, next) {
    try {
      const userId = req.user.id;
      
      // Get enrichment status for user's trades
      const tradesQuery = `
        SELECT 
          COUNT(*) as total_trades,
          COUNT(CASE WHEN enrichment_status = 'completed' THEN 1 END) as enriched_trades,
          COUNT(CASE WHEN enrichment_status = 'pending' THEN 1 END) as pending_trades,
          COUNT(CASE WHEN enrichment_status = 'failed' THEN 1 END) as failed_trades,
          COUNT(CASE WHEN enrichment_status IS NULL THEN 1 END) as unenriched_trades
        FROM trades 
        WHERE user_id = $1
      `;
      
      const tradesResult = await db.query(tradesQuery, [userId]);
      const stats = tradesResult.rows[0];
      
      // Get enrichment status breakdown for display
      const enrichmentStatusQuery = `
        SELECT enrichment_status, COUNT(*) as count
        FROM trades
        WHERE user_id = $1
        GROUP BY enrichment_status
      `;
      const enrichmentStatusResult = await db.query(enrichmentStatusQuery, [userId]);
      const tradeEnrichment = enrichmentStatusResult.rows;
      
      // Get unresolved CUSIPs (trades with CUSIP-like symbols that haven't been resolved)
      const cusipQuery = `
        SELECT COUNT(DISTINCT t.symbol) as unresolved_cusips
        FROM trades t
        LEFT JOIN cusip_mappings cm ON cm.cusip = t.symbol AND (cm.user_id = $1 OR cm.user_id IS NULL)
        WHERE t.user_id = $1
          AND LENGTH(t.symbol) = 9 
          AND t.symbol ~ '^[0-9A-Z]{9}$'
          AND cm.cusip IS NULL
      `;
      
      const cusipResult = await db.query(cusipQuery, [userId]);
      const unresolvedCusips = parseInt(cusipResult.rows[0].unresolved_cusips) || 0;
      
      // Get failed CUSIP resolution errors for helpful messaging
      let cusipErrors = [];
      if (unresolvedCusips > 0) {
        const errorQuery = `
          SELECT DISTINCT clq.error_message, COUNT(*) as count
          FROM trades t
          LEFT JOIN cusip_lookup_queue clq ON clq.cusip = t.symbol
          WHERE t.user_id = $1
            AND LENGTH(t.symbol) = 9 
            AND t.symbol ~ '^[0-9A-Z]{9}$'
            AND clq.status = 'failed'
            AND clq.error_message IS NOT NULL
          GROUP BY clq.error_message
          ORDER BY count DESC
          LIMIT 5
        `;
        
        const errorResult = await db.query(errorQuery, [userId]);
        cusipErrors = errorResult.rows;
      }
      
      res.json({
        success: true,
        data: {
          totalTrades: parseInt(stats.total_trades),
          enrichedTrades: parseInt(stats.enriched_trades),
          pendingTrades: parseInt(stats.pending_trades),
          failedTrades: parseInt(stats.failed_trades),
          unenrichedTrades: parseInt(stats.unenriched_trades),
          unresolvedCusips: unresolvedCusips,
          cusipErrors: cusipErrors,
          tradeEnrichment: tradeEnrichment,
          completionPercentage: stats.total_trades > 0 
            ? Math.round((stats.enriched_trades / stats.total_trades) * 100)
            : 0
        }
      });

    } catch (error) {
      next(error);
    }
  },

  async forceCompleteEnrichment(req, res, next) {
    try {
      const userId = req.user.id;

      console.log(`[ENRICHMENT] Force completing all enrichment jobs for user ${userId}`);

      // Update all trades with pending or failed enrichment status to completed
      const updateQuery = `
        UPDATE trades
        SET
          enrichment_status = 'completed',
          enrichment_completed_at = CURRENT_TIMESTAMP
        WHERE user_id = $1
          AND (enrichment_status IN ('pending', 'failed') OR enrichment_status IS NULL)
        RETURNING id, symbol, enrichment_status
      `;

      const result = await db.query(updateQuery, [userId]);
      publishEnrichmentCompleted(userId, result.rows.map(row => row.id), 'force_completed', 'app.enrichment');

      // Clear any pending jobs from the job queue for this user
      const clearJobsQuery = `
        DELETE FROM job_queue
        WHERE user_id = $1
          AND type IN ('strategy_classification', 'cusip_lookup', 'news_enrichment', 'chart_enrichment')
          AND status IN ('pending', 'failed')
        RETURNING id, type
      `;

      const jobsResult = await db.query(clearJobsQuery, [userId]);

      console.log(`[ENRICHMENT] Force completed ${result.rows.length} trades and cleared ${jobsResult.rows.length} jobs for user ${userId}`);

      // Get updated statistics
      const statsQuery = `
        SELECT
          COUNT(*) as total_trades,
          COUNT(CASE WHEN enrichment_status = 'completed' THEN 1 END) as enriched_trades,
          COUNT(CASE WHEN enrichment_status = 'pending' THEN 1 END) as pending_trades,
          COUNT(CASE WHEN enrichment_status = 'failed' THEN 1 END) as failed_trades
        FROM trades
        WHERE user_id = $1
      `;

      const statsResult = await db.query(statsQuery, [userId]);
      const stats = statsResult.rows[0];

      res.json({
        success: true,
        message: `Force completed enrichment for ${result.rows.length} trades`,
        forceCompletedTrades: result.rows.length,
        forceCompletedJobs: jobsResult.rows.length,
        data: {
          tradesUpdated: result.rows.length,
          jobsCleared: jobsResult.rows.length,
          updatedTrades: result.rows.map(r => ({ id: r.id, symbol: r.symbol })),
          clearedJobs: jobsResult.rows.map(j => ({ id: j.id, type: j.type })),
          statistics: {
            totalTrades: parseInt(stats.total_trades),
            enrichedTrades: parseInt(stats.enriched_trades),
            pendingTrades: parseInt(stats.pending_trades),
            failedTrades: parseInt(stats.failed_trades)
          }
        }
      });

    } catch (error) {
      console.error('[ENRICHMENT ERROR] Force complete enrichment failed:', error);
      next(error);
    }
  },

  // Clears the import warnings flag on a trade once the user has looked at it.
  async dismissImportWarnings(req, res, next) {
    try {
      const result = await db.query(
        `UPDATE trades
         SET import_warnings = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND user_id = $2
         RETURNING id`,
        [req.params.id, req.user.id]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Trade not found' });
      }
      res.json({ success: true, id: result.rows[0].id });
    } catch (error) {
      next(error);
    }
  },

  async updateTradeHealthData(req, res, next) {
    try {
      const tradeId = req.params.id;
      const heartRate = req.body.heart_rate ?? req.body.heartRate;
      const sleepScore = req.body.sleep_score ?? req.body.sleepScore;
      const sleepHours = req.body.sleep_hours ?? req.body.sleepHours;
      const stressLevel = req.body.stress_level ?? req.body.stressLevel;

      // Validate trade belongs to user
      const tradeCheck = await db.query(
        'SELECT id FROM trades WHERE id = $1 AND user_id = $2',
        [tradeId, req.user.id]
      );

      if (tradeCheck.rows.length === 0) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Update trade with health data
      const query = `
        UPDATE trades
        SET heart_rate = $1, sleep_score = $2, sleep_hours = $3, stress_level = $4, updated_at = CURRENT_TIMESTAMP
        WHERE id = $5 AND user_id = $6
        RETURNING *
      `;

      const result = await db.query(query, [
        heartRate || null,
        sleepScore || null,
        sleepHours || null,
        stressLevel || null,
        tradeId,
        req.user.id
      ]);

      logger.info(`Updated health data for trade ${tradeId} for user ${req.user.id}`);

      res.json({
        success: true,
        trade: result.rows[0]
      });

    } catch (error) {
      logger.logError('Error updating trade health data:', error);
      next(error);
    }
  },

  async bulkUpdateHealthData(req, res, next) {
    try {
      const { trades } = req.body; // Array of trade updates with snake_case health fields

      if (!Array.isArray(trades) || trades.length === 0) {
        return res.status(400).json({ error: 'Trades array is required' });
      }

      let updatedCount = 0;
      const errors = [];

      // Parse and validate the requested updates up front
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const parsedUpdates = [];
      for (const tradeUpdate of trades) {
        const tradeId = tradeUpdate.trade_id ?? tradeUpdate.tradeId;
        const heartRate = tradeUpdate.heart_rate ?? tradeUpdate.heartRate;
        const sleepScore = tradeUpdate.sleep_score ?? tradeUpdate.sleepScore;
        const sleepHours = tradeUpdate.sleep_hours ?? tradeUpdate.sleepHours;
        const stressLevel = tradeUpdate.stress_level ?? tradeUpdate.stressLevel;

        if (typeof tradeId !== 'string' || !uuidRegex.test(tradeId)) {
          errors.push({ tradeId, error: `invalid input syntax for type uuid: "${tradeId}"` });
          continue;
        }

        parsedUpdates.push({
          tradeId,
          normalizedId: tradeId.toLowerCase(),
          heartRate: heartRate || null,
          sleepScore: sleepScore || null,
          sleepHours: sleepHours || null,
          stressLevel: stressLevel || null
        });
      }

      // Single ownership check for all requested trades
      let ownedIds = new Set();
      if (parsedUpdates.length > 0) {
        const ownedResult = await db.query(
          'SELECT id FROM trades WHERE id = ANY($1::uuid[]) AND user_id = $2',
          [parsedUpdates.map(u => u.tradeId), req.user.id]
        );
        ownedIds = new Set(ownedResult.rows.map(row => row.id));
      }

      // Last occurrence per trade id wins, matching the old sequential updates
      const updatesById = new Map();
      for (const parsedUpdate of parsedUpdates) {
        if (!ownedIds.has(parsedUpdate.normalizedId)) {
          errors.push({ tradeId: parsedUpdate.tradeId, error: 'Trade not found' });
          continue;
        }
        updatesById.set(parsedUpdate.normalizedId, parsedUpdate);
        updatedCount++;
      }

      if (updatesById.size > 0) {
        // Single multi-row update via VALUES join
        const valueRows = [];
        const params = [req.user.id];
        let paramIndex = 2;
        for (const row of updatesById.values()) {
          valueRows.push(`($${paramIndex}::uuid, $${paramIndex + 1}::numeric, $${paramIndex + 2}::numeric, $${paramIndex + 3}::numeric, $${paramIndex + 4}::numeric)`);
          params.push(row.normalizedId, row.heartRate, row.sleepScore, row.sleepHours, row.stressLevel);
          paramIndex += 5;
        }

        await db.query(
          `UPDATE trades
           SET heart_rate = v.heart_rate,
               sleep_score = v.sleep_score,
               sleep_hours = v.sleep_hours,
               stress_level = v.stress_level,
               updated_at = CURRENT_TIMESTAMP
           FROM (VALUES ${valueRows.join(', ')}) AS v(trade_id, heart_rate, sleep_score, sleep_hours, stress_level)
           WHERE trades.id = v.trade_id AND trades.user_id = $1`,
          params
        );

        // Invalidate analytics cache once for this trade mutation
        await AnalyticsCache.invalidate(req.user.id);
      }

      logger.info(`Bulk updated ${updatedCount} trades with health data for user ${req.user.id}`);

      res.json({
        success: true,
        updatedCount,
        totalRequested: trades.length,
        errors: errors.length > 0 ? errors : undefined
      });

    } catch (error) {
      logger.logError('Error bulk updating trade health data:', error);
      next(error);
    }
  },

  // Get expired options that are still marked as open
  async getExpiredOptions(req, res, next) {
    try {
      const today = new Date().toISOString().split('T')[0];

      const query = `
        SELECT
          id, symbol, underlying_symbol, quantity, entry_price, entry_time,
          strike_price, expiration_date, option_type, contract_size,
          side, strategy, notes
        FROM trades
        WHERE user_id = $1
          AND ${realTradeSql()} AND instrument_type = 'option'
          AND exit_time IS NULL
          AND expiration_date < $2
        ORDER BY expiration_date DESC, symbol
      `;

      const result = await db.query(query, [req.user.id, today]);

      logger.info(`Found ${result.rows.length} expired options for user ${req.user.id}`);

      res.json({
        success: true,
        count: result.rows.length,
        expiredOptions: result.rows
      });

    } catch (error) {
      logger.logError('Error fetching expired options:', error);
      next(error);
    }
  },

  // Auto-close expired options (bulk operation)
  async autoCloseExpiredOptions(req, res, next) {
    try {
      const { dryRun = false } = req.body;
      const today = new Date().toISOString().split('T')[0];
      const closedAt = new Date();

      // Check if user has auto-close expired options enabled
      const settingsQuery = `
        SELECT auto_close_expired_options
        FROM user_settings
        WHERE user_id = $1
      `;
      const settingsResult = await db.query(settingsQuery, [req.user.id]);

      // Default to true if no settings found (backwards compatibility)
      const autoCloseEnabled = settingsResult.rows.length === 0 ||
                               settingsResult.rows[0].auto_close_expired_options !== false;

      if (!autoCloseEnabled) {
        return res.json({
          success: true,
          message: 'Auto-close expired options is disabled in user settings',
          closedCount: 0,
          dryRun,
          settingDisabled: true
        });
      }

      // First, get all expired options for this user
      const findQuery = `
        SELECT id, symbol, expiration_date, quantity, entry_price, contract_size
        FROM trades
        WHERE user_id = $1
          AND ${realTradeSql()} AND instrument_type = 'option'
          AND exit_time IS NULL
          AND expiration_date < $2
        ORDER BY expiration_date DESC
      `;

      const expiredOptions = await db.query(findQuery, [req.user.id, today]);

      if (expiredOptions.rows.length === 0) {
        return res.json({
          success: true,
          message: 'No expired options found to close',
          closedCount: 0,
          dryRun
        });
      }

      logger.info(`Found ${expiredOptions.rows.length} expired options for user ${req.user.id}. Dry run: ${dryRun}`);

      if (dryRun) {
        return res.json({
          success: true,
          message: `Would close ${expiredOptions.rows.length} expired option(s)`,
          closedCount: 0,
          dryRun: true,
          options: expiredOptions.rows.map(opt => ({
            id: opt.id,
            symbol: opt.symbol,
            expirationDate: opt.expiration_date,
            quantity: opt.quantity
          }))
        });
      }

      // Auto-close all expired options
      // Note: For LONG options expiring worthless, P&L = -entry_price (total loss)
      //       For SHORT options expiring worthless, P&L = +entry_price (total gain - seller keeps premium)
      const updateQuery = `
        UPDATE trades
        SET
          exit_time = expiration_date + INTERVAL '16 hours',  -- Set to 4 PM ET on expiration day
          exit_price = 0,  -- Expired worthless
          pnl = CASE
            WHEN side = 'long' THEN -(entry_price * quantity * COALESCE(contract_size, 100))
            WHEN side = 'short' THEN (entry_price * quantity * COALESCE(contract_size, 100))
            ELSE -(entry_price * quantity * COALESCE(contract_size, 100))
          END,
          pnl_percent = CASE
            WHEN side = 'long' THEN -100.0
            WHEN side = 'short' THEN 100.0
            ELSE -100.0
          END,
          auto_closed = true,
          auto_close_reason = 'option expired worthless',
          updated_at = $1
        WHERE user_id = $2
          AND ${realTradeSql()} AND instrument_type = 'option'
          AND exit_time IS NULL
          AND expiration_date < $3
        RETURNING id, symbol, expiration_date, side
      `;

      const result = await db.query(updateQuery, [closedAt, req.user.id, today]);

      logger.info(`Auto-closed ${result.rows.length} expired options for user ${req.user.id}`, 'app');

      res.json({
        success: true,
        message: `Successfully auto-closed ${result.rows.length} expired option(s)`,
        closedCount: result.rows.length,
        closedTrades: result.rows
      });

    } catch (error) {
      logger.logError('Error auto-closing expired options:', error);
      next(error);
    }
  },

  /**
   * Calculate quality grade for a single trade
   */
  async calculateTradeQuality(req, res, next) {
    try {
      const { id } = req.params;
      const tradeQualityService = require('../services/tradeQuality.service');

      // Fetch the trade
      const trade = await Trade.findById(id, req.user.id);
      if (!trade) {
        return res.status(404).json({ error: 'Trade not found' });
      }

      // Futures are not gradeable - no futures market data from our providers
      if (trade.instrument_type === 'future') {
        return res.status(400).json({
          error: 'Setup quality grading is not available for futures trades.'
        });
      }

      // Calculate quality with user's custom weights and existing news sentiment
      const quality = await tradeQualityService.calculateQuality(
        trade.symbol,
        trade.entry_time,
        trade.entry_price,
        trade.side,
        req.user.id,
        trade.news_sentiment,
        {
          instrumentType: trade.instrument_type,
          underlyingSymbol: trade.underlying_symbol,
          strikePrice: trade.strike_price,
          expirationDate: trade.expiration_date,
          optionType: trade.option_type
        }
      );

      if (!quality || !quality.grade) {
        if (quality?.metrics) {
          await db.query(
            `UPDATE trades
             SET quality_grade = NULL,
                 quality_score = NULL,
                 quality_metrics = $1
             WHERE id = $2 AND user_id = $3`,
            [JSON.stringify(quality.metrics), id, req.user.id]
          );
        }

        return res.status(400).json({
          error: quality?.message || 'Unable to calculate quality. Not enough market data is available for this symbol, or the market data API is unavailable.',
          reason: quality?.reason,
          coverage: quality?.coverage,
          minimumCoverage: quality?.minimumCoverage,
          missingMetrics: quality?.missingMetrics,
          provider: quality?.provider,
          quality: quality?.metrics ? quality : undefined
        });
      }

      // Update trade with quality data
      const updateQuery = `
        UPDATE trades
        SET quality_grade = $1,
            quality_score = $2,
            quality_metrics = $3
        WHERE id = $4 AND user_id = $5
        RETURNING *
      `;

      const result = await db.query(updateQuery, [
        quality.grade,
        quality.score,
        JSON.stringify(quality.metrics),
        id,
        req.user.id
      ]);

      logger.info(`Calculated quality for trade ${id}: ${quality.grade} (${quality.score}/5.0) for ${trade.symbol}`);

      res.json({
        success: true,
        trade: result.rows[0],
        quality
      });

    } catch (error) {
      logger.logError('Error calculating trade quality:', error);
      next(error);
    }
  },

  /**
   * Calculate quality grades for multiple trades (batch)
   */
  async calculateBatchQuality(req, res, next) {
    try {
      const { tradeIds } = req.body;
      const tradeQualityService = require('../services/tradeQuality.service');

      if (!Array.isArray(tradeIds) || tradeIds.length === 0) {
        return res.status(400).json({ error: 'tradeIds must be a non-empty array' });
      }

      // Fetch trades (futures excluded - not gradeable)
      const tradesQuery = `
        SELECT id, user_id, symbol, entry_time, entry_price, side, news_sentiment,
               instrument_type, underlying_symbol, strike_price, expiration_date, option_type
        FROM trades
        WHERE id = ANY($1) AND user_id = $2
          AND (instrument_type IS NULL OR instrument_type != 'future')
      `;
      const tradesResult = await db.query(tradesQuery, [tradeIds, req.user.id]);

      if (tradesResult.rows.length === 0) {
        return res.status(404).json({ error: 'No trades found' });
      }

      // Calculate quality for each trade
      const results = await tradeQualityService.calculateBatchQuality(tradesResult.rows);

      // Update trades with quality data
      const updates = [];
      for (const result of results) {
        if (result.quality && (result.quality.grade || result.quality.metrics)) {
          const updateQuery = `
            UPDATE trades
            SET quality_grade = $1,
                quality_score = $2,
                quality_metrics = $3
            WHERE id = $4 AND user_id = $5
          `;
          updates.push(
            db.query(updateQuery, [
              result.quality.grade,
              result.quality.score,
              JSON.stringify(result.quality.metrics),
              result.tradeId,
              req.user.id
            ])
          );
        }
      }

      await Promise.all(updates);

      logger.info(`Calculated quality for ${updates.length} trades for user ${req.user.id}`, 'app');

      res.json({
        success: true,
        message: `Quality calculated or updated for ${updates.length} trade(s)`,
        results: results.map(r => ({
          tradeId: r.tradeId,
          grade: r.quality?.grade,
          score: r.quality?.score,
          reason: r.quality?.reason,
          coverage: r.quality?.coverage,
          minimumCoverage: r.quality?.minimumCoverage,
          missingMetrics: r.quality?.missingMetrics
        }))
      });

    } catch (error) {
      logger.logError('Error calculating batch quality:', error);
      next(error);
    }
  },

  /**
   * Calculate quality for all user trades (async job)
   */
  async calculateAllTradesQuality(req, res, next) {
    try {
      const tradeQualityService = require('../services/tradeQuality.service');

      // Get all gradeable trades for user (futures excluded - not gradeable)
      const tradesQuery = `
        SELECT id, user_id, symbol, entry_time, entry_price, side, news_sentiment,
               instrument_type, underlying_symbol, strike_price, expiration_date, option_type
        FROM trades
        WHERE user_id = $1
          AND (instrument_type IS NULL OR instrument_type != 'future')
        ORDER BY entry_time DESC
      `;
      const tradesResult = await db.query(tradesQuery, [req.user.id]);

      if (tradesResult.rows.length === 0) {
        return res.json({
          success: true,
          message: 'No trades found to calculate quality for'
        });
      }

      logger.info(`Starting quality calculation for ${tradesResult.rows.length} trades for user ${req.user.id}`, 'app');

      // Start async processing (don't await)
      setImmediate(async () => {
        try {
          const results = await tradeQualityService.calculateBatchQuality(tradesResult.rows);

          const updates = [];
          for (const result of results) {
            if (result.quality && (result.quality.grade || result.quality.metrics)) {
              const updateQuery = `
                UPDATE trades
                SET quality_grade = $1,
                    quality_score = $2,
                    quality_metrics = $3
                WHERE id = $4 AND user_id = $5
              `;
              updates.push(
                db.query(updateQuery, [
                  result.quality.grade,
                  result.quality.score,
                  JSON.stringify(result.quality.metrics),
                  result.tradeId,
                  req.user.id
                ])
              );
            }
          }

          await Promise.all(updates);

          logger.info(`Completed quality calculation for ${updates.length} trades for user ${req.user.id}`, 'app');
        } catch (error) {
          logger.logError('Error in async quality calculation:', error);
        }
      });

      // Return immediately
      res.json({
        success: true,
        message: `Quality calculation started for ${tradesResult.rows.length} trade(s). This may take a few minutes.`,
        totalTrades: tradesResult.rows.length
      });

    } catch (error) {
      logger.logError('Error starting quality calculation:', error);
      next(error);
    }
  },

  /**
   * Repair trades with inconsistent data
   * Detects trades where exit_price is set but executions don't show closing transactions
   * This can happen due to import bugs or data corruption
   */
  repairInconsistentTrades: async (req, res, next) => {
    try {
      const { dryRun = true, tradeId } = req.query;
      const isDryRun = dryRun === 'true' || dryRun === true;

      logger.info(`[REPAIR] Starting trade repair for user ${req.user.id}. Dry run: ${isDryRun}`, 'app');

      // Find trades that may have inconsistent data
      // These are trades where:
      // 1. exit_price is set (non-null)
      // 2. executions exist
      // 3. But the position based on executions is NOT zero (meaning trade should be open)
      let query = `
        SELECT
          t.id,
          t.symbol,
          t.side,
          t.quantity,
          t.entry_price,
          t.exit_price,
          t.pnl,
          t.executions,
          t.trade_date,
          t.instrument_type
        FROM trades t
        WHERE t.user_id = $1
          AND ${realTradeSql('t')} AND t.exit_price IS NOT NULL
          AND t.executions IS NOT NULL
          AND jsonb_array_length(t.executions) > 0
      `;

      const params = [req.user.id];

      // If specific trade ID provided, only check that trade
      if (tradeId) {
        query += ` AND t.id = $2`;
        params.push(tradeId);
      }

      const result = await db.query(query, params);
      const tradesToCheck = result.rows;

      logger.info(`[REPAIR] Found ${tradesToCheck.length} trades to check for user ${req.user.id}`, 'app');

      const inconsistentTrades = [];

      for (const trade of tradesToCheck) {
        // Calculate net position from executions
        let netPosition = 0;
        const executions = trade.executions || [];

        // Determine entry and exit actions based on trade side
        // For LONG: buy = entry (+), sell = exit (-)
        // For SHORT: sell = entry (-), buy = exit (+)
        for (const exec of executions) {
          const action = (exec.action || exec.side || '').toLowerCase();
          const quantity = Math.abs(parseFloat(exec.quantity) || 0);

          if (action === 'buy' || action === 'long') {
            netPosition += quantity;
          } else if (action === 'sell' || action === 'short') {
            netPosition -= quantity;
          }
        }

        // For a closed trade, netPosition should be 0
        // If it's not 0, the trade should be "open" (exit_price should be NULL)
        if (Math.abs(netPosition) > 0.001) { // Use small threshold for floating point comparison
          inconsistentTrades.push({
            id: trade.id,
            symbol: trade.symbol,
            side: trade.side,
            quantity: trade.quantity,
            entryPrice: trade.entry_price,
            exitPrice: trade.exit_price,
            pnl: trade.pnl,
            netPosition: netPosition,
            executionCount: executions.length,
            tradeDate: trade.trade_date,
            issue: `Position should be open (net: ${netPosition}) but has exit_price set`
          });
        }
      }

      logger.info(`[REPAIR] Found ${inconsistentTrades.length} inconsistent trades for user ${req.user.id}`, 'app');

      if (!isDryRun && inconsistentTrades.length > 0) {
        // Fix the inconsistent trades by clearing exit_price, exit_time, and pnl
        const updateQuery = `
          UPDATE trades
          SET
            exit_price = NULL,
            exit_time = NULL,
            pnl = NULL,
            pnl_percent = NULL,
            notes = COALESCE(notes, '') || ' | [REPAIRED] Exit data cleared - position was open based on executions',
            updated_at = NOW()
          WHERE id = ANY($1::uuid[])
            AND user_id = $2
          RETURNING id, symbol
        `;

        const tradeIds = inconsistentTrades.map(t => t.id);
        const updateResult = await db.query(updateQuery, [tradeIds, req.user.id]);

        logger.info(`[REPAIR] Repaired ${updateResult.rows.length} trades for user ${req.user.id}`, 'app');

        await AnalyticsCache.invalidate(req.user.id);

        return res.json({
          success: true,
          message: `Repaired ${updateResult.rows.length} inconsistent trade(s)`,
          repairedCount: updateResult.rows.length,
          repairedTrades: updateResult.rows,
          dryRun: false
        });
      }

      res.json({
        success: true,
        message: isDryRun
          ? `Found ${inconsistentTrades.length} inconsistent trade(s). Run with dryRun=false to repair.`
          : 'No inconsistent trades found',
        inconsistentCount: inconsistentTrades.length,
        inconsistentTrades: inconsistentTrades,
        dryRun: isDryRun
      });

    } catch (error) {
      logger.logError('Error repairing inconsistent trades:', error);
      next(error);
    }
  }
  ,

  async deleteSampleData(req, res, next) {
    try {
      const userId = req.user.id;
      const SampleDataService = require('../services/sampleDataService');
      const result = await SampleDataService.removeForUser(userId);
      res.json({
        message: 'Sample data removed successfully',
        ...result
      });
    } catch (error) {
      logger.logError('Error deleting sample data:', error);
      next(error);
    }
  },

  async createSampleData(req, res, next) {
    try {
      const userId = req.user.id;
      const SampleDataService = require('../services/sampleDataService');
      const hasSample = await SampleDataService.hasSampleData(userId);

      if (hasSample) {
        return res.json({ message: 'Sample data already available' });
      }

      const result = await SampleDataService.createForUser(userId);
      res.status(201).json({
        message: 'Sample data created successfully',
        ...result
      });
    } catch (error) {
      logger.logError('Error creating sample data:', error);
      next(error);
    }
  },

  async checkSampleData(req, res, next) {
    try {
      const userId = req.user.id;
      const SampleDataService = require('../services/sampleDataService');
      const hasSample = await SampleDataService.hasSampleData(userId);
      res.json({ has_sample_data: hasSample });
    } catch (error) {
      logger.logError('Error checking sample data:', error);
      next(error);
    }
  }
};

module.exports = tradeController;
