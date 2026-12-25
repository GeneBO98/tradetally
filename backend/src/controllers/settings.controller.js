const { normalizeAnalysisInstructions } = require('../utils/aiAnalysisInstructions');
const User = require('../models/User');
const db = require('../config/database');
const adminSettingsService = require('../services/adminSettings');
const { validateAiProviderUrl } = require('../utils/urlSecurity');
const encryptionService = require('../services/brokerSync/encryptionService');
const { computeTradePnl } = require('../services/pnlEngine');
const { getUserTimezone } = require('../utils/timezone');
const { toCamelCase, toSnakeCase, keysToCamelCase, keysToSnakeCase } = require('../utils/caseConvert');
const AnalyticsCache = require('../services/analyticsCache');
const settingsCache = require('../services/settingsCache');
const OptionStrategyGroupingService = require('../services/optionStrategyGroupingService');
const Trade = require('../models/Trade');
const FeeProfileService = require('../services/feeProfileService');
const { restoreAccountAssignments } = require('../services/feeProfileBackupService');
const TierService = require('../services/tierService');

const VALID_AI_PROVIDERS = ['gemini', 'claude', 'openai', 'deepseek', 'kimi', 'codex_cli', 'claude_cli', 'ollama', 'lmstudio', 'perplexity', 'local', 'custom'];
const URL_REQUIRED_AI_PROVIDERS = ['local', 'ollama', 'lmstudio', 'custom'];
const HOST_CLI_AI_PROVIDERS = ['codex_cli', 'claude_cli'];

function providerRequiresApiKey(provider) {
  return !URL_REQUIRED_AI_PROVIDERS.includes(provider) && !HOST_CLI_AI_PROVIDERS.includes(provider);
}

function canConfigureHostCliProvider(user) {
  return ['admin', 'owner'].includes(user?.role);
}

function recomputeImportedTradePnl(trade, timezone) {
  const executions = trade.executions || trade.executionData || trade.execution_data;
  if (!Array.isArray(executions) || executions.length === 0) return trade;

  const side = trade.side ?? trade.Side;
  if (!side) return trade;

  const instrumentType = trade.instrument_type || trade.instrumentType || 'stock';
  const contractSize = trade.contract_size ?? trade.contractSize ?? (instrumentType === 'option' ? 100 : null);
  const pointValue = trade.point_value ?? trade.pointValue ?? null;
  const fallbackCommission = trade.commission ?? null;
  const fallbackFees = trade.fees ?? null;

  const result = computeTradePnl({
    side,
    instrumentType,
    contractSize,
    pointValue,
    fallbackCommission,
    fallbackFees,
    executions,
    timezone: timezone || 'UTC'
  });

  return {
    ...trade,
    executions: result.annotatedExecutions,
    pnl: result.aggregate.pnl,
    pnl_percent: result.aggregate.pnl_percent,
    pnlPercent: result.aggregate.pnl_percent,
    commission: result.aggregate.commission,
    fees: result.aggregate.fees,
    entry_price: result.aggregate.entry_price ?? trade.entry_price ?? trade.entryPrice,
    entryPrice: result.aggregate.entry_price ?? trade.entry_price ?? trade.entryPrice,
    exit_price: result.aggregate.exit_price ?? trade.exit_price ?? trade.exitPrice,
    exitPrice: result.aggregate.exit_price ?? trade.exit_price ?? trade.exitPrice,
    quantity: result.aggregate.quantity > 0 ? result.aggregate.quantity : trade.quantity,
    entry_time: result.aggregate.entry_time || trade.entry_time || trade.entryTime,
    entryTime: result.aggregate.entry_time || trade.entry_time || trade.entryTime,
    exit_time: result.aggregate.is_fully_closed ? result.aggregate.exit_time : (trade.exit_time || trade.exitTime || null),
    exitTime: result.aggregate.is_fully_closed ? result.aggregate.exit_time : (trade.exit_time || trade.exitTime || null),
    trade_date: result.aggregate.trade_date || trade.trade_date || trade.tradeDate,
    tradeDate: result.aggregate.trade_date || trade.trade_date || trade.tradeDate
  };
}

// Encrypt third-party AI provider keys on import paths that write to
// user_settings directly. Safe with already-encrypted values.
function encryptKeyIfPresent(value) {
  if (!value) return value;
  if (encryptionService.isEncrypted(value)) return value;
  try {
    return encryptionService.encrypt(String(value));
  } catch (_) {
    return value;
  }
}

function hasAnyOwnProperty(obj, keys) {
  return keys.some(key => Object.prototype.hasOwnProperty.call(obj, key));
}

function shouldSyncDefaultStopLosses(body, currentSettings) {
  const explicitStopLossUpdate = hasAnyOwnProperty(body, [
    'defaultStopLossType',
    'default_stop_loss_type',
    'defaultStopLossPercent',
    'default_stop_loss_percent',
    'defaultStopLossDollars',
    'default_stop_loss_dollars'
  ]);

  if (explicitStopLossUpdate) return true;

  // Issue #345 regression repair: dashboard preference updates can be the next
  // settings write after a user already selected dollar risk. In that state,
  // repair any trades that still have the saved percent-default stop.
  return currentSettings?.default_stop_loss_type === 'dollar'
    && parseFloat(currentSettings.default_stop_loss_dollars) > 0
    && parseFloat(currentSettings.default_stop_loss_percent) > 0;
}

function shouldApplyDefaultTakeProfit(body) {
  return hasAnyOwnProperty(body, [
    'defaultTakeProfitType',
    'default_take_profit_type',
    'defaultTakeProfitPercent',
    'default_take_profit_percent',
    'defaultTakeProfitRMultiple',
    'default_take_profit_r_multiple',
    'defaultTakeProfitDollars',
    'default_take_profit_dollars'
  ]);
}

// Cache for table columns (populated per import session)
const _tableColumnsCache = {};
async function getTableColumns(dbClient, tableName) {
  if (_tableColumnsCache[tableName]) return _tableColumnsCache[tableName];
  try {
    const result = await dbClient.query(`
      SELECT column_name, data_type, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position
    `, [tableName]);
    const columns = {};
    for (const row of result.rows) {
      columns[row.column_name] = { dataType: row.data_type, udtName: row.udt_name };
    }
    _tableColumnsCache[tableName] = columns;
    return columns;
  } catch (error) {
    return {};
  }
}

// Clear column cache (call at start of import)
function clearTableColumnsCache() {
  for (const key of Object.keys(_tableColumnsCache)) {
    delete _tableColumnsCache[key];
  }
}

const settingsController = {
  async getAIAnalysisSettings(req, res, next) {
    try {
      const settings = await User.getSettings(req.user.id);
      res.json({ ai_analysis_instructions: settings?.ai_analysis_instructions || '' });
    } catch (error) { next(error); }
  },

  async updateAIAnalysisSettings(req, res, next) {
    try {
      const ai_analysis_instructions = normalizeAnalysisInstructions(req.body?.ai_analysis_instructions);
      if (!(await User.getSettings(req.user.id))) await User.createSettings(req.user.id);
      await User.updateSettings(req.user.id, { ai_analysis_instructions });
      res.json({ ai_analysis_instructions });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ error: error.message });
      next(error);
    }
  },
  async getSettings(req, res, next) {
    try {
      let settings = await User.getSettings(req.user.id);

      if (!settings) {
        settings = await User.createSettings(req.user.id);
      }

      const safeSettings = settings
        ? {
            ...settings,
            ai_api_key: settings.ai_api_key ? '***' : '',
            cusip_ai_api_key: settings.cusip_ai_api_key ? '***' : ''
          }
        : settings;

      // Convert snake_case to camelCase for frontend
      const camelCaseSettings = keysToCamelCase(safeSettings);
      for (const field of ['default_stop_loss_points', 'default_stop_loss_points_by_underlying']) {
        delete camelCaseSettings[toCamelCase(field)];
        if (safeSettings?.[field] !== undefined) camelCaseSettings[field] = safeSettings[field];
      }
      if (safeSettings?.ai_analysis_instructions !== undefined) {
        delete camelCaseSettings.aiAnalysisInstructions;
        camelCaseSettings.ai_analysis_instructions = safeSettings.ai_analysis_instructions;
      }

      res.json({ settings: camelCaseSettings });
    } catch (error) {
      next(error);
    }
  },

  async updateSettings(req, res, next) {
    try {
      const previousSettings = await User.getSettings(req.user.id);

      // Strip masked placeholders so clients that echo back "***" don't overwrite the real key
      const body = { ...req.body };
      if (body.aiApiKey === '***') delete body.aiApiKey;
      if (body.ai_api_key === '***') delete body.ai_api_key;
      if (body.cusipAiApiKey === '***') delete body.cusipAiApiKey;
      if (body.cusip_ai_api_key === '***') delete body.cusip_ai_api_key;

      // The Weekly Edge Report is Pro-only (edgeReportService skips non-Pro
      // users), so free users may not switch it on. A request that only sets
      // the flag gets a 403 the client can show; a full settings save from an
      // older client just drops it so the rest still saves. Turning it off is
      // always allowed. Billing-disabled instances resolve to Pro.
      const edgeReportKeys = ['edgeReportEnabled', 'edge_report_enabled'].filter(key => body[key] === true);
      if (edgeReportKeys.length > 0 && !(await TierService.isProUser(req.user.id, req.headers?.host))) {
        const onlyEdgeReport = Object.keys(body).every(key => edgeReportKeys.includes(key));
        if (onlyEdgeReport) {
          return res.status(403).json({
            error: 'Weekly Edge Report is part of Pro',
            code: 'pro_required',
            feature: 'edge_report'
          });
        }
        edgeReportKeys.forEach(key => delete body[key]);
      }

      const settings = await User.updateSettings(req.user.id, body);

      if (shouldSyncDefaultStopLosses(body, settings)) {
        await Trade.syncDefaultStopLossToExistingTrades(req.user.id, previousSettings, settings);
      }

      if (shouldApplyDefaultTakeProfit(body)) {
        await Trade.applyDefaultTakeProfitToExistingTrades(req.user.id, settings);
      }

      // Settings like breakeven tolerance and statistics calculation change
      // analytics outputs, so drop this user's cached analytics on any update.
      try {
        await AnalyticsCache.invalidate(req.user.id);
      } catch (cacheErr) {
        console.warn(`[SETTINGS] AnalyticsCache invalidation failed: ${cacheErr.message}`);
      }

      const safeSettings = settings
        ? {
            ...settings,
            ai_api_key: settings.ai_api_key ? '***' : '',
            cusip_ai_api_key: settings.cusip_ai_api_key ? '***' : ''
          }
        : settings;

      // Convert snake_case to camelCase for frontend
      const camelCaseSettings = keysToCamelCase(safeSettings);
      for (const field of ['default_stop_loss_points', 'default_stop_loss_points_by_underlying']) {
        delete camelCaseSettings[toCamelCase(field)];
        if (safeSettings?.[field] !== undefined) camelCaseSettings[field] = safeSettings[field];
      }
      if (safeSettings?.ai_analysis_instructions !== undefined) {
        delete camelCaseSettings.aiAnalysisInstructions;
        camelCaseSettings.ai_analysis_instructions = safeSettings.ai_analysis_instructions;
      }
      res.json({ settings: camelCaseSettings });
    } catch (error) {
      next(error);
    }
  },

  async getTags(req, res, next) {
    try {
      const query = `
        SELECT * FROM tags
        WHERE user_id = $1
        ORDER BY name
      `;

      const result = await db.query(query, [req.user.id]);
      
      res.json({ tags: result.rows });
    } catch (error) {
      next(error);
    }
  },

  async createTag(req, res, next) {
    try {
      const { name, color = '#3B82F6' } = req.body;

      if (!name || name.trim().length === 0) {
        return res.status(400).json({ error: 'Tag name is required' });
      }

      const query = `
        INSERT INTO tags (user_id, name, color)
        VALUES ($1, $2, $3)
        ON CONFLICT (user_id, name) DO NOTHING
        RETURNING *
      `;

      const result = await db.query(query, [req.user.id, name.trim(), color]);
      
      if (result.rows.length === 0) {
        return res.status(409).json({ error: 'Tag already exists' });
      }

      res.status(201).json({ tag: result.rows[0] });
    } catch (error) {
      next(error);
    }
  },

  async updateTag(req, res, next) {
    try {
      const { name, color } = req.body;
      const updates = [];
      const values = [];
      let paramCount = 1;

      if (name) {
        updates.push(`name = $${paramCount}`);
        values.push(name.trim());
        paramCount++;
      }

      if (color) {
        updates.push(`color = $${paramCount}`);
        values.push(color);
        paramCount++;
      }

      if (updates.length === 0) {
        return res.status(400).json({ error: 'No updates provided' });
      }

      values.push(req.params.id, req.user.id);

      const query = `
        UPDATE tags
        SET ${updates.join(', ')}
        WHERE id = $${paramCount} AND user_id = $${paramCount + 1}
        RETURNING *
      `;

      const result = await db.query(query, values);
      
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Tag not found' });
      }

      res.json({ tag: result.rows[0] });
    } catch (error) {
      next(error);
    }
  },

  async deleteTag(req, res, next) {
    try {
      const query = `
        DELETE FROM tags
        WHERE id = $1 AND user_id = $2
        RETURNING id
      `;

      const result = await db.query(query, [req.params.id, req.user.id]);
      
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Tag not found' });
      }

      res.json({ message: 'Tag deleted successfully' });
    } catch (error) {
      next(error);
    }
  },

  async getAIProviderSettings(req, res, next) {
    try {
      const settings = await User.getSettings(req.user.id);
      
      if (!settings) {
        return res.json({
          aiProvider: '',
          aiApiKey: '',
          aiApiUrl: '',
          aiModel: ''
        });
      }

      res.json({
        aiProvider: settings.ai_provider || '',
        aiApiKey: settings.ai_api_key ? '***' : '',
        aiApiUrl: settings.ai_api_url || '',
        aiModel: settings.ai_model || ''
      });
    } catch (error) {
      next(error);
    }
  },

  async updateAIProviderSettings(req, res, next) {
    try {
      const { aiProvider, aiApiKey, aiApiUrl, aiModel } = req.body;
      const normalizedProvider = aiProvider ? String(aiProvider).trim() : '';

      // Validate AI provider
      const validProviders = VALID_AI_PROVIDERS;
      if (normalizedProvider && !validProviders.includes(normalizedProvider)) {
        return res.status(400).json({ 
          error: 'Invalid AI provider. Must be one of: ' + validProviders.join(', ')
        });
      }

      if (HOST_CLI_AI_PROVIDERS.includes(normalizedProvider) && !canConfigureHostCliProvider(req.user)) {
        return res.status(403).json({
          error: 'CLI AI providers use backend host authentication and can only be configured by an admin or owner'
        });
      }

      if (!normalizedProvider) {
        const settings = await User.updateSettings(req.user.id, {
          ai_provider: null,
          ai_api_key: null,
          ai_api_url: null,
          ai_model: null
        });

        return res.json({
          message: 'AI provider settings cleared successfully',
          aiProvider: settings.ai_provider || '',
          aiApiKey: '',
          aiApiUrl: settings.ai_api_url || '',
          aiModel: settings.ai_model || ''
        });
      }

      // Validate required fields
      if (providerRequiresApiKey(normalizedProvider) && !aiApiKey) {
        return res.status(400).json({ 
          error: 'API key is required for ' + normalizedProvider 
        });
      }

      if (URL_REQUIRED_AI_PROVIDERS.includes(normalizedProvider) && !aiApiUrl) {
        return res.status(400).json({ 
          error: 'API URL is required for ' + normalizedProvider 
        });
      }

      if (normalizedProvider === 'custom' && !String(aiModel || '').trim()) {
        return res.status(400).json({ error: 'Model is required for custom' });
      }

      if (aiApiUrl) {
        await validateAiProviderUrl(normalizedProvider, aiApiUrl);
      }

      const aiSettings = {
        ai_provider: normalizedProvider,
        ai_api_url: aiApiUrl,
        ai_model: aiModel
      };

      // Preserve existing key when client echoes back the masked placeholder
      if (aiApiKey !== undefined && aiApiKey !== '***') {
        aiSettings.ai_api_key = aiApiKey;
      }

      const settings = await User.updateSettings(req.user.id, aiSettings);
      
      res.json({
        message: 'AI provider settings updated successfully',
        aiProvider: settings.ai_provider,
        aiApiKey: settings.ai_api_key ? '***' : '', // Mask the API key in response
        aiApiUrl: settings.ai_api_url,
        aiModel: settings.ai_model
      });
    } catch (error) {
      if (error.code === 'INVALID_OUTBOUND_URL') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  },

  async getCusipAIProviderSettings(req, res, next) {
    try {
      const settings = await User.getSettings(req.user.id);

      if (!settings) {
        return res.json({
          cusipAiProvider: '',
          cusipAiApiKey: '',
          cusipAiApiUrl: '',
          cusipAiModel: '',
          useMainProvider: true
        });
      }

      // If no CUSIP-specific provider is set, indicate to use main provider
      const useMainProvider = !settings.cusip_ai_provider;

      res.json({
        cusipAiProvider: settings.cusip_ai_provider || '',
        cusipAiApiKey: settings.cusip_ai_api_key ? '***' : '',
        cusipAiApiUrl: settings.cusip_ai_api_url || '',
        cusipAiModel: settings.cusip_ai_model || '',
        useMainProvider
      });
    } catch (error) {
      next(error);
    }
  },

  async updateCusipAIProviderSettings(req, res, next) {
    try {
      const { cusipAiProvider, cusipAiApiKey, cusipAiApiUrl, cusipAiModel, useMainProvider } = req.body;
      const normalizedProvider = cusipAiProvider ? String(cusipAiProvider).trim() : '';

      // If useMainProvider is true, clear CUSIP-specific settings
      if (useMainProvider || !normalizedProvider) {
        const cusipAiSettings = {
          cusip_ai_provider: null,
          cusip_ai_api_key: null,
          cusip_ai_api_url: null,
          cusip_ai_model: null
        };

        await User.updateSettings(req.user.id, cusipAiSettings);

        return res.json({
          message: 'CUSIP AI settings cleared - will use main AI provider',
          useMainProvider: true
        });
      }

      // Validate AI provider
      const validProviders = VALID_AI_PROVIDERS;
      if (normalizedProvider && !validProviders.includes(normalizedProvider)) {
        return res.status(400).json({
          error: 'Invalid AI provider. Must be one of: ' + validProviders.join(', ')
        });
      }

      if (HOST_CLI_AI_PROVIDERS.includes(normalizedProvider) && !canConfigureHostCliProvider(req.user)) {
        return res.status(403).json({
          error: 'CLI AI providers use backend host authentication and can only be configured by an admin or owner'
        });
      }

      // Validate required fields based on provider type
      if (providerRequiresApiKey(normalizedProvider) && !cusipAiApiKey) {
        return res.status(400).json({
          error: 'API key is required for ' + normalizedProvider
        });
      }

      if (URL_REQUIRED_AI_PROVIDERS.includes(normalizedProvider) && !cusipAiApiUrl) {
        return res.status(400).json({
          error: 'API URL is required for ' + normalizedProvider
        });
      }

      if (normalizedProvider === 'custom' && !String(cusipAiModel || '').trim()) {
        return res.status(400).json({ error: 'Model is required for custom' });
      }

      if (cusipAiApiUrl) {
        await validateAiProviderUrl(normalizedProvider, cusipAiApiUrl);
      }

      const cusipAiSettings = {
        cusip_ai_provider: normalizedProvider,
        cusip_ai_api_url: cusipAiApiUrl,
        cusip_ai_model: cusipAiModel
      };

      // Preserve existing key when client echoes back the masked placeholder
      if (cusipAiApiKey !== undefined && cusipAiApiKey !== '***') {
        cusipAiSettings.cusip_ai_api_key = cusipAiApiKey;
      }

      const settings = await User.updateSettings(req.user.id, cusipAiSettings);

      res.json({
        message: 'CUSIP AI provider settings updated successfully',
        cusipAiProvider: settings.cusip_ai_provider,
        cusipAiApiKey: settings.cusip_ai_api_key ? '***' : '',
        cusipAiApiUrl: settings.cusip_ai_api_url,
        cusipAiModel: settings.cusip_ai_model,
        useMainProvider: false
      });
    } catch (error) {
      if (error.code === 'INVALID_OUTBOUND_URL') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  },

  async resetSettings(req, res, next) {
    try {
      res.json({
        message: 'Settings reset not yet implemented',
        reset: false
      });
    } catch (error) {
      next(error);
    }
  },

  async getTradingProfile(req, res, next) {
    try {
      const settings = await User.getSettings(req.user.id);
      
      if (!settings) {
        const newSettings = await User.createSettings(req.user.id);
        return res.json({ 
          tradingProfile: {
            tradingStrategies: [],
            tradingStyles: [],
            riskTolerance: 'moderate',
            primaryMarkets: [],
            experienceLevel: 'intermediate',
            averagePositionSize: 'medium',
            tradingGoals: [],
            preferredSectors: [],
            aboutTrading: '',
            aiMemoryNotes: [],
            postExitExcursionWindowMode: 'auto',
            postExitExcursionWindowMinutes: null
          }
        });
      }

      const tradingProfile = {
        tradingStrategies: settings.trading_strategies || [],
        tradingStyles: settings.trading_styles || [],
        riskTolerance: settings.risk_tolerance || 'moderate',
        primaryMarkets: settings.primary_markets || [],
        experienceLevel: settings.experience_level || 'intermediate',
        averagePositionSize: settings.average_position_size || 'medium',
        tradingGoals: settings.trading_goals || [],
        preferredSectors: settings.preferred_sectors || [],
        aboutTrading: settings.about_trading || '',
        aiMemoryNotes: Array.isArray(settings.ai_memory_notes) ? settings.ai_memory_notes : [],
        postExitExcursionWindowMode: settings.post_exit_excursion_window_mode || 'auto',
        postExitExcursionWindowMinutes: settings.post_exit_excursion_window_minutes || null
      };

      res.json({ tradingProfile });
    } catch (error) {
      next(error);
    }
  },

  async updateTradingProfile(req, res, next) {
    try {
      const {
        tradingStrategies,
        tradingStyles,
        riskTolerance,
        primaryMarkets,
        experienceLevel,
        averagePositionSize,
        tradingGoals,
        preferredSectors,
        aboutTrading,
        aiMemoryNotes,
        postExitExcursionWindowMode,
        postExitExcursionWindowMinutes
      } = req.body;

      // Validate the data
      const validRiskLevels = ['conservative', 'moderate', 'aggressive'];
      const validExperienceLevels = ['beginner', 'intermediate', 'advanced', 'expert'];
      const validPositionSizes = ['small', 'medium', 'large'];
      const validPostExitWindowModes = ['auto', 'manual'];

      if (riskTolerance && !validRiskLevels.includes(riskTolerance)) {
        return res.status(400).json({ error: 'Invalid risk tolerance level' });
      }

      if (experienceLevel && !validExperienceLevels.includes(experienceLevel)) {
        return res.status(400).json({ error: 'Invalid experience level' });
      }

      if (averagePositionSize && !validPositionSizes.includes(averagePositionSize)) {
        return res.status(400).json({ error: 'Invalid position size' });
      }

      if (postExitExcursionWindowMode && !validPostExitWindowModes.includes(postExitExcursionWindowMode)) {
        return res.status(400).json({ error: 'Invalid post-exit excursion window mode' });
      }

      // Free-text self-description and AI memory notes feed every AI prompt
      // through the trader dossier, so keep them bounded.
      const AITraderContext = require('../services/aiTraderContext');
      if (aboutTrading !== undefined && aboutTrading !== null && typeof aboutTrading !== 'string') {
        return res.status(400).json({ error: 'aboutTrading must be text' });
      }
      const normalizedAbout = typeof aboutTrading === 'string' ? aboutTrading.trim() : '';
      if (normalizedAbout.length > AITraderContext.MAX_ABOUT_CHARS) {
        return res.status(400).json({ error: `aboutTrading must be at most ${AITraderContext.MAX_ABOUT_CHARS} characters` });
      }
      if (aiMemoryNotes !== undefined && aiMemoryNotes !== null && !Array.isArray(aiMemoryNotes)) {
        return res.status(400).json({ error: 'aiMemoryNotes must be a list of short notes' });
      }
      const normalizedNotes = (Array.isArray(aiMemoryNotes) ? aiMemoryNotes : [])
        .map(note => (typeof note === 'string' ? note.replace(/\s+/g, ' ').trim() : ''))
        .filter(Boolean);
      if (normalizedNotes.length > AITraderContext.MAX_MEMORY_NOTES) {
        return res.status(400).json({ error: `At most ${AITraderContext.MAX_MEMORY_NOTES} AI memory notes are allowed` });
      }
      if (normalizedNotes.some(note => note.length > AITraderContext.MAX_MEMORY_NOTE_CHARS)) {
        return res.status(400).json({ error: `Each AI memory note must be at most ${AITraderContext.MAX_MEMORY_NOTE_CHARS} characters` });
      }
      const parsedPostExitMinutes = postExitExcursionWindowMinutes === null || postExitExcursionWindowMinutes === undefined || postExitExcursionWindowMinutes === ''
        ? null
        : parseInt(postExitExcursionWindowMinutes, 10);

      if (parsedPostExitMinutes !== null && (!Number.isInteger(parsedPostExitMinutes) || parsedPostExitMinutes <= 0)) {
        return res.status(400).json({ error: 'Invalid post-exit excursion window minutes' });
      }

      const profileData = {
        tradingStrategies: tradingStrategies || [],
        tradingStyles: tradingStyles || [],
        riskTolerance: riskTolerance || 'moderate',
        primaryMarkets: primaryMarkets || [],
        experienceLevel: experienceLevel || 'intermediate',
        averagePositionSize: averagePositionSize || 'medium',
        tradingGoals: tradingGoals || [],
        preferredSectors: preferredSectors || [],
        postExitExcursionWindowMode: postExitExcursionWindowMode || 'auto',
        postExitExcursionWindowMinutes: parsedPostExitMinutes
      };
      // Memory notes accumulate through AI chat and the self-description is
      // optional, so a client that does not send these keys (older mobile
      // builds, partial updates) must not erase them. Only an explicit value
      // (including null / []) replaces what is stored.
      if (aboutTrading !== undefined) profileData.aboutTrading = normalizedAbout || null;
      if (aiMemoryNotes !== undefined) profileData.aiMemoryNotes = normalizedNotes;

      const updatedSettings = await User.updateSettings(req.user.id, profileData);
      // Every AI prompt reads the profile through the cached dossier.
      AITraderContext.invalidate(req.user.id);
      
      res.json({ 
        message: 'Trading profile updated successfully',
        tradingProfile: profileData
      });
    } catch (error) {
      next(error);
    }
  },

  async exportUserData(req, res, next) {
    try {
      const userId = req.user.id;
      console.log('[EXPORT] Starting full data export for user:', userId);

      // Get user profile
      const userResult = await db.query(
        `SELECT username, full_name, email, timezone FROM users WHERE id = $1`,
        [userId]
      );
      const user = userResult.rows[0];

      // Get user settings (includes trading profile and ALL settings)
      const settingsResult = await db.query(
        `SELECT * FROM user_settings WHERE user_id = $1`,
        [userId]
      );
      const settings = settingsResult.rows[0];

      // Get all trades with ALL fields
      const tradesResult = await db.query(
        `SELECT * FROM trades WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      );
      const trades = tradesResult.rows;
      console.log(`[EXPORT] Exporting ${trades.length} trades`);

      // Get all tags
      const tagsResult = await db.query(
        `SELECT * FROM tags WHERE user_id = $1`,
        [userId]
      );
      const tags = tagsResult.rows;

      // Get equity history (with fallback to equity_snapshots if equity_history doesn't exist)
      let equityHistory = [];
      try {
        const equityResult = await db.query(
          `SELECT * FROM equity_history WHERE user_id = $1 ORDER BY date`,
          [userId]
        );
        equityHistory = equityResult.rows;
      } catch (error) {
        // If equity_history doesn't exist, try equity_snapshots
        try {
          const equitySnapshotsResult = await db.query(
            `SELECT
              user_id,
              snapshot_date as date,
              equity_amount as equity,
              0.00 as pnl,
              created_at,
              updated_at
            FROM equity_snapshots WHERE user_id = $1 ORDER BY snapshot_date`,
            [userId]
          );
          equityHistory = equitySnapshotsResult.rows;
        } catch (snapshotError) {
          // If neither table exists, continue with empty equity history
          console.warn('[EXPORT] No equity tracking tables found, continuing with empty equity history');
        }
      }

      // Get diary entries (excluding playbook to avoid duplicates)
      let diaryEntries = [];
      try {
        const diaryResult = await db.query(
          `SELECT * FROM diary_entries WHERE user_id = $1 ORDER BY entry_date`,
          [userId]
        );
        diaryEntries = diaryResult.rows;
        console.log(`[EXPORT] Exporting ${diaryEntries.length} diary entries`);
      } catch (error) {
        console.warn('[EXPORT] Unable to fetch diary entries:', error.message);
      }

      // Get diary templates
      let diaryTemplates = [];
      try {
        const templatesResult = await db.query(
          `SELECT * FROM diary_templates WHERE user_id = $1 ORDER BY created_at`,
          [userId]
        );
        diaryTemplates = templatesResult.rows;
        console.log(`[EXPORT] Exporting ${diaryTemplates.length} diary templates`);
      } catch (error) {
        console.warn('[EXPORT] Unable to fetch diary templates:', error.message);
      }

      // Get broker fee settings
      let brokerFeeSettings = [];
      try {
        const brokerFeesResult = await db.query(
          `SELECT * FROM broker_fee_settings WHERE user_id = $1 ORDER BY broker, instrument`,
          [userId]
        );
        brokerFeeSettings = brokerFeesResult.rows;
        console.log(`[EXPORT] Exporting ${brokerFeeSettings.length} broker fee settings`);
      } catch (error) {
        console.warn('[EXPORT] Unable to fetch broker fee settings:', error.message);
      }

      let feeProfiles = [];
      try {
        feeProfiles = await FeeProfileService.getProfiles(userId);
        console.log(`[EXPORT] Exporting ${feeProfiles.length} fee profiles`);
      } catch (error) {
        console.warn('[EXPORT] Unable to fetch fee profiles:', error.message);
      }

      // Get trade charts (TradingView links)
      let tradeCharts = [];
      try {
        const chartsResult = await db.query(
          `SELECT tc.* FROM trade_charts tc
           INNER JOIN trades t ON tc.trade_id = t.id
           WHERE t.user_id = $1
           ORDER BY tc.uploaded_at`,
          [userId]
        );
        tradeCharts = chartsResult.rows;
        console.log(`[EXPORT] Exporting ${tradeCharts.length} trade charts`);
      } catch (error) {
        console.warn('[EXPORT] Unable to fetch trade charts:', error.message);
      }

      // Get admin settings (only for admin users)
      let adminSettings = null;
      if (req.user.role === 'admin') {
        try {
          const adminSettingsResult = await db.query(
            `SELECT setting_key, setting_value FROM admin_settings`
          );
          // Convert to object for easier handling
          adminSettings = {};
          for (const row of adminSettingsResult.rows) {
            adminSettings[row.setting_key] = row.setting_value;
          }
          console.log(`[EXPORT] Exporting ${Object.keys(adminSettings).length} admin settings`);
        } catch (error) {
          console.warn('[EXPORT] Unable to fetch admin settings:', error.message);
        }
      }

      // Helper to auto-convert rows, excluding internal fields
      const convertRows = (rows, opts = {}) => {
        const { exclude = [], addOriginalId = false } = opts;
        const excludeSet = new Set(['user_id', ...exclude]);
        return rows.map(row => {
          const converted = {};
          if (addOriginalId) converted.originalId = row.id;
          for (const [key, value] of Object.entries(row)) {
            if (excludeSet.has(key)) continue;
            if (addOriginalId && key === 'id') continue;
            const camelKey = key === 'ai_analysis_instructions' ? key : toCamelCase(key);
            converted[camelKey] = value;
          }
          return converted;
        });
      };

      // Fetch additional user-owned tables dynamically
      const fetchUserTable = async (tableName, orderBy = 'created_at') => {
        try {
          const result = await db.query(
            `SELECT * FROM ${tableName} WHERE user_id = $1 ORDER BY ${orderBy}`,
            [userId]
          );
          return result.rows;
        } catch (error) {
          console.warn(`[EXPORT] Unable to fetch ${tableName}:`, error.message);
          return [];
        }
      };

      // Fetch additional user-owned tables
      const [watchlists, watchlistItems, priceAlerts, instrumentTemplates,
             generalNotes, customCsvMappings, behavioralSettings, healthData,
             allocationGroups, tradeAllocations] = await Promise.all([
        fetchUserTable('watchlists'),
        // watchlist_items needs a join to get items for the user's watchlists
        (async () => {
          try {
            const result = await db.query(
              `SELECT wi.* FROM watchlist_items wi
               INNER JOIN watchlists w ON wi.watchlist_id = w.id
               WHERE w.user_id = $1
               ORDER BY wi.added_at`,
              [userId]
            );
            return result.rows;
          } catch (error) {
            console.warn('[EXPORT] Unable to fetch watchlist_items:', error.message);
            return [];
          }
        })(),
        fetchUserTable('price_alerts'),
        fetchUserTable('instrument_templates'),
        fetchUserTable('general_notes'),
        fetchUserTable('custom_csv_mappings'),
        fetchUserTable('behavioral_settings', 'user_id'),
        fetchUserTable('health_data', 'date'),
        fetchUserTable('allocation_groups', 'sort_order'),
        (async () => {
          try {
            const result = await db.query(
              `SELECT ta.*
               FROM trade_allocations ta
               JOIN trades t ON t.id = ta.trade_id
               JOIN allocation_groups ag ON ag.id = ta.allocation_group_id
               WHERE t.user_id = $1 AND ag.user_id = $1
               ORDER BY ta.created_at`,
              [userId]
            );
            return result.rows;
          } catch (error) {
            console.warn('[EXPORT] Unable to fetch trade allocations:', error.message);
            return [];
          }
        })()
      ]);

      // Settings: exclude internal fields, convert all remaining dynamically
      const SETTINGS_EXCLUDE = ['id', 'user_id', 'created_at', 'updated_at'];

      // Trading profile fields to extract from settings into a separate section
      const TRADING_PROFILE_FIELDS = new Set([
        'trading_strategies', 'trading_styles', 'risk_tolerance',
        'primary_markets', 'experience_level', 'average_position_size',
        'trading_goals', 'preferred_sectors'
      ]);

      let settingsExport = null;
      let tradingProfileExport = null;
      if (settings) {
        const settingsConverted = {};
        const profileConverted = {};
        for (const [key, value] of Object.entries(settings)) {
          if (SETTINGS_EXCLUDE.includes(key)) continue;
          const camelKey = key === 'ai_analysis_instructions' ? key : toCamelCase(key);
          if (TRADING_PROFILE_FIELDS.has(key)) {
            profileConverted[camelKey] = value;
          } else {
            settingsConverted[camelKey] = value;
          }
        }
        settingsExport = settingsConverted;
        tradingProfileExport = profileConverted;
      }

      // Build trade charts with trade_id remapped to originalTradeId
      const tradeChartsExport = tradeCharts.map(chart => {
        const converted = keysToCamelCase(chart);
        converted.originalTradeId = chart.trade_id;
        delete converted.tradeId;
        delete converted.id;
        return converted;
      });

      const tradeAllocationsExport = tradeAllocations.map(allocation => ({
        originalTradeId: allocation.trade_id,
        originalAllocationGroupId: allocation.allocation_group_id,
        allocationRatio: allocation.allocation_ratio,
        inputMethod: allocation.input_method,
        originalQuantitySnapshot: allocation.original_quantity_snapshot,
        createdAt: allocation.created_at,
        updatedAt: allocation.updated_at
      }));

      // Create export data - Version 3.0 with dynamic field mapping
      const nameParts = (user.full_name || '').trim().split(/\s+/);
      const firstName = nameParts[0] || '';
      const lastName = nameParts.slice(1).join(' ') || '';

      const exportData = {
        exportVersion: '3.0',
        exportDate: new Date().toISOString(),
        user: {
          username: user.username,
          firstName,
          lastName,
          fullName: user.full_name,
          email: user.email,
          timezone: user.timezone
        },
        settings: settingsExport,
        tradingProfile: tradingProfileExport,
        // Trades: auto-convert all fields, add originalId, exclude user_id
        trades: convertRows(trades, { addOriginalId: true }),
        tags: tags.map(tag => ({ name: tag.name, color: tag.color })),
        equityHistory: equityHistory.map(equity => ({
          date: equity.date,
          equity: equity.equity,
          pnl: equity.pnl
        })),
        // Diary entries: auto-convert all fields
        diaryEntries: convertRows(diaryEntries, { addOriginalId: true }),
        // Diary templates: auto-convert
        diaryTemplates: convertRows(diaryTemplates),
        // Broker fee settings: auto-convert
        brokerFeeSettings: convertRows(brokerFeeSettings),
        // Named fee profiles use account identifiers instead of database IDs
        // so assignments remain portable across installations.
        feeProfiles: feeProfiles.map(profile => ({
          name: profile.name,
          notes: profile.notes,
          isZeroFee: profile.isZeroFee,
          rates: profile.rates,
          accountIdentifiers: profile.accounts.map(account => account.accountIdentifier).filter(Boolean)
        })),
        // Trade charts with originalTradeId for remapping
        tradeCharts: tradeChartsExport,
        // Additional user-owned tables (NEW in v3.0)
        watchlists: convertRows(watchlists, { addOriginalId: true }),
        watchlistItems: convertRows(watchlistItems, { addOriginalId: true }),
        priceAlerts: convertRows(priceAlerts),
        instrumentTemplates: convertRows(instrumentTemplates),
        generalNotes: convertRows(generalNotes),
        customCsvMappings: convertRows(customCsvMappings),
        behavioralSettings: convertRows(behavioralSettings),
        healthData: convertRows(healthData),
        allocationGroups: convertRows(allocationGroups, { addOriginalId: true }),
        tradeAllocations: tradeAllocationsExport,
        // Admin settings (only included for admin exports)
        adminSettings: adminSettings
      };

      console.log('[EXPORT] Export complete. Total trades:', trades.length,
                  'Diary entries:', diaryEntries.length,
                  'Templates:', diaryTemplates.length,
                  'Broker fees:', brokerFeeSettings.length,
                  'Fee profiles:', feeProfiles.length,
                  'Trade charts:', tradeCharts.length,
                  'Watchlists:', watchlists.length,
                  'Admin settings:', adminSettings ? Object.keys(adminSettings).length : 0);

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename=tradetally-export-${new Date().toISOString().split('T')[0]}.json`);
      res.json(exportData);
    } catch (error) {
      console.error('[EXPORT] Export failed:', error);
      next(error);
    }
  },

  async importUserData(req, res, next) {
    try {
      console.log('[IMPORT] Import request received:', req.file ? 'File present' : 'No file');
      const userId = req.user.id;
      const file = req.file;

      if (!file) {
        console.log('[IMPORT] No file uploaded in request');
        return res.status(400).json({ error: 'No file uploaded' });
      }

      console.log('[IMPORT] File details:', { name: file.originalname, size: file.size, mimetype: file.mimetype });
      console.log('[IMPORT] User ID:', userId);

      let importData;
      try {
        importData = JSON.parse(file.buffer.toString());
        console.log('[IMPORT] JSON parsed successfully, keys:', Object.keys(importData));
        console.log('[IMPORT] Export version:', importData.exportVersion);
        console.log('[IMPORT] Number of trades in file:', importData.trades?.length || 0);
        console.log('[IMPORT] Number of tags in file:', importData.tags?.length || 0);
        console.log('[IMPORT] Number of diary entries in file:', importData.diaryEntries?.length || 0);
        console.log('[IMPORT] Number of templates in file:', importData.diaryTemplates?.length || 0);
        console.log('[IMPORT] Number of broker fees in file:', importData.brokerFeeSettings?.length || 0);
        console.log('[IMPORT] Number of fee profiles in file:', importData.feeProfiles?.length || 0);
      } catch (error) {
        console.error('[IMPORT] JSON parse error:', error);
        return res.status(400).json({ error: 'Invalid JSON file' });
      }

      // Validate import data structure
      if (!importData.exportVersion || !importData.trades) {
        console.log('[IMPORT] Invalid export structure:', {
          hasVersion: !!importData.exportVersion,
          hasTrades: !!importData.trades,
          keys: Object.keys(importData)
        });
        return res.status(400).json({ error: 'Invalid TradeTally export file' });
      }

      // NOTE: No tier limit check for TradeTally export imports
      // This is for data portability - users should be able to restore their own exported data
      // The tier limit (100 trades per import for free tier) only applies to CSV broker imports
      console.log(`[IMPORT] Processing TradeTally export with ${importData.trades?.length || 0} trades (no tier limit for exports)`);

      // Ensure database schema is ready before import
      try {
        const tableCheckQuery = `
          SELECT
            EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'trades') as has_trades,
            EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'tags') as has_tags,
            EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'users') as has_users
        `;
        const tableCheck = await db.query(tableCheckQuery);

        if (!tableCheck.rows[0].has_trades || !tableCheck.rows[0].has_tags || !tableCheck.rows[0].has_users) {
          console.error('[IMPORT] Database schema not ready:', tableCheck.rows[0]);
          return res.status(500).json({
            error: 'Database schema not initialized. Please restart the application to run migrations first.',
            details: 'The database tables required for import do not exist yet.'
          });
        }
      } catch (schemaError) {
        console.error('[IMPORT] Schema check failed:', schemaError);
        return res.status(500).json({
          error: 'Unable to verify database schema',
          details: schemaError.message
        });
      }

      console.log('[IMPORT] Starting database connection...');
      const client = await db.connect();
      console.log('[IMPORT] Database connection established');
      clearTableColumnsCache();

      // Determine if this is a v3.0+ dynamic import or legacy. Numeric
      // comparison — a lexicographic string compare would route a future
      // '10.0' export ('1' < '3') to the legacy path.
      const isV3 = parseFloat(importData.exportVersion) >= 3;

      // Counters for import results
      let tradesAdded = 0;
      let tradesSkipped = 0;
      let tagsAdded = 0;
      let equityAdded = 0;
      let diaryAdded = 0;
      let diarySkipped = 0;
      let templatesAdded = 0;
      let templatesSkipped = 0;
      let brokerFeesAdded = 0;
      let brokerFeesSkipped = 0;
      let feeProfilesAdded = 0;
      let feeProfilesSkipped = 0;
      let additionalTablesImported = {};

      // Map old trade IDs to new trade IDs for diary entry linked_trades
      const tradeIdMap = new Map();
      // Map old watchlist IDs to new IDs for watchlist_items
      const watchlistIdMap = new Map();
      // Map old allocation group IDs to restored IDs for trade allocations.
      const allocationGroupIdMap = new Map();

      // ============================================
      // Dynamic insert helper for v3.0+
      // Converts camelCase keys to snake_case, filters against actual DB columns,
      // handles JSONB serialization, and builds INSERT dynamically.
      // Returns nothing when the row already exists. A unique violation would
      // abort the transaction and lose the whole import.
      // ============================================
      const dynamicInsert = async (dbClient, tableName, record, overrides = {}) => {
        const tableColumns = await getTableColumns(dbClient, tableName);
        if (Object.keys(tableColumns).length === 0) {
          console.warn(`[IMPORT] Table ${tableName} not found in schema, skipping`);
          return null;
        }

        // Convert camelCase keys to snake_case
        const snakeRecord = keysToSnakeCase(record);

        // Apply overrides (e.g., user_id)
        for (const [key, value] of Object.entries(overrides)) {
          snakeRecord[key] = value;
        }

        // Filter to only columns that exist in the DB, skip 'id' (auto-generated)
        const columns = [];
        const values = [];
        const placeholders = [];
        let paramIndex = 1;

        for (const [col, value] of Object.entries(snakeRecord)) {
          if (col === 'id') continue; // Skip primary key, let DB auto-generate
          if (col === 'original_id') continue; // Export-only field
          if (!tableColumns[col]) continue; // Column doesn't exist in DB

          columns.push(col);

          // Handle JSONB serialization - must stringify BOTH objects AND arrays for JSONB columns
          // The pg driver serializes JS arrays as PostgreSQL array format {..} which is invalid for JSONB
          const colInfo = tableColumns[col];
          if ((colInfo.dataType === 'jsonb' || colInfo.dataType === 'json' || colInfo.udtName === 'jsonb' || colInfo.udtName === 'json') && value != null) {
            values.push(typeof value === 'string' ? value : JSON.stringify(value));
          } else {
            values.push(value);
          }

          placeholders.push(`$${paramIndex}`);
          paramIndex++;
        }

        if (columns.length === 0) return null;

        const result = await dbClient.query(
          `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})
           ON CONFLICT DO NOTHING RETURNING id`,
          values
        );
        return result.rows[0];
      };

      try {
        console.log('[IMPORT] Starting database transaction...');
        await client.query('BEGIN');

        // ============================================
        // 1. Import tags first (needed for trades)
        // ============================================
        if (importData.tags && importData.tags.length > 0) {
          console.log(`[IMPORT] Processing ${importData.tags.length} tags...`);
          for (const tag of importData.tags) {
            try {
              const existingTag = await client.query(
                `SELECT id FROM tags WHERE user_id = $1 AND name = $2`,
                [userId, tag.name]
              );

              if (existingTag.rows.length === 0) {
                await client.query(
                  `INSERT INTO tags (user_id, name, color) VALUES ($1, $2, $3)`,
                  [userId, tag.name, tag.color]
                );
                tagsAdded++;
              }
            } catch (tagError) {
              console.error('[IMPORT] Error processing tag:', tag, tagError);
              throw tagError;
            }
          }
          console.log(`[IMPORT] Tags: ${tagsAdded} added`);
        }

        // ============================================
        // 2. Import trades
        // ============================================
        if (importData.trades && importData.trades.length > 0) {
          console.log(`[IMPORT] Processing ${importData.trades.length} trades (v3: ${isV3})...`);

          const importTimezone = await getUserTimezone(userId);

          for (let i = 0; i < importData.trades.length; i++) {
            const rawTrade = importData.trades[i];
            const trade = recomputeImportedTradePnl(rawTrade, importTimezone);
            try {
              // Duplicate detection: same for both v2 and v3
              const symbol = trade.symbol ?? trade[toSnakeCase('symbol')];
              const side = trade.side ?? trade[toSnakeCase('side')];
              const quantity = trade.quantity ?? trade[toSnakeCase('quantity')];
              const entryPrice = trade.entryPrice ?? trade.entry_price;
              const entryTime = trade.entryTime ?? trade.entry_time ?? null;

              const existingTrade = await client.query(
                `SELECT id FROM trades
                 WHERE user_id = $1
                 AND symbol = $2
                 AND side = $3
                 AND quantity = $4
                 AND entry_price = $5
                 AND (entry_time IS NOT DISTINCT FROM $6)`,
                [userId, symbol, side, quantity, entryPrice, entryTime]
              );

              if (existingTrade.rows.length === 0) {
                let newId;

                if (isV3) {
                  // v3.0 dynamic insert
                  const result = await dynamicInsert(client, 'trades', trade, {
                    user_id: userId,
                    import_id: null // Original import_id won't exist in target DB
                  });
                  newId = result ? result.id : null;
                } else {
                  // Legacy v1.0/2.0/2.1 hardcoded insert
                  const result = await client.query(
                    `INSERT INTO trades (
                      user_id, symbol, side, quantity, entry_price, exit_price,
                      entry_time, exit_time, trade_date,
                      pnl, pnl_percent,
                      commission, entry_commission, exit_commission, fees,
                      broker, strategy, setup,
                      strategy_confidence, classification_method, classification_metadata, manual_override,
                      stop_loss, take_profit, r_value,
                      quality_grade, quality_score, quality_metrics,
                      executions, mae, mfe, confidence, chart_url,
                      notes, tags, is_public,
                      instrument_type, strike_price, expiration_date, option_type,
                      contract_size, underlying_symbol, contract_month, contract_year,
                      tick_size, point_value, underlying_asset,
                      news_events, has_news, news_sentiment, news_checked_at,
                      heart_rate, sleep_score, sleep_hours, stress_level,
                      auto_closed, auto_close_reason,
                      original_currency, exchange_rate,
                      original_entry_price_currency, original_exit_price_currency,
                      original_pnl_currency, original_commission_currency, original_fees_currency,
                      import_id, enrichment_status, enrichment_completed_at,
                      created_at, updated_at
                    ) VALUES (
                      $1, $2, $3, $4, $5, $6,
                      $7, $8, $9,
                      $10, $11,
                      $12, $13, $14, $15,
                      $16, $17, $18,
                      $19, $20, $21, $22,
                      $23, $24, $25,
                      $26, $27, $28,
                      $29, $30, $31, $32, $33,
                      $34, $35, $36,
                      $37, $38, $39, $40,
                      $41, $42, $43, $44,
                      $45, $46, $47,
                      $48, $49, $50, $51,
                      $52, $53, $54, $55,
                      $56, $57,
                      $58, $59,
                      $60, $61,
                      $62, $63, $64,
                      $65, $66, $67,
                      $68, $69
                    ) RETURNING id`,
                    [
                      userId, trade.symbol, trade.side, trade.quantity, trade.entryPrice, trade.exitPrice,
                      trade.entryTime, trade.exitTime, trade.tradeDate || (trade.entryTime ? trade.entryTime.split('T')[0] : null),
                      trade.pnl, trade.pnlPercent,
                      trade.commission || 0, trade.entryCommission || 0, trade.exitCommission || 0, trade.fees || 0,
                      trade.broker, trade.strategy, trade.setup,
                      trade.strategyConfidence, trade.classificationMethod,
                      trade.classificationMetadata ? JSON.stringify(trade.classificationMetadata) : null,
                      trade.manualOverride || false,
                      trade.stopLoss, trade.takeProfit, trade.rValue,
                      trade.qualityGrade, trade.qualityScore,
                      trade.qualityMetrics ? JSON.stringify(trade.qualityMetrics) : null,
                      trade.executions ? JSON.stringify(trade.executions) : null,
                      trade.mae, trade.mfe, trade.confidence ?? null, trade.chartUrl,
                      trade.notes, trade.tags || [], trade.isPublic || false,
                      trade.instrumentType || 'stock', trade.strikePrice, trade.expirationDate, trade.optionType,
                      trade.contractSize, trade.underlyingSymbol, trade.contractMonth, trade.contractYear,
                      trade.tickSize, trade.pointValue, trade.underlyingAsset,
                      trade.newsEvents ? JSON.stringify(trade.newsEvents) : '[]',
                      trade.hasNews || false, trade.newsSentiment, trade.newsCheckedAt,
                      trade.heartRate, trade.sleepScore, trade.sleepHours, trade.stressLevel,
                      trade.autoClosed || false, trade.autoCloseReason,
                      trade.originalCurrency || 'USD', trade.exchangeRate || 1.0,
                      trade.originalEntryPriceCurrency, trade.originalExitPriceCurrency,
                      trade.originalPnlCurrency, trade.originalCommissionCurrency, trade.originalFeesCurrency,
                      null,
                      trade.enrichmentStatus || 'completed', trade.enrichmentCompletedAt,
                      trade.createdAt || new Date(), trade.updatedAt || new Date()
                    ]
                  );
                  newId = result.rows[0] ? result.rows[0].id : null;
                }

                // Map old ID to new ID for diary entry linking
                if (trade.originalId && newId) {
                  tradeIdMap.set(trade.originalId, newId);
                }
                if (newId) tradesAdded++;
                else tradesSkipped++;
              } else {
                // Map existing trade ID for diary entry linking
                if (trade.originalId) {
                  tradeIdMap.set(trade.originalId, existingTrade.rows[0].id);
                }
                tradesSkipped++;
              }
            } catch (tradeError) {
              console.error('[IMPORT] Error processing trade:', trade.symbol || trade.originalId, tradeError.message);
              throw tradeError;
            }
          }
          console.log(`[IMPORT] Trades: ${tradesAdded} added, ${tradesSkipped} skipped`);
          console.log(`[IMPORT] Trade ID mappings created: ${tradeIdMap.size}`);
        }

        // ============================================
        // 2a. Import optional allocation groups and proportional splits
        // ============================================
        if (isV3 && importData.allocationGroups && importData.allocationGroups.length > 0) {
          let groupsAdded = 0;
          for (const group of importData.allocationGroups) {
            const name = String(group.name || '').trim();
            if (!name) continue;
            const existing = await client.query(
              `SELECT id FROM allocation_groups
               WHERE user_id = $1 AND LOWER(name) = LOWER($2) AND archived_at IS NULL`,
              [userId, name]
            );
            let newGroupId = existing.rows[0]?.id;
            if (!newGroupId) {
              const inserted = await dynamicInsert(client, 'allocation_groups', group, { user_id: userId });
              newGroupId = inserted?.id;
              if (newGroupId) groupsAdded++;
            }
            if (group.originalId && newGroupId) {
              allocationGroupIdMap.set(group.originalId, newGroupId);
            }
          }
          additionalTablesImported.allocationGroups = groupsAdded;
        }

        if (isV3 && importData.tradeAllocations && importData.tradeAllocations.length > 0) {
          let allocationsAdded = 0;
          const resolvedByTrade = new Map();
          for (const allocation of importData.tradeAllocations) {
            const oldTradeId = allocation.originalTradeId ?? allocation.original_trade_id;
            const oldGroupId = allocation.originalAllocationGroupId ?? allocation.original_allocation_group_id;
            const tradeId = tradeIdMap.get(oldTradeId);
            const groupId = allocationGroupIdMap.get(oldGroupId);
            const ratio = Number(allocation.allocationRatio ?? allocation.allocation_ratio);
            if (!tradeId || !groupId || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) continue;

            if (!resolvedByTrade.has(tradeId)) resolvedByTrade.set(tradeId, []);
            resolvedByTrade.get(tradeId).push({ allocation, groupId, ratio });
          }

          for (const [tradeId, resolvedAllocations] of resolvedByTrade) {
            const uniqueGroupIds = new Set(resolvedAllocations.map((item) => item.groupId));
            const ratioTotal = resolvedAllocations.reduce((sum, item) => sum + item.ratio, 0);
            if (
              resolvedAllocations.length < 2 ||
              uniqueGroupIds.size !== resolvedAllocations.length ||
              Math.abs(ratioTotal - 1) > 0.000001
            ) {
              console.warn(`[IMPORT] Skipping invalid allocation split for trade ${tradeId}`);
              continue;
            }

            for (const { allocation, groupId, ratio } of resolvedAllocations) {
              await client.query(
                `INSERT INTO trade_allocations (
                   trade_id, allocation_group_id, allocation_ratio,
                   input_method, original_quantity_snapshot, created_at, updated_at
                 ) VALUES ($1, $2, $3, $4, $5, COALESCE($6, CURRENT_TIMESTAMP), COALESCE($7, CURRENT_TIMESTAMP))
                 ON CONFLICT (trade_id, allocation_group_id) DO UPDATE SET
                   allocation_ratio = EXCLUDED.allocation_ratio,
                   input_method = EXCLUDED.input_method,
                   original_quantity_snapshot = EXCLUDED.original_quantity_snapshot,
                   updated_at = CURRENT_TIMESTAMP`,
                [
                  tradeId,
                  groupId,
                  ratio,
                  allocation.inputMethod === 'quantity' || allocation.input_method === 'quantity' ? 'quantity' : 'percentage',
                  allocation.originalQuantitySnapshot ?? allocation.original_quantity_snapshot ?? null,
                  allocation.createdAt ?? allocation.created_at ?? null,
                  allocation.updatedAt ?? allocation.updated_at ?? null
                ]
              );
              allocationsAdded++;
            }
          }
          additionalTablesImported.tradeAllocations = allocationsAdded;
        }

        // ============================================
        // 3. Import/Update user settings
        // ============================================
        if (importData.settings || importData.tradingProfile) {
          console.log('[IMPORT] Processing user settings...');
          const existingSettings = await client.query(
            `SELECT * FROM user_settings WHERE user_id = $1`,
            [userId]
          );

          const s = { ...(importData.settings || {}) };
          const imported_instructions = s.ai_analysis_instructions ?? s.aiAnalysisInstructions;
          if (imported_instructions !== undefined) {
            s.ai_analysis_instructions = normalizeAnalysisInstructions(imported_instructions);
            delete s.aiAnalysisInstructions;
          }
          const tp = importData.tradingProfile || {};

          if (isV3) {
            // v3.0 dynamic settings import
            const tableColumns = await getTableColumns(client, 'user_settings');
            const mergedSettings = { ...keysToSnakeCase(s), ...keysToSnakeCase(tp) };

            // Host CLI providers are admin-only; never allow import to bypass that.
            if (!canConfigureHostCliProvider(req.user)) {
              for (const col of ['ai_provider', 'cusip_ai_provider']) {
                if (HOST_CLI_AI_PROVIDERS.includes(String(mergedSettings[col] ?? '').trim())) {
                  delete mergedSettings[col];
                }
              }
            }

            // Encrypt AI provider keys like the legacy path does. Idempotent
            // for already-encrypted exports; protects plaintext keys from
            // hand-edited or cross-instance v3 files.
            if (mergedSettings.ai_api_key) {
              mergedSettings.ai_api_key = encryptKeyIfPresent(mergedSettings.ai_api_key);
            }
            if (mergedSettings.cusip_ai_api_key) {
              mergedSettings.cusip_ai_api_key = encryptKeyIfPresent(mergedSettings.cusip_ai_api_key);
            }

            // Filter to valid columns only
            const validSettings = {};
            for (const [col, value] of Object.entries(mergedSettings)) {
              if (col === 'id' || col === 'user_id' || col === 'created_at' || col === 'updated_at') continue;
              if (!tableColumns[col]) continue;
              validSettings[col] = value;
            }

            if (existingSettings.rows.length === 0) {
              // Build INSERT dynamically
              const columns = ['user_id', ...Object.keys(validSettings)];
              const values = [userId];
              const placeholders = ['$1'];
              let paramIndex = 2;

              for (const [col, value] of Object.entries(validSettings)) {
                const colInfo = tableColumns[col];
                if (colInfo && (colInfo.dataType === 'jsonb' || colInfo.dataType === 'json' || colInfo.udtName === 'jsonb' || colInfo.udtName === 'json') && value != null) {
                  values.push(typeof value === 'string' ? value : JSON.stringify(value));
                } else {
                  values.push(value);
                }
                placeholders.push(`$${paramIndex}`);
                paramIndex++;
              }

              await client.query(
                `INSERT INTO user_settings (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
                values
              );
              console.log('[IMPORT] Created new user settings (dynamic)');
            } else {
              // Build UPDATE dynamically
              const updates = [];
              const values = [];
              let paramCount = 1;

              for (const [col, value] of Object.entries(validSettings)) {
                if (value === undefined || value === null) continue;
                const colInfo = tableColumns[col];
                updates.push(`${col} = $${paramCount}`);
                if (colInfo && (colInfo.dataType === 'jsonb' || colInfo.dataType === 'json' || colInfo.udtName === 'jsonb' || colInfo.udtName === 'json') && value != null) {
                  values.push(typeof value === 'string' ? value : JSON.stringify(value));
                } else {
                  values.push(value);
                }
                paramCount++;
              }

              if (updates.length > 0) {
                values.push(userId);
                await client.query(
                  `UPDATE user_settings SET ${updates.join(', ')} WHERE user_id = $${paramCount}`,
                  values
                );
                console.log(`[IMPORT] Updated ${updates.length} user settings fields (dynamic)`);
              }
            }
          } else {
            // Legacy v1.0/2.0 hardcoded settings import
            if (!canConfigureHostCliProvider(req.user) && HOST_CLI_AI_PROVIDERS.includes(String(s.aiProvider ?? '').trim())) {
              delete s.aiProvider;
            }
            if (existingSettings.rows.length === 0) {
              await client.query(
                `INSERT INTO user_settings (
                  user_id, email_notifications, public_profile, default_tags, account_equity,
                  trading_strategies, trading_styles, risk_tolerance, primary_markets,
                  experience_level, average_position_size, trading_goals, preferred_sectors,
                  enable_trade_grouping, trade_grouping_time_gap_minutes,
                  default_broker, ai_provider, ai_api_key, ai_api_url, ai_model,
                  default_stop_loss_percent, default_stop_loss_type, default_stop_loss_dollars,
                  default_take_profit_type, default_take_profit_percent,
                  default_take_profit_r_multiple, default_take_profit_dollars,
                  analytics_chart_layout, auto_close_expired_options
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)`,
                [
                  userId,
                  s.emailNotifications ?? true,
                  s.publicProfile ?? false,
                  s.defaultTags || [],
                  s.accountEquity || null,
                  tp.tradingStrategies || [],
                  tp.tradingStyles || [],
                  tp.riskTolerance || 'moderate',
                  tp.primaryMarkets || [],
                  tp.experienceLevel || 'intermediate',
                  tp.averagePositionSize || 'medium',
                  tp.tradingGoals || [],
                  tp.preferredSectors || [],
                  s.enableTradeGrouping ?? true,
                  s.tradeGroupingTimeGapMinutes || 60,
                  s.defaultBroker || null,
                  s.aiProvider || null,
                  encryptKeyIfPresent(s.aiApiKey) || null,
                  s.aiApiUrl || null,
                  s.aiModel || null,
                  s.defaultStopLossPercent || null,
                  s.defaultStopLossType || 'percent',
                  s.defaultStopLossDollars ?? null,
                  s.defaultTakeProfitType || 'percent',
                  s.defaultTakeProfitPercent || null,
                  s.defaultTakeProfitRMultiple ?? null,
                  s.defaultTakeProfitDollars ?? null,
                  s.analyticsChartLayout ? JSON.stringify(s.analyticsChartLayout) : null,
                  s.autoCloseExpiredOptions ?? false
                ]
              );
              console.log('[IMPORT] Created new user settings');
            } else {
              const updates = [];
              const values = [];
              let paramCount = 1;

              if (s.defaultTags) {
                const mergedTags = [...new Set([
                  ...(existingSettings.rows[0].default_tags || []),
                  ...(s.defaultTags || [])
                ])];
                updates.push(`default_tags = $${paramCount++}`);
                values.push(mergedTags);
              }
              if (s.enableTradeGrouping !== undefined) { updates.push(`enable_trade_grouping = $${paramCount++}`); values.push(s.enableTradeGrouping); }
              if (s.tradeGroupingTimeGapMinutes !== undefined) { updates.push(`trade_grouping_time_gap_minutes = $${paramCount++}`); values.push(s.tradeGroupingTimeGapMinutes); }
              if (s.defaultBroker) { updates.push(`default_broker = $${paramCount++}`); values.push(s.defaultBroker); }
              if (s.aiProvider) { updates.push(`ai_provider = $${paramCount++}`); values.push(s.aiProvider); }
              if (s.aiApiKey) { updates.push(`ai_api_key = $${paramCount++}`); values.push(encryptKeyIfPresent(s.aiApiKey)); }
              if (s.aiApiUrl) { updates.push(`ai_api_url = $${paramCount++}`); values.push(s.aiApiUrl); }
              if (s.aiModel) { updates.push(`ai_model = $${paramCount++}`); values.push(s.aiModel); }
              if (s.defaultStopLossPercent !== undefined) { updates.push(`default_stop_loss_percent = $${paramCount++}`); values.push(s.defaultStopLossPercent); }
              if (s.defaultStopLossType !== undefined) { updates.push(`default_stop_loss_type = $${paramCount++}`); values.push(s.defaultStopLossType); }
              if (s.defaultStopLossDollars !== undefined) { updates.push(`default_stop_loss_dollars = $${paramCount++}`); values.push(s.defaultStopLossDollars); }
              if (s.defaultTakeProfitType !== undefined) { updates.push(`default_take_profit_type = $${paramCount++}`); values.push(s.defaultTakeProfitType); }
              if (s.defaultTakeProfitPercent !== undefined) { updates.push(`default_take_profit_percent = $${paramCount++}`); values.push(s.defaultTakeProfitPercent); }
              if (s.defaultTakeProfitRMultiple !== undefined) { updates.push(`default_take_profit_r_multiple = $${paramCount++}`); values.push(s.defaultTakeProfitRMultiple); }
              if (s.defaultTakeProfitDollars !== undefined) { updates.push(`default_take_profit_dollars = $${paramCount++}`); values.push(s.defaultTakeProfitDollars); }
              if (s.analyticsChartLayout) { updates.push(`analytics_chart_layout = $${paramCount++}`); values.push(JSON.stringify(s.analyticsChartLayout)); }
              if (s.autoCloseExpiredOptions !== undefined) { updates.push(`auto_close_expired_options = $${paramCount++}`); values.push(s.autoCloseExpiredOptions); }
              if (tp.tradingStrategies) { updates.push(`trading_strategies = $${paramCount++}`); values.push(tp.tradingStrategies); }
              if (tp.tradingStyles) { updates.push(`trading_styles = $${paramCount++}`); values.push(tp.tradingStyles); }
              if (tp.riskTolerance) { updates.push(`risk_tolerance = $${paramCount++}`); values.push(tp.riskTolerance); }
              if (tp.primaryMarkets) { updates.push(`primary_markets = $${paramCount++}`); values.push(tp.primaryMarkets); }
              if (tp.experienceLevel) { updates.push(`experience_level = $${paramCount++}`); values.push(tp.experienceLevel); }
              if (tp.averagePositionSize) { updates.push(`average_position_size = $${paramCount++}`); values.push(tp.averagePositionSize); }
              if (tp.tradingGoals) { updates.push(`trading_goals = $${paramCount++}`); values.push(tp.tradingGoals); }
              if (tp.preferredSectors) { updates.push(`preferred_sectors = $${paramCount++}`); values.push(tp.preferredSectors); }

              if (updates.length > 0) {
                values.push(userId);
                await client.query(
                  `UPDATE user_settings SET ${updates.join(', ')} WHERE user_id = $${paramCount}`,
                  values
                );
                console.log(`[IMPORT] Updated ${updates.length} user settings fields`);
              }
            }
          }
        }

        // Legacy backups can also carry the new preference using snake_case.
        if (!isV3 && importData.settings?.ai_analysis_instructions !== undefined) {
          await client.query('UPDATE user_settings SET ai_analysis_instructions = $1 WHERE user_id = $2',
            [normalizeAnalysisInstructions(importData.settings.ai_analysis_instructions), userId]);
        }

        // ============================================
        // 4. Import broker fee settings
        // ============================================
        if (importData.brokerFeeSettings && importData.brokerFeeSettings.length > 0) {
          console.log(`[IMPORT] Processing ${importData.brokerFeeSettings.length} broker fee settings...`);
          for (const setting of importData.brokerFeeSettings) {
            try {
              const broker = setting.broker ?? setting[toSnakeCase('broker')];
              const instrument = setting.instrument ?? setting[toSnakeCase('instrument')] ?? '';

              if (isV3) {
                // v3.0 dynamic insert with upsert
                const snakeRecord = keysToSnakeCase(setting);
                const tableColumns = await getTableColumns(client, 'broker_fee_settings');
                const columns = ['user_id'];
                const values = [userId];
                const placeholders = ['$1'];
                const updateClauses = [];
                let paramIndex = 2;

                for (const [col, value] of Object.entries(snakeRecord)) {
                  if (col === 'id' || col === 'original_id' || col === 'user_id') continue;
                  if (!tableColumns[col]) continue;
                  columns.push(col);
                  values.push(value);
                  placeholders.push(`$${paramIndex}`);
                  if (col !== 'broker' && col !== 'instrument' && col !== 'created_at') {
                    updateClauses.push(`${col} = EXCLUDED.${col}`);
                  }
                  paramIndex++;
                }

                const result = await client.query(
                  `INSERT INTO broker_fee_settings (${columns.join(', ')}) VALUES (${placeholders.join(', ')})
                   ON CONFLICT (user_id, broker, instrument) DO UPDATE SET ${updateClauses.join(', ')}
                   RETURNING (xmax = 0) as inserted`,
                  values
                );
                if (result.rows[0].inserted) { brokerFeesAdded++; } else { brokerFeesSkipped++; }
              } else {
                // Legacy hardcoded insert
                const result = await client.query(
                  `INSERT INTO broker_fee_settings (
                    user_id, broker, instrument,
                    commission_per_contract, commission_per_side,
                    exchange_fee_per_contract, nfa_fee_per_contract,
                    clearing_fee_per_contract, platform_fee_per_contract,
                    notes, created_at, updated_at
                  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                  ON CONFLICT (user_id, broker, instrument) DO UPDATE SET
                    commission_per_contract = EXCLUDED.commission_per_contract,
                    commission_per_side = EXCLUDED.commission_per_side,
                    exchange_fee_per_contract = EXCLUDED.exchange_fee_per_contract,
                    nfa_fee_per_contract = EXCLUDED.nfa_fee_per_contract,
                    clearing_fee_per_contract = EXCLUDED.clearing_fee_per_contract,
                    platform_fee_per_contract = EXCLUDED.platform_fee_per_contract,
                    notes = EXCLUDED.notes,
                    updated_at = EXCLUDED.updated_at
                  RETURNING (xmax = 0) as inserted`,
                  [
                    userId, broker, instrument,
                    setting.commissionPerContract || 0, setting.commissionPerSide || 0,
                    setting.exchangeFeePerContract || 0, setting.nfaFeePerContract || 0,
                    setting.clearingFeePerContract || 0, setting.platformFeePerContract || 0,
                    setting.notes || '',
                    setting.createdAt || new Date(), setting.updatedAt || new Date()
                  ]
                );
                if (result.rows[0].inserted) { brokerFeesAdded++; } else { brokerFeesSkipped++; }
              }
            } catch (feeError) {
              console.error('[IMPORT] Error processing broker fee:', feeError.message);
            }
          }
          console.log(`[IMPORT] Broker fees: ${brokerFeesAdded} added, ${brokerFeesSkipped} updated`);
        }

        // ============================================
        // 5. Import named fee profiles and portable account assignments
        // ============================================
        if (Array.isArray(importData.feeProfiles) && importData.feeProfiles.length > 0) {
          console.log(`[IMPORT] Processing ${importData.feeProfiles.length} fee profiles...`);
          for (const profile of importData.feeProfiles) {
            await client.query('SAVEPOINT restore_fee_profile');
            try {
              const normalized = FeeProfileService.normalizeProfilePayload({
                name: profile.name,
                notes: profile.notes,
                is_zero_fee: profile.is_zero_fee ?? profile.isZeroFee,
                rates: profile.rates || []
              });
              const profileResult = await client.query(
                `INSERT INTO fee_profiles (user_id, name, notes, is_zero_fee)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (user_id, name) DO UPDATE SET
                   notes = EXCLUDED.notes,
                   is_zero_fee = EXCLUDED.is_zero_fee,
                   updated_at = CURRENT_TIMESTAMP
                 RETURNING id`,
                [userId, normalized.name, normalized.notes, normalized.is_zero_fee]
              );
              const profileId = profileResult.rows[0].id;

              await client.query('DELETE FROM fee_profile_rates WHERE fee_profile_id = $1', [profileId]);
              for (const rate of normalized.rates) {
                await client.query(
                  `INSERT INTO fee_profile_rates (
                    fee_profile_id, broker, instrument,
                    commission_per_contract, commission_per_side,
                    exchange_fee_per_contract, nfa_fee_per_contract,
                    clearing_fee_per_contract, platform_fee_per_contract, notes
                  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                  [
                    profileId, rate.broker, rate.instrument,
                    rate.commission_per_contract, rate.commission_per_side,
                    rate.exchange_fee_per_contract, rate.nfa_fee_per_contract,
                    rate.clearing_fee_per_contract, rate.platform_fee_per_contract,
                    rate.notes
                  ]
                );
              }

              await restoreAccountAssignments(client, userId, profileId,
                profile.account_identifiers ?? profile.accountIdentifiers ?? []);
              await client.query('RELEASE SAVEPOINT restore_fee_profile');
              feeProfilesAdded++;
            } catch (profileError) {
              await client.query('ROLLBACK TO SAVEPOINT restore_fee_profile');
              await client.query('RELEASE SAVEPOINT restore_fee_profile');
              feeProfilesSkipped++;
              console.error('[IMPORT] Error processing fee profile:', profileError.message);
            }
          }
          console.log(`[IMPORT] Fee profiles: ${feeProfilesAdded} imported, ${feeProfilesSkipped} skipped`);
        }

        // ============================================
        // 6. Import diary templates
        // ============================================
        if (importData.diaryTemplates && importData.diaryTemplates.length > 0) {
          console.log(`[IMPORT] Processing ${importData.diaryTemplates.length} diary templates...`);
          for (const template of importData.diaryTemplates) {
            try {
              const templateName = template.name ?? template[toSnakeCase('name')];
              const existingTemplate = await client.query(
                `SELECT id FROM diary_templates WHERE user_id = $1 AND name = $2`,
                [userId, templateName]
              );

              if (existingTemplate.rows.length === 0) {
                if (isV3) {
                  await dynamicInsert(client, 'diary_templates', template, { user_id: userId });
                } else {
                  await client.query(
                    `INSERT INTO diary_templates (
                      user_id, name, description, entry_type, title, content,
                      market_bias, key_levels, watchlist, tags,
                      is_default, use_count, created_at, updated_at
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                    [
                      userId, template.name, template.description, template.entryType || 'diary',
                      template.title, template.content,
                      template.marketBias, template.keyLevels, template.watchlist || [], template.tags || [],
                      template.isDefault || false, template.useCount || 0,
                      template.createdAt || new Date(), template.updatedAt || new Date()
                    ]
                  );
                }
                templatesAdded++;
              } else {
                templatesSkipped++;
              }
            } catch (templateError) {
              console.error('[IMPORT] Error processing diary template:', templateError.message);
            }
          }
          console.log(`[IMPORT] Templates: ${templatesAdded} added, ${templatesSkipped} skipped`);
        }

        // ============================================
        // 6. Import equity history
        // ============================================
        if (importData.equityHistory && importData.equityHistory.length > 0) {
          console.log(`[IMPORT] Processing ${importData.equityHistory.length} equity records...`);
          for (const equity of importData.equityHistory) {
            try {
              await client.query(
                `INSERT INTO equity_history (user_id, date, equity, pnl)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (user_id, date) DO NOTHING`,
                [userId, equity.date, equity.equity, equity.pnl || 0.00]
              );
              equityAdded++;
            } catch (error) {
              try {
                await client.query(
                  `INSERT INTO equity_snapshots (user_id, snapshot_date, equity_amount)
                   VALUES ($1, $2, $3)
                   ON CONFLICT (user_id, snapshot_date) DO NOTHING`,
                  [userId, equity.date, equity.equity]
                );
                equityAdded++;
              } catch (snapshotError) {
                console.warn('[IMPORT] No equity tracking tables found');
              }
            }
          }
          console.log(`[IMPORT] Equity records: ${equityAdded} added`);
        }

        // ============================================
        // 7. Import diary entries with trade ID remapping
        // ============================================
        if (importData.diaryEntries && importData.diaryEntries.length > 0) {
          console.log(`[IMPORT] Processing ${importData.diaryEntries.length} diary entries...`);
          for (const entry of importData.diaryEntries) {
            try {
              const entryDate = entry.entryDate ?? entry.entry_date;
              const createdAt = entry.createdAt ?? entry.created_at;
              const existingEntry = await client.query(
                `SELECT id FROM diary_entries
                 WHERE user_id = $1
                 AND entry_date = $2
                 AND created_at = $3`,
                [userId, entryDate, createdAt]
              );

              if (existingEntry.rows.length === 0) {
                // Remap linked trade IDs
                const linkedTrades = entry.linkedTrades ?? entry.linked_trades ?? [];
                let remappedLinkedTrades = [];
                if (linkedTrades.length > 0) {
                  for (const oldTradeId of linkedTrades) {
                    const newTradeId = tradeIdMap.get(oldTradeId);
                    if (newTradeId) remappedLinkedTrades.push(newTradeId);
                  }
                }

                if (isV3) {
                  await dynamicInsert(client, 'diary_entries', {
                    ...entry,
                    linkedTrades: remappedLinkedTrades
                  }, { user_id: userId });
                } else {
                  await client.query(
                    `INSERT INTO diary_entries (
                      user_id, entry_date, title, content, entry_type,
                      market_bias, key_levels, watchlist, followed_plan,
                      lessons_learned, linked_trades, tags, created_at, updated_at
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                    [
                      userId, entry.entryDate, entry.title, entry.content,
                      entry.entryType || 'diary', entry.marketBias, entry.keyLevels,
                      entry.watchlist || [], entry.followedPlan, entry.lessonsLearned,
                      remappedLinkedTrades, entry.tags || [],
                      entry.createdAt || new Date(), entry.updatedAt || new Date()
                    ]
                  );
                }
                diaryAdded++;
              } else {
                diarySkipped++;
              }
            } catch (diaryError) {
              console.error('[IMPORT] Error processing diary entry:', diaryError.message);
            }
          }
          console.log(`[IMPORT] Diary entries: ${diaryAdded} added, ${diarySkipped} skipped`);
        }

        // Import trade charts (TradingView links)
        let chartsAdded = 0;
        let chartsSkipped = 0;
        if (importData.tradeCharts && importData.tradeCharts.length > 0) {
          console.log(`[IMPORT] Processing ${importData.tradeCharts.length} trade charts`);
          for (const chart of importData.tradeCharts) {
            try {
              const originalTradeId = chart.originalTradeId ?? chart.original_trade_id;
              const chartUrl = chart.chartUrl ?? chart.chart_url;
              const newTradeId = tradeIdMap.get(originalTradeId);
              if (!newTradeId) { chartsSkipped++; continue; }

              const existingChart = await client.query(
                `SELECT id FROM trade_charts WHERE trade_id = $1 AND chart_url = $2`,
                [newTradeId, chartUrl]
              );

              if (existingChart.rows.length === 0) {
                if (isV3) {
                  await dynamicInsert(client, 'trade_charts', chart, { trade_id: newTradeId });
                } else {
                  await client.query(
                    `INSERT INTO trade_charts (trade_id, chart_url, chart_title, uploaded_at)
                     VALUES ($1, $2, $3, $4)`,
                    [newTradeId, chartUrl, chart.chartTitle, chart.uploadedAt || new Date()]
                  );
                }
                chartsAdded++;
              } else {
                chartsSkipped++;
              }
            } catch (chartError) {
              console.error('[IMPORT] Error processing trade chart:', chartError.message);
              chartsSkipped++;
            }
          }
          console.log(`[IMPORT] Trade charts: ${chartsAdded} added, ${chartsSkipped} skipped`);
        }

        // Import admin settings (only for admin users)
        let adminSettingsUpdated = 0;
        if (importData.adminSettings && req.user.role === 'admin') {
          console.log('[IMPORT] Processing admin settings');
          for (const [key, value] of Object.entries(importData.adminSettings)) {
            try {
              await client.query(
                `INSERT INTO admin_settings (setting_key, setting_value)
                 VALUES ($1, $2)
                 ON CONFLICT (setting_key) DO UPDATE SET
                 setting_value = EXCLUDED.setting_value,
                 updated_at = CURRENT_TIMESTAMP`,
                [key, value]
              );
              adminSettingsUpdated++;
            } catch (adminError) {
              console.error('[IMPORT] Error processing admin setting:', key, adminError.message);
            }
          }
          console.log(`[IMPORT] Admin settings: ${adminSettingsUpdated} updated`);
        }

        // ============================================
        // v3.0: Import additional user-owned tables
        // ============================================
        if (isV3) {
          // Watchlists (need ID remapping for watchlist_items)
          if (importData.watchlists && importData.watchlists.length > 0) {
            let added = 0;
            console.log(`[IMPORT] Processing ${importData.watchlists.length} watchlists...`);
            for (const watchlist of importData.watchlists) {
              try {
                const name = watchlist.name ?? watchlist[toSnakeCase('name')];
                const existing = await client.query(
                  `SELECT id FROM watchlists WHERE user_id = $1 AND name = $2`,
                  [userId, name]
                );
                if (existing.rows.length === 0) {
                  const result = await dynamicInsert(client, 'watchlists', watchlist, { user_id: userId });
                  if (result && watchlist.originalId) {
                    watchlistIdMap.set(watchlist.originalId, result.id);
                  }
                  added++;
                } else if (watchlist.originalId) {
                  watchlistIdMap.set(watchlist.originalId, existing.rows[0].id);
                }
              } catch (error) {
                console.error('[IMPORT] Error processing watchlist:', error.message);
              }
            }
            additionalTablesImported.watchlists = added;
            console.log(`[IMPORT] Watchlists: ${added} added`);
          }

          // Watchlist items (need watchlist_id remapping)
          if (importData.watchlistItems && importData.watchlistItems.length > 0) {
            let added = 0;
            console.log(`[IMPORT] Processing ${importData.watchlistItems.length} watchlist items...`);
            for (const item of importData.watchlistItems) {
              try {
                const oldWatchlistId = item.watchlistId ?? item.watchlist_id;
                const newWatchlistId = watchlistIdMap.get(oldWatchlistId);
                if (!newWatchlistId) continue;
                if (await dynamicInsert(client, 'watchlist_items', item, { watchlist_id: newWatchlistId })) added++;
              } catch (error) {
                console.error('[IMPORT] Error processing watchlist item:', error.message);
              }
            }
            additionalTablesImported.watchlistItems = added;
            console.log(`[IMPORT] Watchlist items: ${added} added`);
          }

          // Simple user-owned tables (no FK remapping needed beyond user_id)
          const simpleTables = [
            { key: 'priceAlerts', table: 'price_alerts' },
            { key: 'instrumentTemplates', table: 'instrument_templates' },
            { key: 'generalNotes', table: 'general_notes' },
            { key: 'customCsvMappings', table: 'custom_csv_mappings' },
            { key: 'behavioralSettings', table: 'behavioral_settings' },
            { key: 'healthData', table: 'health_data' }
          ];

          for (const { key, table } of simpleTables) {
            if (importData[key] && importData[key].length > 0) {
              let added = 0;
              console.log(`[IMPORT] Processing ${importData[key].length} ${table} records...`);
              for (const record of importData[key]) {
                try {
                  if (await dynamicInsert(client, table, record, { user_id: userId })) added++;
                } catch (error) {
                  console.error(`[IMPORT] Error processing ${table}:`, error.message);
                }
              }
              additionalTablesImported[key] = added;
              console.log(`[IMPORT] ${table}: ${added} added`);
            }
          }
        }

        // After a failed statement, PostgreSQL answers COMMIT with a rollback.
        const commit = await client.query('COMMIT');
        if (commit.command === 'ROLLBACK') {
          throw Object.assign(new Error('Nothing was imported because part of the file could not be saved.'), { expose: true });
        }
        console.log('[IMPORT] Transaction committed successfully');
        settingsCache.invalidate(userId);

        if (tradesAdded > 0) {
          try {
            await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, 'TradeTally backup import');
            await AnalyticsCache.invalidate(userId);
          } catch (cacheErr) {
            console.warn(`[IMPORT] AnalyticsCache invalidation failed: ${cacheErr.message}`);
          }
        }

        const additionalMsg = Object.entries(additionalTablesImported)
          .filter(([, count]) => count > 0)
          .map(([table, count]) => `${count} ${table}`)
          .join(', ');

        res.json({
          success: true,
          tradesAdded,
          tradesSkipped,
          tagsAdded,
          equityAdded,
          diaryAdded,
          diarySkipped,
          templatesAdded,
          templatesSkipped,
          brokerFeesAdded,
          brokerFeesSkipped,
          feeProfilesAdded,
          feeProfilesSkipped,
          chartsAdded,
          chartsSkipped,
          adminSettingsUpdated,
          additionalTablesImported,
          message: `Successfully imported: ${tradesAdded} trades, ${tagsAdded} tags, ${equityAdded} equity records, ${diaryAdded} diary entries, ${templatesAdded} templates, ${brokerFeesAdded} broker fee settings, ${feeProfilesAdded} fee profiles, ${chartsAdded} trade charts, ${adminSettingsUpdated} admin settings${additionalMsg ? ', ' + additionalMsg : ''}. Skipped: ${tradesSkipped} trades, ${diarySkipped} diary entries, ${templatesSkipped} templates, ${brokerFeesSkipped} broker fees, ${feeProfilesSkipped} fee profiles, ${chartsSkipped} charts.`
        });
      } catch (error) {
        await client.query('ROLLBACK');
        console.error('[IMPORT] Transaction rolled back due to error');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[IMPORT] Import error:', error);
      console.error('[IMPORT] Stack trace:', error.stack);
      res.status(error.status || 500).json({ error: error.expose ? error.message : 'Import failed', message: error.message });
    }
  },

  // Admin Settings Endpoints
  async getAdminAISettings(req, res, next) {
    try {
      // Check if user is admin
      if (!['admin', 'owner'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const settings = await adminSettingsService.getDefaultAISettings();
      
      res.json({
        aiProvider: settings.provider,
        aiApiKey: settings.apiKey ? '***' : '', // Mask the API key in response
        aiApiUrl: settings.apiUrl,
        aiModel: settings.model,
        aiClassifierEnabled: settings.classifier?.enabled || false,
        aiClassifierProvider: settings.classifier?.provider || '',
        aiClassifierApiKey: settings.classifier?.apiKey ? '***' : '',
        aiClassifierApiUrl: settings.classifier?.apiUrl || '',
        aiClassifierModel: settings.classifier?.model || ''
      });
    } catch (error) {
      next(error);
    }
  },

  async updateAdminAISettings(req, res, next) {
    try {
      // Check if user is admin
      if (!['admin', 'owner'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const {
        aiProvider,
        aiApiKey,
        aiApiUrl,
        aiModel,
        aiClassifierEnabled,
        aiClassifierProvider,
        aiClassifierApiKey,
        aiClassifierApiUrl,
        aiClassifierModel
      } = req.body;
      const normalizedProvider = aiProvider ? String(aiProvider).trim() : '';
      const normalizedClassifierProvider = aiClassifierProvider ? String(aiClassifierProvider).trim() : '';
      const apiKeyUpdate = aiApiKey === '***' ? undefined : aiApiKey;
      const classifierApiKeyUpdate = aiClassifierApiKey === '***' ? undefined : aiClassifierApiKey;

      // Validate AI provider
      const validProviders = VALID_AI_PROVIDERS;
      if (normalizedProvider && !validProviders.includes(normalizedProvider)) {
        return res.status(400).json({ 
          error: 'Invalid AI provider. Must be one of: ' + validProviders.join(', ')
        });
      }

      if (normalizedClassifierProvider && !validProviders.includes(normalizedClassifierProvider)) {
        return res.status(400).json({
          error: 'Invalid AI checking provider. Must be one of: ' + validProviders.join(', ')
        });
      }

      if (!normalizedProvider) {
        const success = await adminSettingsService.updateDefaultAISettings({
          provider: null,
          apiKey: null,
          apiUrl: null,
          model: null,
          classifierEnabled: false,
          classifierProvider: null,
          classifierApiKey: null,
          classifierApiUrl: null,
          classifierModel: null
        });

        if (!success) {
          return res.status(500).json({ error: 'Failed to update admin AI settings' });
        }

        return res.json({
          message: 'Admin AI provider settings cleared successfully',
          aiProvider: '',
          aiApiKey: '',
          aiApiUrl: '',
          aiModel: '',
          aiClassifierEnabled: false,
          aiClassifierProvider: '',
          aiClassifierApiKey: '',
          aiClassifierApiUrl: '',
          aiClassifierModel: ''
        });
      }

      // Validate required fields
      if (providerRequiresApiKey(normalizedProvider) && !aiApiKey) {
        return res.status(400).json({ 
          error: 'API key is required for ' + normalizedProvider 
        });
      }

      if (URL_REQUIRED_AI_PROVIDERS.includes(normalizedProvider) && !aiApiUrl) {
        return res.status(400).json({ 
          error: 'API URL is required for ' + normalizedProvider 
        });
      }

      if (normalizedProvider === 'custom' && !String(aiModel || '').trim()) {
        return res.status(400).json({ error: 'Model is required for custom' });
      }

      if (aiApiUrl) {
        await validateAiProviderUrl(normalizedProvider, aiApiUrl);
      }

      if (aiClassifierEnabled) {
        const effectiveClassifierProvider = normalizedClassifierProvider || normalizedProvider;
        if (!effectiveClassifierProvider) {
          return res.status(400).json({
            error: 'AI checking model requires either a checking provider or a default AI provider'
          });
        }

        const classifierUsesMainProvider = effectiveClassifierProvider === normalizedProvider;
        if (
          !classifierUsesMainProvider &&
          providerRequiresApiKey(effectiveClassifierProvider) &&
          !aiClassifierApiKey
        ) {
          return res.status(400).json({
            error: 'API key is required for the AI checking provider'
          });
        }

        if (
          !classifierUsesMainProvider &&
          URL_REQUIRED_AI_PROVIDERS.includes(effectiveClassifierProvider) &&
          !aiClassifierApiUrl
        ) {
          return res.status(400).json({
            error: 'API URL is required for the AI checking provider'
          });
        }

        const effectiveClassifierModel = aiClassifierModel ||
          (classifierUsesMainProvider ? aiModel : '');
        if (effectiveClassifierProvider === 'custom' && !String(effectiveClassifierModel || '').trim()) {
          return res.status(400).json({
            error: 'Model is required for the custom AI checking provider'
          });
        }

        if (aiClassifierApiUrl) {
          await validateAiProviderUrl(effectiveClassifierProvider, aiClassifierApiUrl);
        }
      }

      const aiSettings = {
        provider: normalizedProvider,
        apiKey: apiKeyUpdate,
        apiUrl: aiApiUrl,
        model: aiModel,
        classifierEnabled: aiClassifierEnabled === true,
        classifierProvider: normalizedClassifierProvider,
        classifierApiKey: classifierApiKeyUpdate,
        classifierApiUrl: aiClassifierApiUrl,
        classifierModel: aiClassifierModel
      };

      const success = await adminSettingsService.updateDefaultAISettings(aiSettings);
      
      if (!success) {
        return res.status(500).json({ error: 'Failed to update admin AI settings' });
      }
      
      res.json({
        message: 'Admin AI provider settings updated successfully',
        aiProvider: normalizedProvider,
        aiApiKey: aiApiKey ? '***' : '', // Mask the API key in response
        aiApiUrl: aiApiUrl,
        aiModel: aiModel,
        aiClassifierEnabled: aiClassifierEnabled === true,
        aiClassifierProvider: normalizedClassifierProvider,
        aiClassifierApiKey: aiClassifierApiKey ? '***' : '',
        aiClassifierApiUrl: aiClassifierApiUrl,
        aiClassifierModel: aiClassifierModel
      });
    } catch (error) {
      if (error.code === 'INVALID_OUTBOUND_URL') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  },

  async getAdminCusipAISettings(req, res, next) {
    try {
      // Check if user is admin
      if (!['admin', 'owner'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const settings = await adminSettingsService.getDefaultCusipAISettings();

      res.json({
        cusipAiProvider: settings.provider || '',
        cusipAiApiKey: settings.apiKey ? '***' : '',
        cusipAiApiUrl: settings.apiUrl || '',
        cusipAiModel: settings.model || '',
        useMainProvider: !settings.provider
      });
    } catch (error) {
      next(error);
    }
  },

  async updateAdminCusipAISettings(req, res, next) {
    try {
      // Check if user is admin
      if (!['admin', 'owner'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const { cusipAiProvider, cusipAiApiKey, cusipAiApiUrl, cusipAiModel, useMainProvider } = req.body;
      const normalizedProvider = cusipAiProvider ? String(cusipAiProvider).trim() : '';
      const apiKeyUpdate = cusipAiApiKey === '***' ? undefined : cusipAiApiKey;

      // If useMainProvider is true, clear CUSIP-specific settings
      if (useMainProvider || !normalizedProvider) {
        const success = await adminSettingsService.updateDefaultCusipAISettings({
          provider: '',
          apiKey: '',
          apiUrl: '',
          model: ''
        });

        if (!success) {
          return res.status(500).json({ error: 'Failed to update admin CUSIP AI settings' });
        }

        return res.json({
          message: 'Admin CUSIP AI settings cleared - will use main AI provider',
          useMainProvider: true
        });
      }

      // Validate AI provider
      const validProviders = VALID_AI_PROVIDERS;
      if (normalizedProvider && !validProviders.includes(normalizedProvider)) {
        return res.status(400).json({
          error: 'Invalid AI provider. Must be one of: ' + validProviders.join(', ')
        });
      }

      // Validate required fields based on provider type
      if (providerRequiresApiKey(normalizedProvider) && !cusipAiApiKey) {
        return res.status(400).json({
          error: 'API key is required for ' + normalizedProvider
        });
      }

      if (URL_REQUIRED_AI_PROVIDERS.includes(normalizedProvider) && !cusipAiApiUrl) {
        return res.status(400).json({
          error: 'API URL is required for ' + normalizedProvider
        });
      }

      if (normalizedProvider === 'custom' && !String(cusipAiModel || '').trim()) {
        return res.status(400).json({ error: 'Model is required for custom' });
      }

      if (cusipAiApiUrl) {
        await validateAiProviderUrl(normalizedProvider, cusipAiApiUrl);
      }

      const success = await adminSettingsService.updateDefaultCusipAISettings({
        provider: normalizedProvider,
        apiKey: apiKeyUpdate,
        apiUrl: cusipAiApiUrl,
        model: cusipAiModel
      });

      if (!success) {
        return res.status(500).json({ error: 'Failed to update admin CUSIP AI settings' });
      }

      res.json({
        message: 'Admin CUSIP AI provider settings updated successfully',
        cusipAiProvider: normalizedProvider,
        cusipAiApiKey: cusipAiApiKey ? '***' : '',
        cusipAiApiUrl: cusipAiApiUrl,
        cusipAiModel: cusipAiModel,
        useMainProvider: false
      });
    } catch (error) {
      if (error.code === 'INVALID_OUTBOUND_URL') {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  },

  async getAllAdminSettings(req, res, next) {
    try {
      // Check if user is admin
      if (!['admin', 'owner'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const settings = await adminSettingsService.getAllSettings();

      // Mask sensitive settings
      const maskedSettings = { ...settings };
      if (maskedSettings.default_ai_api_key) {
        maskedSettings.default_ai_api_key = '***';
      }
      if (maskedSettings.default_ai_classifier_api_key) {
        maskedSettings.default_ai_classifier_api_key = '***';
      }

      res.json({ settings: maskedSettings });
    } catch (error) {
      next(error);
    }
  },

  // Named fee profiles
  async getFeeProfiles(req, res, next) {
    try {
      res.json({ success: true, data: await FeeProfileService.getProfiles(req.user.id) });
    } catch (error) {
      next(error);
    }
  },

  async createFeeProfile(req, res, next) {
    try {
      const profile = await FeeProfileService.createProfile(req.user.id, req.body || {});
      res.status(201).json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
  },

  async updateFeeProfile(req, res, next) {
    try {
      const profile = await FeeProfileService.updateProfile(req.user.id, req.params.id, req.body || {});
      res.json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
  },

  async deleteFeeProfile(req, res, next) {
    try {
      await FeeProfileService.deleteProfile(req.user.id, req.params.id);
      res.json({ success: true, message: 'Fee profile deleted' });
    } catch (error) {
      next(error);
    }
  },

  async setFeeProfileAccounts(req, res, next) {
    try {
      const accountIds = req.body?.account_ids ?? req.body?.accountIds;
      const result = await FeeProfileService.setProfileAccounts(req.user.id, req.params.id, accountIds);
      await AnalyticsCache.invalidate(req.user.id);
      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  },

  // Legacy Broker Fee Settings. Kept for existing API clients and import
  // fallback compatibility while named profiles become the preferred UI.
  async getBrokerFeeSettings(req, res, next) {
    try {
      const query = `
        SELECT
          id, broker, instrument,
          commission_per_contract,
          commission_per_side,
          exchange_fee_per_contract,
          nfa_fee_per_contract,
          clearing_fee_per_contract,
          platform_fee_per_contract,
          notes,
          created_at,
          updated_at
        FROM broker_fee_settings
        WHERE user_id = $1
        ORDER BY broker, instrument
      `;

      const result = await db.query(query, [req.user.id]);

      // Convert to camelCase
      const settings = result.rows.map(row => ({
        id: row.id,
        broker: row.broker,
        instrument: row.instrument || '',
        commissionPerContract: parseFloat(row.commission_per_contract) || 0,
        commissionPerSide: parseFloat(row.commission_per_side) || 0,
        exchangeFeePerContract: parseFloat(row.exchange_fee_per_contract) || 0,
        nfaFeePerContract: parseFloat(row.nfa_fee_per_contract) || 0,
        clearingFeePerContract: parseFloat(row.clearing_fee_per_contract) || 0,
        platformFeePerContract: parseFloat(row.platform_fee_per_contract) || 0,
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));

      res.json({ success: true, data: settings });
    } catch (error) {
      next(error);
    }
  },

  async getBrokerFeeSettingByBroker(req, res, next) {
    try {
      const { broker } = req.params;
      const { instrument } = req.query;

      // If instrument is provided, try to find instrument-specific setting first
      // Then fall back to broker-wide default (instrument = '')
      let query;
      let params;

      if (instrument) {
        query = `
          SELECT
            id, broker, instrument,
            commission_per_contract,
            commission_per_side,
            exchange_fee_per_contract,
            nfa_fee_per_contract,
            clearing_fee_per_contract,
            platform_fee_per_contract,
            notes
          FROM broker_fee_settings
          WHERE user_id = $1 AND broker = $2 AND instrument IN ($3, '')
          ORDER BY CASE WHEN instrument = $3 THEN 0 ELSE 1 END
          LIMIT 1
        `;
        params = [req.user.id, broker, instrument.toUpperCase()];
      } else {
        query = `
          SELECT
            id, broker, instrument,
            commission_per_contract,
            commission_per_side,
            exchange_fee_per_contract,
            nfa_fee_per_contract,
            clearing_fee_per_contract,
            platform_fee_per_contract,
            notes
          FROM broker_fee_settings
          WHERE user_id = $1 AND broker = $2 AND instrument = ''
        `;
        params = [req.user.id, broker];
      }

      const result = await db.query(query, params);

      if (result.rows.length === 0) {
        return res.json({ success: true, data: null });
      }

      const row = result.rows[0];
      const setting = {
        id: row.id,
        broker: row.broker,
        instrument: row.instrument || '',
        commissionPerContract: parseFloat(row.commission_per_contract) || 0,
        commissionPerSide: parseFloat(row.commission_per_side) || 0,
        exchangeFeePerContract: parseFloat(row.exchange_fee_per_contract) || 0,
        nfaFeePerContract: parseFloat(row.nfa_fee_per_contract) || 0,
        clearingFeePerContract: parseFloat(row.clearing_fee_per_contract) || 0,
        platformFeePerContract: parseFloat(row.platform_fee_per_contract) || 0,
        notes: row.notes
      };

      res.json({ success: true, data: setting });
    } catch (error) {
      next(error);
    }
  },

  async upsertBrokerFeeSetting(req, res, next) {
    try {
      const {
        broker,
        instrument = '',
        commissionPerContract = 0,
        commissionPerSide = 0,
        exchangeFeePerContract = 0,
        nfaFeePerContract = 0,
        clearingFeePerContract = 0,
        platformFeePerContract = 0,
        notes = ''
      } = req.body;

      if (!broker || typeof broker !== 'string') {
        return res.status(400).json({ error: 'Broker name is required' });
      }

      console.log('[BROKER FEES] Saving broker fee settings:', {
        broker,
        instrument,
        userId: req.user?.id
      });

      const query = `
        INSERT INTO broker_fee_settings (
          user_id, broker, instrument,
          commission_per_contract, commission_per_side,
          exchange_fee_per_contract, nfa_fee_per_contract,
          clearing_fee_per_contract, platform_fee_per_contract,
          notes, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
        ON CONFLICT (user_id, broker, instrument) DO UPDATE SET
          commission_per_contract = EXCLUDED.commission_per_contract,
          commission_per_side = EXCLUDED.commission_per_side,
          exchange_fee_per_contract = EXCLUDED.exchange_fee_per_contract,
          nfa_fee_per_contract = EXCLUDED.nfa_fee_per_contract,
          clearing_fee_per_contract = EXCLUDED.clearing_fee_per_contract,
          platform_fee_per_contract = EXCLUDED.platform_fee_per_contract,
          notes = EXCLUDED.notes,
          updated_at = CURRENT_TIMESTAMP
        RETURNING *
      `;

      const result = await db.query(query, [
        req.user.id,
        broker.toLowerCase(),
        (instrument || '').toUpperCase(),
        commissionPerContract,
        commissionPerSide,
        exchangeFeePerContract,
        nfaFeePerContract,
        clearingFeePerContract,
        platformFeePerContract,
        notes
      ]);

      const row = result.rows[0];
      const setting = {
        id: row.id,
        broker: row.broker,
        instrument: row.instrument || '',
        commissionPerContract: parseFloat(row.commission_per_contract) || 0,
        commissionPerSide: parseFloat(row.commission_per_side) || 0,
        exchangeFeePerContract: parseFloat(row.exchange_fee_per_contract) || 0,
        nfaFeePerContract: parseFloat(row.nfa_fee_per_contract) || 0,
        clearingFeePerContract: parseFloat(row.clearing_fee_per_contract) || 0,
        platformFeePerContract: parseFloat(row.platform_fee_per_contract) || 0,
        notes: row.notes
      };

      res.json({ success: true, data: setting });
    } catch (error) {
      console.error('[BROKER FEES] Error saving broker fee settings:', error.message);
      console.error('[BROKER FEES] Stack:', error.stack);
      next(error);
    }
  },

  async deleteBrokerFeeSetting(req, res, next) {
    try {
      const { id } = req.params;

      const query = `
        DELETE FROM broker_fee_settings
        WHERE id = $1 AND user_id = $2
        RETURNING id
      `;

      const result = await db.query(query, [id, req.user.id]);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Broker fee setting not found' });
      }

      res.json({ success: true, message: 'Broker fee setting deleted' });
    } catch (error) {
      next(error);
    }
  }
};

module.exports = settingsController;
