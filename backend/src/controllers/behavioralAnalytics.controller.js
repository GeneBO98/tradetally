const BehavioralAnalyticsService = require('../services/behavioralAnalyticsService');
const BehavioralAnalyticsServiceV2 = require('../services/behavioralAnalyticsServiceV2');
const OverconfidenceAnalyticsService = require('../services/overconfidenceAnalyticsService');
const LossAversionAnalyticsService = require('../services/lossAversionAnalyticsService');
const TradingPersonalityService = require('../services/tradingPersonalityService');
const RevengeTradeDetector = require('../services/revengeTradeDetector');
const TierService = require('../services/tierService');
const TickDataService = require('../services/tickDataService');
const { parseTradeFilters, tradeFilterProfiles } = require('../utils/tradeFilters');
const DisciplineSimulatorService = require('../services/disciplineSimulatorService');
const SimulatorPatternSummaryService = require('../services/simulatorPatternSummaryService');
const { supportedFindings } = require('../services/simulatorFindings');
const BehaviorStoryService = require('../services/behaviorStoryService');
const SessionTimelineService = require('../services/sessionTimelineService');
const db = require('../config/database');
const ensureString = require('../utils/ensureString');
const tradeMultiplierSql = require('../utils/tradeMultiplierSql');
const { fxUsd } = require('../utils/tradeFx');
const { resolveDisplayCurrency, getRatesToDisplay, convertForDisplay } = require('../utils/displayCurrency');
const { compareRates, isGraded, worded } = require('../services/insightEvidence');

// Behavioral payloads are computed and stored in USD. These are the money
// fields the shared trades-domain naming rules do not recognise (camelCase
// analysis fields) or deliberately reject (position sizes are dollar notional
// here, not share counts).
const BEHAVIORAL_MONEY_KEYS = new Set([
  'actual_pnl', 'simulated_pnl', 'delta_pnl', 'daily_pnl', 'cumulative_pnl',
  'actual_avg_win', 'actual_avg_loss', 'median_loss', 'stop_cap_amount', 'cap_amount',
  'big_win_lock_amount', 'threshold_amount', 'big_win_threshold',
  'loss_cap_savings', 'winner_stopout_cost', 'loser_stopout_cost',
  'exit_delta_pnl', 'exit_gains_added', 'exit_upside_capped', 'gains_added', 'upside_capped', 'unit_r_amount',
  'avg_pnl', 'total_pnl', 'core_pnl', 'one_off_pnl', 'worst_loss', 'biggest_win',
  'noted_pnl', 'unnoted_pnl',
  'totalMissedProfit', 'actualMissedProfit', 'actualProfit', 'optimal',
  'withBetterEntry', 'improvement',
  'estimatedMonthlyCost', 'missedProfitPotential', 'unnecessaryLossExtension',
  'missed_profit_potential', 'unnecessary_loss_extension',
  'performanceImpact', 'driftPerformanceImpact', 'drift_performance_impact',
  'baselinePositionSize', 'peakPositionSize', 'currentPositionSize',
  'baseline_position_size', 'peak_position_size', 'position_size', 'raw_position_size',
  'streakPnl', 'subsequentTradeResult', 'totalImpact', 'additionalLoss', 'excessCost',
  'totalProfit', 'totalStreakProfit', 'totalStreakProfits', 'totalLossesAfterStreaks',
  'triggerLoss', 'triggerLossAmount', 'revengeLossAmount', 'revengeTradeResult',
  'revengePnL', 'totalRevengePnL', 'net_debit', 'net_credit',
  'net_pnl', 'other_net_pnl', 'avg_win', 'avg_loss', 'first_loss_pnl', 'follow_up_pnl'
]);

// Missed-profit amounts are keyed by the price sample they were computed from
// (priceAfter1Hour, ...), so they are identified by their parent.
const BEHAVIORAL_MONEY_PARENTS = new Set(['potentialAdditionalProfit']);

// Quote prices (entries, exits, stops, levels, candles, per-share price
// differences) stay in the
// instrument's own currency, the same way trade views show them; only P&L,
// costs and position values follow the display currency.
const BEHAVIORAL_PRICE_KEY = /price|^(improvementDollar|open|high|low|close|highs|lows|stop_loss|take_profit|stopLoss|takeProfit|actualStopLoss|recommendedStopLoss|strike)$/i;
const isBehavioralPriceKey = (key) => BEHAVIORAL_PRICE_KEY.test(key);

// Sentences generated with a dollar amount inside them.
const BEHAVIORAL_TEXT_KEYS = new Set(['message', 'reasons', 'recommendations', 'ai_recommendations', 'aiRecommendations']);

// Send a behavioral response in the user's display currency. Payloads are
// cloned first, so cached and stored analyses stay in USD.
function inDisplayCurrency(req, body) {
  return convertForDisplay(req, body, {
    moneyKeys: BEHAVIORAL_MONEY_KEYS,
    moneyParentKeys: BEHAVIORAL_MONEY_PARENTS,
    // The generic _value suffix denotes money elsewhere. Here it is a rule threshold.
    excludeKey: key => key === 'enabled_value' || isBehavioralPriceKey(key),
    moneyTextKeys: BEHAVIORAL_TEXT_KEYS,
    moneyArrayKeys: new Set(['recent_trade_pnls'])
  });
}
async function sendInDisplayCurrency(req, res, body) {
  return res.json(await inDisplayCurrency(req, body));
}

// The simulator's supported patterns, worded in the currency the user sees so
// the AI summary quotes the same amounts as the page.
function simulatorFindings(body) {
  const { data } = body;
  return data?.ready ? supportedFindings(data.diagnostics, { currency: body.display_currency, profile: data.profile }) : [];
}

/**
 * Convert one USD amount into the user's display currency. Used where an
 * amount ends up inside a rendered sentence rather than as a JSON number,
 * which is the one place the response-level money walker cannot reach.
 */
async function toDisplayAmount(userId, usdAmount) {
  try {
    const currency = await resolveDisplayCurrency(userId);
    if (currency === 'USD') return { amount: usdAmount, currency };
    const rates = await getRatesToDisplay(['USD'], currency);
    return rates.USD
      ? { amount: usdAmount * rates.USD, currency }
      : { amount: usdAmount, currency: 'USD' };
  } catch (error) {
    console.warn(`[BEHAVIORAL] Display conversion unavailable, reporting USD: ${error.message}`);
    return { amount: usdAmount, currency: 'USD' };
  }
}

function formatDisplayAmount(amount, currency) {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0
    }).format(amount);
  } catch {
    return `${currency} ${Math.round(amount)}`;
  }
}

// Shared catch-block handler: Pro-tier feature errors surface as a 403
// upgrade prompt; everything else goes to the standard error middleware.
function handleAnalyticsError(error, res, next) {
  if (error.message && error.message.includes('requires Pro tier')) {
    return res.status(403).json({
      error: 'Pro tier required',
      message: error.message,
      upgradeRequired: true
    });
  }
  next(error);
}

// Parse the common startDate/endDate/accounts query params into the
// dateFilter spec consumed by the behavioral analytics services.
function parseDateFilter(query) {
  const { startDate, endDate, accounts } = query;
  const dateFilter = {};
  if (startDate) dateFilter.startDate = startDate;
  if (endDate) dateFilter.endDate = endDate;
  if (accounts) dateFilter.accounts = ensureString(accounts).split(',');
  return dateFilter;
}

const REVENGE_PATTERN_TYPES = ['same_symbol_revenge', 'emotional_reactive_trading', 'revenge_trading'];
const DATE_ONLY_FILTER_KEYS = new Set(['startDate', 'endDate', 'symbolExact']);

function hasTradeLevelFilters(filters = {}) {
  return Object.entries(filters).some(([key, value]) => {
    if (DATE_ONLY_FILTER_KEYS.has(key)) return false;
    if (value === undefined || value === null || value === '') return false;
    return !(Array.isArray(value) && value.length === 0);
  });
}

// Revenge trades (shared rule, revengeRule.js) among the trades a WHERE
// clause selects. Detection runs over the full history; the clause only
// picks which revenge trades to count.
async function countRevengeTrades(userId, whereClause, values, extraSql = '') {
  const RevengeDetectionService = require('../services/revengeDetectionService');
  const scoped = await db.query(`SELECT t.id FROM trades t ${whereClause} ${extraSql}`, values);
  const tradeIds = scoped.rows.map(row => row.id);
  return RevengeDetectionService.revengeTradesFor(userId, tradeIds);
}

const behavioralAnalyticsController = {
  
  // Get behavioral analytics overview
  async getOverview(req, res, next) {
    try {
      const userId = req.user.id;
      const dateFilter = parseDateFilter(req.query);

      const overview = await BehavioralAnalyticsService.getBehavioralOverview(userId, dateFilter);
      let revengeTrades = null;
      try {
        const TradeQueries = require('../services/tradeQueries');
        const { whereClause, values } = await TradeQueries._buildWhereClause(userId, dateFilter);
        const revenge = await countRevengeTrades(userId, whereClause, values);
        revengeTrades = {
          count: revenge.count,
          sensitivity: revenge.sensitivity,
          rule: revenge.description.short,
          rule_full: revenge.description.full
        };
      } catch (error) {
        console.warn('[BEHAVIORAL] Revenge trade count unavailable:', error.message);
      }

      await sendInDisplayCurrency(req, res, {
        success: true,
        data: { ...overview, revenge_trades: revengeTrades }
      });
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  // Everything the Patterns tab says about a user's trades, measured live
  async getStory(req, res, next) {
    try {
      const story = await BehaviorStoryService.getStory(req.user.id, parseDateFilter(req.query));
      await sendInDisplayCurrency(req, res, { success: true, data: story });
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  // Get revenge trading analysis
  async getRevengeTradeAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      const { page, limit } = req.query;

      const dateFilter = parseDateFilter(req.query);

      const paginationOptions = {
        page: parseInt(page) || 1,
        limit: parseInt(limit) || 20
      };

      const analysis = await BehavioralAnalyticsService.getRevengeTradeAnalysis(userId, dateFilter, paginationOptions);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  async getDisciplineSimulator(req, res, next) {
    try {
      const { entry_side, entry_start, entry_end, stop_loss_percent, take_profit_percent } = req.query;
      const signals = typeof req.query.signals === 'string' ? req.query.signals.split(',') : undefined;
      const candle_replay = req.query.candle_replay === 'true';
      if ((req.query.signals !== undefined && !require('../services/strategyCandles').validSignals(signals)) ||
          (req.query.candle_replay !== undefined && (!candle_replay || !stop_loss_percent || !take_profit_percent))) {
        return res.status(400).json({ error: 'Invalid indicator or candle settings' });
      }
      const paired = stop_loss_percent !== undefined || take_profit_percent !== undefined;
      const validPercent = value => typeof value === 'string' && Number(value) >= 0.01 && Number(value) < 100;
      if (paired && (!validPercent(stop_loss_percent) || !validPercent(take_profit_percent) ||
          Number(req.query.stopCapPercent ?? 0) !== 0 || Number(req.query.stopCapMultiplier ?? 0) !== 0)) {
        return res.status(400).json({ error: 'Use a paired stop and target from 0.01% to under 100% without another cap.' });
      }
      const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if ((entry_side !== undefined && !['long', 'short'].includes(entry_side)) ||
          ((entry_start !== undefined || entry_end !== undefined) &&
           (!validTime(entry_start) || !validTime(entry_end) || entry_start === entry_end))) {
        return res.status(400).json({ error: 'Invalid strategy entry criteria' });
      }
      const { lockoutLosses, stopCapMode, stopCapPercent, stopCapMultiplier, includeMaeStopouts, excludeOneOffTickers, maxTradesPerDay,
        skipSameSymbolAfterLoss, lockInBigWinMultiplier, exitStrategy, exitParam,
        entryCutoffMinute, skipTag, skipBrokenPlaybook, skipWorstSymbol, skipWorstHour } = req.query;
      const data = await DisciplineSimulatorService.getDisciplineSimulator(req.user.id, parseTradeFilters(req.query, tradeFilterProfiles.analytics), {
        lockoutLosses, stopCapMode, stopCapPercent, stopCapMultiplier, includeMaeStopouts, excludeOneOffTickers, maxTradesPerDay,
        skipSameSymbolAfterLoss, lockInBigWinMultiplier, exitStrategy, exitParam,
        entryCutoffMinute, skipTag, skipBrokenPlaybook, skipWorstSymbol, skipWorstHour,
        entry_side, entry_start, entry_end, stop_loss_percent, take_profit_percent, signals, candle_replay: candle_replay || undefined
      });
      const body = await inDisplayCurrency(req, { success: true, data });
      if (body.data.ready) {
        try {
          body.data.pattern_summary = await SimulatorPatternSummaryService.status(req.user.id, simulatorFindings(body));
        } catch (error) {
          console.warn('[SIMULATOR_SUMMARY] Status unavailable:', error.message);
          body.data.pattern_summary = null;
        }
      }
      res.json(body);
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  // Write the AI summary of the simulator's supported patterns. The patterns
  // are recomputed here from the user's trades; nothing the browser sends ends
  // up in the prompt.
  async createDisciplineSimulatorSummary(req, res, next) {
    try {
      const data = await DisciplineSimulatorService.getDisciplineSimulator(req.user.id, parseTradeFilters(req.body || {}, tradeFilterProfiles.analytics));
      const body = await inDisplayCurrency(req, { success: true, data });
      const summary = await SimulatorPatternSummaryService.generate(req.user.id, simulatorFindings(body));
      res.json({ success: true, data: summary });
    } catch (error) {
      if (error.code && error.status) return res.status(error.status).json({ error: error.message, code: error.code });
      return handleAnalyticsError(error, res, next);
    }
  },

  // Get a personal session activity timeline for behavioral review.
  async getSessionTimeline(req, res, next) {
    try {
      const userId = req.user.id;
      const accounts = req.query.accounts
        ? ensureString(req.query.accounts).split(',').filter(Boolean)
        : [];
      const timeline = await SessionTimelineService.getSessionTimeline(userId, {
        session_date: req.query.session_date,
        start_date: req.query.start_date,
        end_date: req.query.end_date,
        accounts
      });
      await sendInDisplayCurrency(req, res, { success: true, data: timeline });
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      return handleAnalyticsError(error, res, next);
    }
  },

  // Get user behavioral settings
  async getSettings(req, res, next) {
    try {
      const userId = req.user.id;
      const settings = await BehavioralAnalyticsService.getBehavioralSettings(userId);
      const { describeRevengeRule, REVENGE_RULES } = require('../services/revengeRule');
      // Plain-language revenge rule per sensitivity, for the settings picker
      const revengeRules = Object.fromEntries(
        Object.keys(REVENGE_RULES).map(level => [level, describeRevengeRule(level).short])
      );

      res.json({
        success: true,
        data: { ...settings, revengeRules }
      });
    } catch (error) {
      next(error);
    }
  },

  // Update user behavioral settings
  async updateSettings(req, res, next) {
    try {
      const userId = req.user.id;
      const settings = req.body;

      // Validate settings structure
      if (!behavioralAnalyticsController.validateSettings(settings)) {
        return res.status(400).json({
          error: 'Invalid settings format',
          message: 'Please provide valid behavioral settings'
        });
      }

      const updatedSettings = await BehavioralAnalyticsService.updateBehavioralSettings(userId, settings);
      
      res.json({
        success: true,
        data: updatedSettings,
        message: 'Behavioral settings updated successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  // Get active alerts for user
  async getActiveAlerts(req, res, next) {
    try {
      const userId = req.user.id;
      const alerts = await BehavioralAnalyticsService.getActiveAlerts(userId);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: alerts
      });
    } catch (error) {
      next(error);
    }
  },

  // Acknowledge an alert
  async acknowledgeAlert(req, res, next) {
    try {
      const userId = req.user.id;
      const { alertId } = req.params;
      const { response } = req.body;

      const acknowledgedAlert = await BehavioralAnalyticsService.acknowledgeAlert(userId, alertId, response);
      
      if (!acknowledgedAlert) {
        return res.status(404).json({
          error: 'Alert not found',
          message: 'The specified alert was not found or does not belong to you'
        });
      }

      res.json({
        success: true,
        data: acknowledgedAlert,
        message: 'Alert acknowledged successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  // Analyze a trade for revenge trading (used internally)
  async analyzeTrade(req, res, next) {
    try {
      const userId = req.user.id;
      const { trade } = req.body;

      if (!trade) {
        return res.status(400).json({
          error: 'Missing trade data',
          message: 'Trade information is required for analysis'
        });
      }

      // record: the form sets it on submit only, so editing the entry time
      // never stores an alert
      const analysis = await RevengeTradeDetector.analyzeNewTrade(userId, trade, { record: req.body.record === true });
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      next(error);
    }
  },

  // Check if user should be blocked from trading
  async getTradeBlockStatus(req, res, next) {
    try {
      const userId = req.user.id;
      
      // Check if user has trade blocking feature
      const hasAccess = await TierService.hasFeatureAccess(userId, 'trade_blocking');
      if (!hasAccess) {
        return res.json({
          success: true,
          data: { shouldBlock: false, reason: 'feature_not_available' }
        });
      }

      // Get user settings
      const settings = await BehavioralAnalyticsService.getBehavioralSettings(userId);
      
      if (!settings.tradeBlocking?.enabled) {
        return res.json({
          success: true,
          data: { shouldBlock: false, reason: 'blocking_disabled' }
        });
      }

      // Check for recent high-severity alerts
      const activeAlerts = await BehavioralAnalyticsService.getActiveAlerts(userId);
      const blockingAlerts = activeAlerts.filter(alert => 
        alert.alert_type === 'blocking' && 
        alert.status === 'active'
      );

      if (blockingAlerts.length > 0) {
        return res.json({
          success: true,
          data: { 
            shouldBlock: true, 
            reason: 'behavioral_alert',
            alerts: blockingAlerts,
            recommendedCoolingPeriod: settings.coolingPeriod?.minutes || 30
          }
        });
      }

      res.json({
        success: true,
        data: { shouldBlock: false, reason: 'no_blocking_conditions' }
      });
    } catch (error) {
      next(error);
    }
  },

  // Get behavioral insights and recommendations
  async getInsights(req, res, next) {
    try {
      const userId = req.user.id;
      const dateFilter = parseDateFilter(req.query);

      // Get recent patterns and statistics
      const overview = await BehavioralAnalyticsService.getBehavioralOverview(userId, dateFilter);
      const revengeAnalysis = await BehavioralAnalyticsService.getRevengeTradeAnalysis(userId, dateFilter);
      
      // Generate insights based on data
      const insights = behavioralAnalyticsController.generateInsights(overview, revengeAnalysis);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: insights
      });
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  // Dashboard BehavioralAlertsCard summary. Two layers of data:
  //   1) Lightweight `derived` signals computed on the fly from the user's
  //      trades — works for everyone (free and Pro), no behavioral pipeline
  //      required. Surfaces revenge trades, hot/cold streak, position-size
  //      drift, big-loss recency.
  //   2) `pro` block: full behavioral pipeline data (patterns + alerts).
  //      Populated only when the user is on Pro and the service responds.
  //      Free users see `pro: { upgrade_required: true }` so the frontend
  //      can render the upsell.
  async getDashboardSummary(req, res, next) {
    try {
      const userId = req.user.id;

      // Mirror the trade-list/analytics filter shape so dashboard filters
      // (tags, strategies, accounts, date range, etc.) flow through to the
      // derived-signal SQL via TradeQueries._buildWhereClause.
      const {
        startDate, endDate, symbol, symbolExact, sector, strategy, tags,
        strategies, setups, sectors,
        side, minPrice, maxPrice, minQuantity, maxQuantity,
        status, minPnl, maxPnl, broker, brokers, importId, accounts, hasNews,
        holdTime, daysOfWeek, instrumentTypes, optionTypes, qualityGrades
      } = req.query;

      const filters = {
        startDate,
        endDate,
        symbol,
        symbolExact: symbolExact === 'true',
        sector,
        strategy,
        tags: tags ? ensureString(tags).split(',').map(t => t.trim()).filter(Boolean) : undefined,
        strategies: strategies ? ensureString(strategies).split(',') : undefined,
        setups: setups ? ensureString(setups).split(',') : undefined,
        sectors: sectors ? ensureString(sectors).split(',') : undefined,
        side,
        minPrice,
        maxPrice,
        minQuantity,
        maxQuantity,
        status,
        minPnl,
        maxPnl,
        broker: broker || undefined,
        brokers: brokers || undefined,
        importId,
        accounts: accounts ? ensureString(accounts).split(',') : undefined,
        hasNews,
        holdTime,
        daysOfWeek: daysOfWeek ? ensureString(daysOfWeek).split(',').map(d => parseInt(d)) : undefined,
        instrumentTypes: instrumentTypes ? ensureString(instrumentTypes).split(',') : undefined,
        optionTypes: optionTypes ? ensureString(optionTypes).split(',') : undefined,
        qualityGrades: qualityGrades ? ensureString(qualityGrades).split(',') : undefined
      };

      // Win/loss streaks parse the query exactly like GET /trades/analytics,
      // so the Risk Signals counts equal the dashboard ribbon and Momentum card.
      const streakFilters = {
        ...parseTradeFilters(req.query, tradeFilterProfiles.analytics),
        includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1'
      };

      // Run Layer 1 (trade-derived signals) and Layer 2 (Pro behavioral pipeline) in parallel
      const derivedPromise = behavioralAnalyticsController
        .computeDerivedRiskSignals(userId, filters, { streakFilters })
        .catch(err => {
          console.warn('[BEHAVIORAL] derived signals failed:', err.message);
          return null;
        });

      const proBlockPromise = (async () => {
        try {
          const TierService = require('../services/tierService');
          const billingEnabled = await TierService.isBillingEnabled();
          const tier = billingEnabled ? await TierService.getUserTier(userId) : 'pro';

          if (tier !== 'pro') {
            return { available: false, upgrade_required: true };
          }

          // Same trades as the derived signals: dashboard filters plus the
          // 180-day default window. Revenge patterns are left out because the
          // derived "Revenge trades" row already reports them.
          const [patterns, alerts] = await Promise.all([
            behavioralAnalyticsController.getFilteredPatternSummary(userId, filters).catch(() => []),
            behavioralAnalyticsController.getFilteredActiveAlerts(userId, filters).catch(() => [])
          ]);

          const topAlert = (alerts && alerts.length > 0) ? alerts[0] : null;
          const signals = patterns.map(p => ({
            pattern_type: p.pattern_type,
            total_occurrences: parseInt(p.total_occurrences) || 0,
            high_severity_count: parseInt(p.high_severity_count) || 0,
            last_occurrence: p.last_occurrence
          })).slice(0, 3);

          return {
            available: true,
            active_alert: topAlert ? {
              id: topAlert.id,
              alert_type: topAlert.alert_type,
              pattern_type: topAlert.pattern_type,
              severity: topAlert.pattern_severity || topAlert.severity,
              title: topAlert.title,
              message: topAlert.message,
              created_at: topAlert.created_at
            } : null,
            active_alert_count: alerts ? alerts.length : 0,
            signals
          };
        } catch (err) {
          console.warn('[BEHAVIORAL] pro pipeline lookup failed:', err.message);
          return { available: false };
        }
      })();

      const [derived, proBlock] = await Promise.all([derivedPromise, proBlockPromise]);

      // Combine for top-level convenience fields the existing frontend
      // already reads. Derived signals fill in when no Pro alert/signals.
      const proSignals = proBlock?.signals || [];
      const hasProData = !!(proBlock?.active_alert || proSignals.length > 0);
      const derivedSignals = derived?.signals || [];
      const allClear = !hasProData && derivedSignals.length === 0;

      return res.json({
        success: true,
        data: {
          // Top-level fields kept for the existing frontend contract.
          active_alert: proBlock?.active_alert || null,
          active_alert_count: proBlock?.active_alert_count || 0,
          signals: proSignals,
          all_clear: allClear,
          // New fields.
          derived,                 // { signals: [...], summary: {...} }
          pro: proBlock            // { available, active_alert?, ... } | { available:false, upgrade_required:true }
        }
      });
    } catch (error) {
      return handleAnalyticsError(error, res, next);
    }
  },

  // Rows linked to a trade count when that trade passes the dashboard
  // filters (180-day default window, like the derived signals). Unlinked rows
  // fall back to their own timestamp and drop out under trade-level filters
  // such as tags or symbols, which they cannot be matched against.
  async buildPatternScope(userId, filters = {}, timestampColumn) {
    const TradeQueries = require('../services/tradeQueries');
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, filters);
    const params = [...values];
    const windowClause = !filters.startDate ? `AND t.trade_date >= CURRENT_DATE - INTERVAL '180 days'` : '';
    const tradeScopeSql = `SELECT t.id::text FROM trades t ${whereClause} ${windowClause}`;
    if (hasTradeLevelFilters(filters)) {
      return { params, tradeScopeSql, unlinkedSql: 'FALSE' };
    }

    // Bind the dates only when the SQL uses them
    let lowerBound = `CURRENT_DATE - INTERVAL '180 days'`;
    if (filters.startDate) {
      params.push(filters.startDate);
      lowerBound = `$${params.length}::date`;
    }
    let upperBound = '';
    if (filters.endDate) {
      params.push(filters.endDate);
      upperBound = `AND ${timestampColumn} < $${params.length}::date + 1`;
    }
    return {
      params,
      tradeScopeSql,
      unlinkedSql: `(${timestampColumn} >= ${lowerBound} ${upperBound})`
    };
  },

  async getFilteredPatternSummary(userId, filters = {}) {
    const scope = await behavioralAnalyticsController.buildPatternScope(userId, filters, 'bp.detected_at');
    const params = [...scope.params, REVENGE_PATTERN_TYPES];
    const result = await db.query(`
      SELECT
        bp.pattern_type,
        COUNT(*)::int AS total_occurrences,
        COUNT(*) FILTER (WHERE bp.severity = 'high')::int AS high_severity_count,
        MAX(bp.detected_at) AS last_occurrence
      FROM behavioral_patterns bp
      WHERE bp.user_id = $1
        AND bp.pattern_type <> ALL($${params.length}::text[])
        AND CASE
          WHEN bp.trigger_trade_id IS NOT NULL THEN bp.trigger_trade_id::text IN (${scope.tradeScopeSql})
          ELSE ${scope.unlinkedSql}
        END
      GROUP BY bp.pattern_type
      ORDER BY total_occurrences DESC
    `, params);
    return result.rows;
  },

  async getFilteredActiveAlerts(userId, filters = {}) {
    const scope = await behavioralAnalyticsController.buildPatternScope(userId, filters, 'ba.created_at');
    const linkedTrade = `COALESCE(bp.trigger_trade_id::text, ba.alert_data->>'triggerTradeId')`;
    const result = await db.query(`
      SELECT ba.*, bp.pattern_type, bp.severity AS pattern_severity
      FROM behavioral_alerts ba
      LEFT JOIN behavioral_patterns bp ON ba.pattern_id = bp.id
      WHERE ba.user_id = $1
        AND ba.status = 'active'
        AND (ba.expires_at IS NULL OR ba.expires_at > CURRENT_TIMESTAMP)
        AND CASE
          WHEN ${linkedTrade} IS NOT NULL THEN ${linkedTrade} IN (${scope.tradeScopeSql})
          ELSE ${scope.unlinkedSql}
        END
      ORDER BY ba.created_at DESC
    `, scope.params);
    return result.rows;
  },

  // Compute lightweight risk signals from the user's trades. No external
  // services, no heavy pipeline — just SQL over the trades table. Returns
  // an array of signal objects sorted by severity. The card always has
  // something useful to render when the user has trade history: if no
  // risk thresholds fire, we still emit at least one informational signal
  // about their current state so "all clear" actually means something.
  async computeDerivedRiskSignals(userId, filters = {}, { streakFilters = filters } = {}) {
    const db = require('../config/database');
    const TradeQueries = require('../services/tradeQueries');
    const signals = [];

    // Apply the user's dashboard filter spec (tags, strategies, accounts, etc.)
    // via the canonical WHERE builder so signals stay consistent with the
    // trade list and analytics. Default to a 180-day floor only when no
    // explicit startDate is supplied — keeps existing default-window behavior.
    const { whereClause: userWhere, values } = await TradeQueries._buildWhereClause(
      userId,
      filters
    );
    const defaultWindowClause = !filters.startDate
      ? `AND t.trade_date >= CURRENT_DATE - INTERVAL '180 days'`
      : '';

    // Win/loss streaks come from the canonical calculation (signal 2 below);
    // start it now so it runs alongside the context query.
    const streaksPromise = TradeQueries.getStreaks(userId, streakFilters).catch(err => {
      console.warn('[BEHAVIORAL] streaks failed:', err.message);
      return null;
    });

    // 180-day window so signals work for demo / sparse-recent-activity users.
    // Everything below uses the full window for stability.
    const ctx = await db.query(`
      WITH closed AS (
        SELECT
          -- Amounts are normalized to USD here, once, so every signal below
          -- (streak P&L, average loss, notional sizing) compares like with
          -- like even when some rows are still in their original currency.
          t.id, t.trade_date, t.entry_time, t.exit_time,
          ${fxUsd('pnl', 't')} AS pnl,
          t.quantity, t.side,
          t.symbol, t.strategy,
          ABS(t.quantity * ${fxUsd('entry_price', 't')} * ${tradeMultiplierSql('t')})::numeric AS notional
        FROM trades t
        ${userWhere}
          AND t.exit_price IS NOT NULL
          AND t.pnl IS NOT NULL
          ${defaultWindowClause}
        ORDER BY t.trade_date DESC, t.entry_time DESC
      ),
      recent30 AS (
        SELECT * FROM closed WHERE trade_date >= CURRENT_DATE - INTERVAL '30 days'
      ),
      daily AS (
        SELECT trade_date,
               COALESCE(SUM(pnl), 0)::numeric AS day_pnl,
               COUNT(*)::integer AS day_trades
        FROM closed
        GROUP BY trade_date
        ORDER BY trade_date
      )
      SELECT
        (SELECT COUNT(*) FROM closed)::integer AS recent_count,
        (SELECT COUNT(*) FROM recent30)::integer AS r30_count,
        (SELECT COUNT(*) FILTER (WHERE pnl > 0) FROM recent30)::integer AS r30_wins,
        (SELECT COUNT(*) FILTER (WHERE pnl < 0) FROM recent30)::integer AS r30_losses,
        (SELECT COALESCE(SUM(pnl), 0) FROM recent30)::numeric AS r30_pnl,
        (SELECT COALESCE(AVG(ABS(pnl)), 0) FROM closed WHERE pnl < 0)::numeric AS avg_loss,
        (SELECT COALESCE(AVG(notional), 0) FROM closed)::numeric AS avg_notional,
        (SELECT COALESCE(AVG(notional), 0) FROM closed
          WHERE trade_date >= CURRENT_DATE - INTERVAL '14 days')::numeric AS recent_avg_notional,
        (SELECT pnl FROM closed ORDER BY trade_date DESC, exit_time DESC NULLS LAST LIMIT 1) AS last_pnl,
        (SELECT json_agg(json_build_object('day', trade_date, 'pnl', day_pnl, 'count', day_trades)
                ORDER BY trade_date)
          FROM daily) AS daily_rows
    `, values);
    const row = ctx.rows[0] || {};
    const recentCount = parseInt(row.recent_count) || 0;

    // Need at least some history to compute anything meaningful.
    if (recentCount < 10) {
      return { signals: [], summary: { recent_trades: recentCount, ready: false } };
    }

    const avgLoss = parseFloat(row.avg_loss) || 0;
    const avgNotional = parseFloat(row.avg_notional) || 0;
    const recentAvgNotional = parseFloat(row.recent_avg_notional) || 0;
    const daily = Array.isArray(row.daily_rows) ? row.daily_rows : [];
    const r30Count = parseInt(row.r30_count) || 0;
    const r30Wins = parseInt(row.r30_wins) || 0;
    const r30Losses = parseInt(row.r30_losses) || 0;
    const r30Pnl = parseFloat(row.r30_pnl) || 0;
    const r30WinRate = r30Count > 0 ? (r30Wins / r30Count) * 100 : null;

    // --- 1. Revenge trades under the shared rule (revengeRule.js).
    try {
      const revenge = await countRevengeTrades(
        userId,
        userWhere,
        values,
        `AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL ${defaultWindowClause}`
      );
      const hits = revenge.count;
      if (hits >= 1) {
        signals.push({
          key: 'revenge_trades',
          label: 'Revenge trades',
          severity: hits >= 8 ? 'high' : hits >= 4 ? 'medium' : 'low',
          value: hits,
          unit: revenge.description.short,
          message: `${hits} trade${hits === 1 ? '' : 's'} in this period match${hits === 1 ? 'es' : ''} your revenge rule at ${revenge.sensitivity} sensitivity.`
        });
      }
    } catch (err) {
      console.warn('[BEHAVIORAL] revenge trade count failed:', err.message);
    }

    // --- 2. Win/loss streaks, by day and by trade.
    // Canonical counts (services/winLossStreaks.js) under the dashboard's
    // filters, so these match the ribbon and Momentum card exactly: final exit
    // day in the user's timezone, breakeven trades/days skipped, and no
    // 180-day floor or trade cap. The two are independent - a single bad day
    // can hide a long losing run inside it.
    const streaks = await streaksPromise;
    const dayRun = streaks?.byDay?.current || { type: null, length: 0 };
    const tradeRun = streaks?.byTrade?.current || { type: null, length: 0 };

    const streak = dayRun.length;
    if (dayRun.type === 'win' && streak >= 4) {
      signals.push({
        key: 'hot_streak',
        label: 'Winning-day streak',
        severity: streak >= 7 ? 'high' : 'medium',
        value: streak,
        unit: 'winning days in a row',
        message: `${streak} winning days in a row. Check that your position size on the next entry matches your normal size.`
      });
    } else if (dayRun.type === 'loss' && streak >= 2) {
      signals.push({
        key: 'cold_streak',
        label: 'Losing-day streak',
        severity: streak >= 4 ? 'high' : 'medium',
        value: streak,
        unit: 'losing days in a row',
        message: `${streak} losing days in a row. Review these days' trades against your plan before the next session.`
      });
    }

    const tradeStreak = tradeRun.length;
    if (tradeRun.type === 'win' && tradeStreak >= 5) {
      signals.push({
        key: 'hot_trade_streak',
        label: 'Hot trade streak',
        severity: tradeStreak >= 10 ? 'high' : 'medium',
        value: tradeStreak,
        unit: 'winning trades in a row',
        message: `${tradeStreak} winning trades in a row. Check that the next entry follows your plan and your normal size.`
      });
    } else if (tradeRun.type === 'loss' && tradeStreak >= 3) {
      signals.push({
        key: 'cold_trade_streak',
        label: 'Cold trade streak',
        severity: tradeStreak >= 6 ? 'high' : 'medium',
        value: tradeStreak,
        unit: 'losing trades in a row',
        message: `${tradeStreak} losing trades in a row. Review these trades for anything they have in common before the next entry.`
      });
    }

    // --- 3. Position-size drift.
    // Compare full position values across instruments, including their multipliers.
    if (avgNotional > 0 && recentAvgNotional > 0) {
      const ratio = recentAvgNotional / avgNotional;
      if (ratio >= 1.4) {
        signals.push({
          key: 'size_drift_up',
          label: 'Position size has crept up',
          severity: ratio >= 2 ? 'high' : 'medium',
          value: ratio.toFixed(2) + 'x',
          unit: 'vs your 180d average',
          message: `Your last-14-day average position notional is ${ratio.toFixed(1)}x your historical average. Check that this was deliberate and that your stops scaled with it.`
        });
      } else if (ratio <= 0.6) {
        signals.push({
          key: 'size_drift_down',
          label: 'Position size has come down',
          severity: 'low',
          value: `${(ratio * 100).toFixed(0)}%`,
          unit: 'of normal size',
          message: `Your recent position notional is ${(ratio * 100).toFixed(0)}% of your historical average. Check that this was deliberate.`
        });
      }
    }

    // --- 4. Outsized last loss.
    const lastPnl = parseFloat(row.last_pnl);
    if (Number.isFinite(lastPnl) && lastPnl < 0 && avgLoss > 0) {
      const ratio = Math.abs(lastPnl) / avgLoss;
      if (ratio >= 2) {
        signals.push({
          key: 'oversize_loss',
          label: 'Recent loss was outsized',
          severity: ratio >= 4 ? 'high' : ratio >= 3 ? 'medium' : 'low',
          value: ratio.toFixed(1) + 'x',
          unit: 'your avg loss',
          message: `Your last loss was ${ratio.toFixed(1)}x your average loss. Review the trade's stop and size against your plan.`
        });
      }
    }

    // --- 5. Recent win rate drift (last 30 days vs 180-day baseline).
    if (r30Count >= 10 && recentCount >= 30) {
      const baselineCount = recentCount - r30Count;
      if (baselineCount >= 20) {
        const baseWinsResult = await db.query(`
          SELECT COUNT(*) FILTER (WHERE t.pnl > 0)::numeric AS wins,
                 COUNT(*)::numeric AS total
          FROM trades t
          ${userWhere}
            AND t.exit_price IS NOT NULL AND t.pnl IS NOT NULL
            AND t.trade_date < CURRENT_DATE - INTERVAL '30 days'
            AND t.trade_date >= CURRENT_DATE - INTERVAL '180 days'
        `, values);
        const baseTotal = parseFloat(baseWinsResult.rows[0]?.total) || 0;
        const baseWins = parseFloat(baseWinsResult.rows[0]?.wins) || 0;
        if (baseTotal > 0) {
          const baseWinRate = (baseWins / baseTotal) * 100;
          const delta = r30WinRate - baseWinRate;
          // Thirty days is a small window, so only show a change that clears the
          // same evidence bar the dashboard insights use.
          const shift = compareRates(r30Wins, r30Count, baseWins, baseTotal);
          if (isGraded(shift.strength) && delta <= -10) {
            signals.push({
              key: 'win_rate_drop',
              label: 'Win rate has dropped',
              severity: delta <= -20 ? 'high' : 'medium',
              value: `${delta.toFixed(0)}%`,
              unit: 'vs 31-180d baseline',
              message: worded(shift.strength, `Your last 30 days have a ${r30WinRate.toFixed(0)}% win rate vs ${baseWinRate.toFixed(0)}% over the prior 5 months. Review a sample of recent losers for anything they have in common.`)
            });
          } else if (isGraded(shift.strength) && delta >= 10) {
            signals.push({
              key: 'win_rate_jump',
              label: 'Win rate is up',
              severity: 'low',
              value: `+${delta.toFixed(0)}%`,
              unit: 'vs 31-180d baseline',
              message: worded(shift.strength, `Last 30 days at ${r30WinRate.toFixed(0)}% win rate vs ${baseWinRate.toFixed(0)}% over the prior 5 months.`)
            });
          }
        }
      }
    }

    // --- 6. ALWAYS-ON info signal: recent state snapshot.
    // Ensures the card never reads "all clear" while invisible context exists.
    // Prefers a 30-day window for "freshness", but falls back to the full
    // 180-day window when the user has no activity in the last month
    // (e.g. demo data, sparse-trading users) so the card still has content.
    let snapshotWindow = '30 days';
    let snapshotCount = r30Count;
    let snapshotWins = r30Wins;
    let snapshotLosses = r30Losses;
    let snapshotPnl = r30Pnl;
    if (r30Count === 0 && recentCount > 0) {
      // Fall back to the full 180-day window using data we already have.
      snapshotWindow = '180 days';
      snapshotCount = recentCount;
      // Compute wins/losses/pnl for the full window from the daily rollup.
      let wins = 0, losses = 0, pnl = 0;
      for (const d of daily) {
        const p = parseFloat(d.pnl) || 0;
        pnl += p;
        // daily.pnl is the SUM of trade pnls for that day; we don't have per-trade
        // breakdown here, so wins/losses are inferred from daily P&L sign. Close
        // enough for a summary snapshot.
        if (p > 0) wins += parseInt(d.count) || 0;
        else if (p < 0) losses += parseInt(d.count) || 0;
      }
      snapshotWins = wins;
      snapshotLosses = losses;
      snapshotPnl = pnl;
    }
    if (snapshotCount > 0) {
      const wr = snapshotCount > 0 ? (snapshotWins / snapshotCount) * 100 : null;
      const wrLabel = wr !== null ? `${wr.toFixed(0)}% win rate` : '';
      // The amount is baked into display text, so it has to be converted and
      // symbolled here - the response walker cannot reach inside a string.
      const { amount: snapshotAmount, currency: snapshotCurrency } =
        await toDisplayAmount(userId, snapshotPnl);
      const pnlSign = snapshotAmount >= 0 ? '+' : '';
      const pnlLabel = `${pnlSign}${formatDisplayAmount(snapshotAmount, snapshotCurrency)}`;
      const streakLabel = dayRun.type === 'win' && streak > 0 ? `, ${streak}W day streak`
        : dayRun.type === 'loss' && streak > 0 ? `, ${streak}L day streak`
        : '';
      signals.push({
        key: 'recent_snapshot',
        label: `Last ${snapshotWindow}`,
        severity: 'info',
        value: pnlLabel,
        unit: `${snapshotCount} trades${streakLabel}`,
        message: `${snapshotCount} trades · ${wrLabel} · ${pnlLabel} net. ${snapshotPnl >= 0 ? 'Net positive for the window.' : 'Net negative — review your last 10 losers for anything they have in common.'}`
      });
    }

    // Sort: high → medium → low → info.
    signals.sort((a, b) => {
      const order = { high: 4, medium: 3, low: 2, info: 1 };
      return (order[b.severity] || 0) - (order[a.severity] || 0);
    });

    return {
      signals,
      summary: {
        recent_trades: recentCount,
        ready: true
      }
    };
  },

  // Validate settings format
  validateSettings(settings) {
    if (!settings || typeof settings !== 'object') return false;
    
    // Check required structure
    const validStructure = (
      (!settings.revengeTrading || (
        typeof settings.revengeTrading.enabled === 'boolean' &&
        ['low', 'medium', 'high'].includes(settings.revengeTrading.sensitivity)
      )) &&
      (!settings.coolingPeriod || (
        typeof settings.coolingPeriod.minutes === 'number' &&
        settings.coolingPeriod.minutes >= 0 && settings.coolingPeriod.minutes <= 1440
      )) &&
      (!settings.tradeBlocking || typeof settings.tradeBlocking.enabled === 'boolean') &&
      (!settings.alertPreferences || typeof settings.alertPreferences === 'object')
    );

    return validStructure;
  },

  // Generate insights from behavioral data
  generateInsights(overview, revengeAnalysis) {
    const insights = [];
    
    // Revenge trading insights
    // Below five flagged episodes the rates below are too noisy to describe.
    if (Number(revengeAnalysis.statistics?.total_events) >= 5) {
      const stats = revengeAnalysis.statistics;
      
      if (parseFloat(stats.loss_rate) > 70) {
        insights.push({
          type: 'warning',
          title: 'Revenge trades mostly lost',
          message: `After ${stats.total_events} losses you took revenge trades, and in ${stats.loss_rate}% of those cases the revenge trades lost money overall.`,
          recommendation: 'Skip Same Ticker After Loss in the What-If Simulator shows what skipping them would have changed.',
          severity: 'high'
        });
      }
      
      if (parseFloat(stats.avg_size_increase) > 25) {
        insights.push({
          type: 'risk',
          title: 'Position Size Escalation',
          message: `Your revenge trades after ${stats.total_events} losses were sized up to ${parseFloat(stats.avg_size_increase).toFixed(0)}% larger than the losing position on average.`,
          recommendation: 'Check your size on the next entry after a loss against your normal size.',
          severity: 'medium'
        });
      }
      
      if (parseFloat(stats.cooling_period_usage_rate) < 30) {
        insights.push({
          type: 'improvement',
          title: 'Low Cooling Period Usage',
          message: `You use cooling periods only ${stats.cooling_period_usage_rate}% of the time.`,
          recommendation: 'Try setting automatic cooling periods after losses.',
          severity: 'low'
        });
      }
    }
    
    for (const pattern of overview.patterns || []) {
      if (pattern.pattern_type === 'overconfidence_bias' && Number(pattern.total_occurrences) > 0) {
        insights.push({
          type: 'pattern',
          title: 'Overconfidence',
          message: `TradeTally's overconfidence detector flagged ${pattern.total_occurrences} size increases after win streaks, ${Number(pattern.high_severity_count) || 0} of them rated high severity.`,
          recommendation: 'Review position sizes and entry decisions after winning streaks.',
          severity: Number(pattern.high_severity_count) > 0 ? 'high' : 'medium'
        });
      }
    }

    return {
      insights,
      overallRisk: behavioralAnalyticsController.calculateOverallRisk(overview, revengeAnalysis),
      recommendations: behavioralAnalyticsController.generateRecommendations(insights)
    };
  },

  // Calculate overall behavioral risk score
  calculateOverallRisk(overview, revengeAnalysis) {
    const stats = revengeAnalysis.statistics || {};
    const patterns = overview.patterns || [];
    const totalEvents = parseInt(stats.total_events) || 0;
    const lossRate = parseFloat(stats.loss_rate) || 0;
    const avgSizeIncrease = parseFloat(stats.avg_size_increase) || 0;
    const coolingUsageRate = parseFloat(stats.cooling_period_usage_rate) || 0;

    const highSeverityCount = patterns.reduce(
      (sum, pattern) => sum + (parseInt(pattern.high_severity_count) || 0),
      0
    );
    const mediumSeverityCount = patterns.reduce(
      (sum, pattern) => sum + (parseInt(pattern.medium_severity_count) || 0),
      0
    );

    const components = {
      event_frequency: Math.min(totalEvents * 4, 30),
      loss_rate: Math.min(lossRate * 0.25, 25),
      position_size_escalation: Math.min(Math.max(avgSizeIncrease, 0) / 10, 25),
      cooling_period_gap: totalEvents > 0 && coolingUsageRate < 30
        ? ((30 - coolingUsageRate) / 30) * 10
        : 0,
      pattern_severity: Math.min((highSeverityCount * 8) + (mediumSeverityCount * 3), 20)
    };

    let riskScore = Object.values(components).reduce((sum, value) => sum + value, 0);
    riskScore = Math.min(riskScore, 100);
    
    let riskLevel = 'low';
    if (riskScore > 70) riskLevel = 'high';
    else if (riskScore > 40) riskLevel = 'medium';
    
    return {
      score: Math.round(riskScore),
      level: riskLevel,
      description: behavioralAnalyticsController.getRiskDescription(riskLevel),
      components: {
        event_frequency: Math.round(components.event_frequency),
        loss_rate: Math.round(components.loss_rate),
        position_size_escalation: Math.round(components.position_size_escalation),
        cooling_period_gap: Math.round(components.cooling_period_gap),
        pattern_severity: Math.round(components.pattern_severity)
      }
    };
  },

  // Get risk level description
  getRiskDescription(level) {
    const descriptions = {
      low: 'The combined score is low. Review individual signals for high-severity patterns.',
      medium: 'Some concerning patterns detected. Consider implementing safeguards.',
      high: 'High-risk emotional trading patterns detected. Immediate action recommended.'
    };
    return descriptions[level] || descriptions.low;
  },

  // Generate actionable recommendations
  generateRecommendations(insights) {
    const recommendations = [];
    
    if (insights.some(i => i.type === 'warning' || i.severity === 'high')) {
      recommendations.push({
        priority: 'high',
        action: 'Enable automatic trade blocking during high-risk periods',
        benefit: 'Prevents emotional decision-making during vulnerable moments'
      });
    }
    
    if (insights.some(i => i.title.includes('Cooling Period'))) {
      recommendations.push({
        priority: 'medium',
        action: 'Implement mandatory 30-minute cooling periods after losses',
        benefit: 'Allows time for emotional regulation before making new trading decisions'
      });
    }
    
    recommendations.push({
      priority: 'low',
      action: 'Review your trading plan after each session',
      benefit: 'Helps identify patterns and improve decision-making over time'
    });
    
    return recommendations;
  },

  // Analyze historical trades for behavioral patterns
  async analyzeHistoricalTrades(req, res, next) {
    try {
      const userId = req.user.id;

      // Check if user has access to behavioral analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Historical analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Use the improved V2 version for proper revenge trade aggregation
      const dateFilter = parseDateFilter(req.query);

      const analysis = await BehavioralAnalyticsServiceV2.analyzeHistoricalTradesV2(userId, dateFilter);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis,
        message: `Historical analysis complete. Analyzed ${analysis.tradesAnalyzed} trades and detected ${analysis.patternsDetected} behavioral patterns.`
      });
    } catch (error) {
      console.error('Error analyzing historical trades:', error);
      return handleAnalyticsError(error, res, next);
    }
  },

  // Get tick data analysis for a revenge trade
  async getRevengeTradeTickData(req, res, next) {
    try {
      const userId = req.user.id;
      const { revengeTradeId } = req.params;
      const { windowMinutes = 30 } = req.query;
      
      // Check if user has access to behavioral analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Tick data analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Get existing tick analysis
      const existingAnalysis = await TickDataService.getTickAnalysis(userId, revengeTradeId);
      
      if (existingAnalysis) {
        // Get tick data for visualization
        const tickData = await TickDataService.getTicksAroundTime(
          existingAnalysis.symbol,
          existingAnalysis.trade_entry_time,
          parseInt(windowMinutes)
        );
        
        res.json({
          success: true,
          data: {
            analysis: existingAnalysis,
            tickData: tickData
          }
        });
      } else {
        res.status(404).json({
          error: 'Tick analysis not found',
          message: 'No tick data analysis found for this revenge trade'
        });
      }
    } catch (error) {
      console.error('Error getting revenge trade tick data:', error);
      next(error);
    }
  },

  // Generate tick data analysis for a revenge trade
  async generateTickDataAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      const { revengeTradeId } = req.params;
      const { triggerTradeId, symbol, tradeEntryTime, tradeExitTime, windowMinutes = 30 } = req.body;
      
      // Check if user has access to behavioral analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Tick data analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Validate required fields
      if (!triggerTradeId || !symbol || !tradeEntryTime) {
        return res.status(400).json({
          error: 'Missing required fields',
          message: 'triggerTradeId, symbol, and tradeEntryTime are required'
        });
      }

      // Generate tick data analysis
      const analysis = await TickDataService.analyzeRevengeTradeTickData(
        userId,
        revengeTradeId,
        triggerTradeId,
        symbol,
        tradeEntryTime,
        tradeExitTime,
        parseInt(windowMinutes)
      );
      
      res.json({
        success: true,
        data: analysis,
        message: 'Tick data analysis generated successfully'
      });
    } catch (error) {
      console.error('Error generating tick data analysis:', error);
      
      if (error.message.includes('No tick data available')) {
        return res.status(404).json({
          error: 'Tick data unavailable',
          message: 'No tick data available for this symbol and date. This might be due to market hours, weekends, or API limitations.'
        });
      }
      
      next(error);
    }
  },

  // Get tick data for a specific symbol and time range
  async getTickData(req, res, next) {
    try {
      const userId = req.user.id;
      const { symbol, datetime } = req.params;
      const { windowMinutes = 30 } = req.query;
      
      // Check if user has access to behavioral analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Tick data access requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Get tick data
      const tickData = await TickDataService.getTicksAroundTime(
        symbol,
        datetime,
        parseInt(windowMinutes)
      );
      
      res.json({
        success: true,
        data: tickData
      });
    } catch (error) {
      console.error('Error getting tick data:', error);
      
      if (error.message.includes('No tick data available')) {
        return res.status(404).json({
          error: 'Tick data unavailable',
          message: 'No tick data available for this symbol and date. This might be due to market hours, weekends, or API limitations.'
        });
      }
      
      next(error);
    }
  },

  // Clear old data and re-run historical analysis with new thresholds
  async reRunHistoricalAnalysis(req, res, next) {
    try {
      const userId = req.user.id;

      // Check if user has access to behavioral analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'behavioral_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Historical analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Use the improved V2 version with proper loss thresholds
      const dateFilter = parseDateFilter(req.query);

      const analysis = await BehavioralAnalyticsServiceV2.analyzeHistoricalTradesV2(userId, dateFilter);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis,
        message: `Historical analysis complete with new thresholds. Analyzed ${analysis.tradesAnalyzed} trades and detected ${analysis.revengeEventsCreated} revenge trading events.`
      });
    } catch (error) {
      console.error('Error re-running historical analysis:', error);
      return handleAnalyticsError(error, res, next);
    }
  },

  // Get trade details for a specific overconfidence event
  async getOverconfidenceEventTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const { eventId } = req.params;
      
      // Get the overconfidence event details
      const eventQuery = `
        SELECT streak_trades
        FROM overconfidence_events
        WHERE id = $1 AND user_id = $2
      `;
      
      const eventResult = await db.query(eventQuery, [eventId, userId]);
      if (eventResult.rows.length === 0) {
        return res.status(404).json({
          error: 'Event not found',
          message: 'Overconfidence event not found'
        });
      }
      
      const streakTrades = eventResult.rows[0].streak_trades;
      if (!streakTrades || streakTrades.length === 0) {
        return await sendInDisplayCurrency(req, res, {
          success: true,
          data: []
        });
      }
      
      // Get trade details
      const tradesQuery = `
        SELECT 
          id, symbol, entry_time, exit_time, entry_price, exit_price, 
          quantity, side, pnl, commission, fees,
          (quantity * entry_price) as position_size
        FROM trades 
        WHERE id = ANY($1)
        ORDER BY entry_time ASC
      `;
      
      const tradesResult = await db.query(tradesQuery, [streakTrades]);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: tradesResult.rows
      });
    } catch (error) {
      console.error('Error getting overconfidence event trades:', error);
      next(error);
    }
  },

  // Get overconfidence analysis for a user
  async getOverconfidenceAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      const { startDate, endDate, page, limit } = req.query;

      console.log(`[OVERCONFIDENCE] GET analysis request - userId: ${userId}, startDate: ${startDate}, endDate: ${endDate}, page: ${page}, limit: ${limit}`);

      const dateFilter = parseDateFilter(req.query);

      const paginationOptions = {
        page: parseInt(page) || 1,
        limit: parseInt(limit) || 20
      };

      console.log(`[OVERCONFIDENCE] Calling service.getOverconfidenceAnalysis with dateFilter:`, dateFilter);
      const analysis = await OverconfidenceAnalyticsService.getOverconfidenceAnalysis(userId, dateFilter, paginationOptions);
      console.log(`[OVERCONFIDENCE] Service returned analysis with ${analysis.events?.length || 0} events`);

      // Simply return existing data - don't auto-run analysis
      // Analysis should only be run when explicitly requested via the analyze-historical endpoint
      console.log(`[OVERCONFIDENCE] Returning analysis with ${analysis.events?.length || 0} events`);
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: {
          analysis: analysis
        }
      });
    } catch (error) {
      console.error(`[OVERCONFIDENCE] Error in getOverconfidenceAnalysis:`, error);
      console.error(`[OVERCONFIDENCE] Error stack:`, error.stack);
      if (error.message.includes('requires Pro tier')) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: error.message,
          upgradeRequired: true
        });
      }
      res.status(500).json({
        error: 'Failed to fetch overconfidence analysis',
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  },

  // Analyze historical trades for overconfidence patterns
  async analyzeOverconfidenceHistoricalTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const { startDate, endDate } = req.query;

      console.log(`[OVERCONFIDENCE] Analyzing trades for user ${userId}, date range: ${startDate || 'all'} to ${endDate || 'now'}`);

      // Check if user has access to overconfidence analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'overconfidence_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Overconfidence analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      const dateFilter = parseDateFilter(req.query);

      const analysis = await OverconfidenceAnalyticsService.analyzeHistoricalTrades(userId, dateFilter);

      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis,
        message: `Overconfidence analysis complete. Analyzed ${analysis.tradesAnalyzed} trades and detected ${analysis.overconfidenceEventsCreated} overconfidence events.`
      });
    } catch (error) {
      console.error('[OVERCONFIDENCE] Error analyzing historical trades:', error);
      console.error('[OVERCONFIDENCE] Error stack:', error.stack);
      if (error.message.includes('requires Pro tier')) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: error.message,
          upgradeRequired: true
        });
      }
      res.status(500).json({
        error: 'Analysis failed',
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  },

  // Regenerate AI recommendations for existing overconfidence events
  async regenerateOverconfidenceAIRecommendations(req, res, next) {
    try {
      const userId = req.user.id;

      console.log(`[OVERCONFIDENCE] Regenerating AI recommendations for user ${userId}`);

      // Check if user has access to overconfidence analytics
      const hasAccess = await TierService.hasFeatureAccess(userId, 'overconfidence_analytics');
      if (!hasAccess) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: 'Overconfidence analysis requires Pro tier access',
          upgradeRequired: true
        });
      }

      // Clear AI recommendations from all events
      const clearQuery = `
        UPDATE overconfidence_events
        SET ai_recommendations = NULL
        WHERE user_id = $1
        RETURNING id
      `;
      const clearResult = await db.query(clearQuery, [userId]);

      console.log(`[OVERCONFIDENCE] Cleared AI recommendations from ${clearResult.rows.length} events`);

      // Clear the analytics cache so recommendations will be regenerated on next fetch
      const AnalyticsCache = require('../services/analyticsCache');
      await AnalyticsCache.delete(userId); // Delete all cache for this user

      await sendInDisplayCurrency(req, res, {
        success: true,
        message: `Cleared AI recommendations from ${clearResult.rows.length} events. Recommendations will be regenerated with your current AI provider when you view the analysis.`,
        eventsCleared: clearResult.rows.length
      });
    } catch (error) {
      console.error('[OVERCONFIDENCE] Error regenerating AI recommendations:', error);
      res.status(500).json({
        error: 'Failed to regenerate recommendations',
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  },

  // Get overconfidence settings for a user
  async getOverconfidenceSettings(req, res, next) {
    try {
      const userId = req.user.id;
      const settings = await OverconfidenceAnalyticsService.getUserSettings(userId);
      
      // Return default settings if none exist (adjusted for day trading)
      const defaultSettings = {
        detectionEnabled: true,
        minStreakLength: 4, // Higher for day trading context
        positionIncreaseThreshold: 40.0, // Higher threshold for day trading
        sensitivity: 'medium',
        alertPreferences: { email: false, push: true, toast: true }
      };
      
      res.json({
        success: true,
        data: settings || defaultSettings
      });
    } catch (error) {
      next(error);
    }
  },

  // Update overconfidence settings for a user
  async updateOverconfidenceSettings(req, res, next) {
    try {
      const userId = req.user.id;
      const settings = req.body;

      // Validate settings
      if (!behavioralAnalyticsController.validateOverconfidenceSettings(settings)) {
        return res.status(400).json({
          error: 'Invalid settings format',
          message: 'Please provide valid overconfidence settings'
        });
      }

      const updatedSettings = await OverconfidenceAnalyticsService.updateOverconfidenceSettings(userId, settings);
      
      res.json({
        success: true,
        data: updatedSettings,
        message: 'Overconfidence settings updated successfully'
      });
    } catch (error) {
      next(error);
    }
  },

  // Validate overconfidence settings format
  validateOverconfidenceSettings(settings) {
    if (!settings || typeof settings !== 'object') return false;
    
    return (
      (settings.detectionEnabled === undefined || typeof settings.detectionEnabled === 'boolean') &&
      (settings.minStreakLength === undefined || (typeof settings.minStreakLength === 'number' && settings.minStreakLength >= 1 && settings.minStreakLength <= 20)) &&
      (settings.positionIncreaseThreshold === undefined || (typeof settings.positionIncreaseThreshold === 'number' && settings.positionIncreaseThreshold >= 0 && settings.positionIncreaseThreshold <= 500)) &&
      (settings.sensitivity === undefined || ['low', 'medium', 'high'].includes(settings.sensitivity)) &&
      (settings.alertPreferences === undefined || typeof settings.alertPreferences === 'object')
    );
  },

  // Real-time overconfidence detection for new trades
  async detectOverconfidenceInRealTime(req, res, next) {
    try {
      const userId = req.user.id;
      const { trade } = req.body;

      if (!trade) {
        return res.status(400).json({
          error: 'Missing trade data',
          message: 'Trade information is required for overconfidence analysis'
        });
      }

      const alert = await OverconfidenceAnalyticsService.detectOverconfidenceInRealTime(userId, trade);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: alert
      });
    } catch (error) {
      next(error);
    }
  },

  // Get loss aversion analysis
  async getLossAversionAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      const { startDate, endDate, accounts } = req.query;

      console.log(`Loss aversion analysis requested for user ${userId}, dates: ${startDate} - ${endDate}`);

      const accountsArray = accounts ? ensureString(accounts).split(',') : undefined;
      const analysis = await LossAversionAnalyticsService.analyzeLossAversion(userId, startDate, endDate, accountsArray);
      
      if (analysis.error) {
        console.log(`Loss aversion analysis returned error: ${analysis.error} - ${analysis.message}`);
        return res.status(400).json({
          error: analysis.error,
          message: analysis.message
        });
      }
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      console.error('Loss aversion analysis error:', error);
      if (error.message.includes('requires Pro tier')) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: error.message,
          upgradeRequired: true
        });
      }
      res.status(500).json({
        error: 'Analysis failed',
        message: error.message
      });
    }
  },

  // Get historical loss aversion trends
  async getLossAversionTrends(req, res, next) {
    try {
      const userId = req.user.id;
      const { limit = 12 } = req.query;
      
      const trends = await LossAversionAnalyticsService.getHistoricalTrends(userId, parseInt(limit));
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: trends
      });
    } catch (error) {
      next(error);
    }
  },

  // Get latest loss aversion metrics
  async getLatestLossAversionMetrics(req, res, next) {
    try {
      const userId = req.user.id;
      
      const metrics = await LossAversionAnalyticsService.getLatestMetrics(userId);
      
      if (!metrics) {
        return await sendInDisplayCurrency(req, res, {
          success: true,
          data: null,
          message: 'No loss aversion analysis available. Run analysis first.'
        });
      }
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: metrics
      });
    } catch (error) {
      next(error);
    }
  },

  // Get complete loss aversion analysis (with stored trade patterns)
  async getCompleteLossAversionAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      
      const analysis = await LossAversionAnalyticsService.getCompleteAnalysis(userId);
      
      if (!analysis) {
        return await sendInDisplayCurrency(req, res, {
          success: true,
          data: null,
          message: 'No loss aversion analysis available. Run analysis first.'
        });
      }
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      next(error);
    }
  },

  // Get top missed trades by percentage of missed opportunity
  async getTopMissedTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const { limit = 20, startDate, endDate, forceRefresh, accounts } = req.query;

      const shouldForceRefresh = forceRefresh === 'true' || forceRefresh === true;
      const accountsArray = accounts ? ensureString(accounts).split(',') : undefined;

      console.log(`Top missed trades requested for user ${userId}, limit: ${limit}, dateRange: ${startDate} to ${endDate}, forceRefresh: ${shouldForceRefresh}`);

      const analysis = await LossAversionAnalyticsService.getTopMissedTrades(
        userId,
        parseInt(limit),
        startDate,
        endDate,
        shouldForceRefresh,
        accountsArray
      );

      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      console.error('Top missed trades analysis error:', error);
      if (error.message.includes('requires Pro tier')) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: error.message,
          upgradeRequired: true
        });
      }
      res.status(500).json({
        error: 'Analysis failed',
        message: error.message
      });
    }
  },

  // Get trading personality analysis
  async getPersonalityAnalysis(req, res, next) {
    try {
      const userId = req.user.id;
      const { startDate, endDate, accounts } = req.query;

      console.log(`Personality analysis requested for user ${userId}, dates: ${startDate} - ${endDate}`);

      const accountsArray = accounts ? ensureString(accounts).split(',') : undefined;
      const analysis = await TradingPersonalityService.analyzePersonality(userId, startDate, endDate, accountsArray);
      
      if (analysis.error) {
        console.log(`Personality analysis returned error: ${analysis.error} - ${analysis.message}`);
        return res.status(400).json({
          error: analysis.error,
          message: analysis.message
        });
      }
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      console.error('Trading personality analysis error:', error);
      if (error.message.includes('requires Pro tier')) {
        return res.status(403).json({
          error: 'Pro tier required',
          message: error.message,
          upgradeRequired: true
        });
      }
      res.status(500).json({
        error: 'Analysis failed',
        message: error.message
      });
    }
  },

  // Get latest personality profile (with complete analysis data)
  async getLatestPersonalityProfile(req, res, next) {
    try {
      const userId = req.user.id;
      
      const analysis = await TradingPersonalityService.getCompleteAnalysis(userId);
      
      if (!analysis) {
        return await sendInDisplayCurrency(req, res, {
          success: true,
          data: null,
          message: 'No personality analysis available. Run analysis first.'
        });
      }
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: analysis
      });
    } catch (error) {
      next(error);
    }
  },

  // Get personality drift analysis
  async getPersonalityDrift(req, res, next) {
    try {
      const userId = req.user.id;
      
      const driftAnalysis = await TradingPersonalityService.analyzeBehavioralDrift(userId);
      
      await sendInDisplayCurrency(req, res, {
        success: true,
        data: driftAnalysis
      });
    } catch (error) {
      next(error);
    }
  }
};

module.exports = behavioralAnalyticsController;
