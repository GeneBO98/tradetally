const Joi = require('joi');
const { isV1Request, sendV1Error } = require('../utils/apiResponse');
const { ALL_SCOPES } = require('../utils/apiScopes');
const { sanitizeForLogging } = require('../utils/logSanitizer');
const { INVISIBLE_CHARS_REGEX } = require('../utils/normalizeEmail');

const WEBHOOK_EVENT_TYPES = Object.freeze([
  'trade.created',
  'trade.updated',
  'trade.deleted',
  'import.completed',
  'broker_sync.completed',
  'price_alert.triggered',
  'enrichment.completed'
]);
const WEBHOOK_PROVIDER_TYPES = Object.freeze(['custom', 'slack', 'discord']);

// Normalize snake_case fields to camelCase for API compatibility
const normalizeFieldNames = (body) => {
  if (!body || typeof body !== 'object') return body;
  const normalized = { ...body };
  
  // Map snake_case to camelCase (only if camelCase doesn't already exist)
  const fieldMappings = {
    instrument_type: 'instrumentType',
    underlying_symbol: 'underlyingSymbol',
    option_type: 'optionType',
    strike_price: 'strikePrice',
    expiration_date: 'expirationDate',
    contract_size: 'contractSize',
    underlying_asset: 'underlyingAsset',
    contract_month: 'contractMonth',
    contract_year: 'contractYear',
    tick_size: 'tickSize',
    point_value: 'pointValue',
    stop_loss: 'stopLoss',
    take_profit: 'takeProfit',
    original_currency: 'originalCurrency',
    exchange_rate: 'exchangeRate',
    original_entry_price_currency: 'originalEntryPriceCurrency',
    original_exit_price_currency: 'originalExitPriceCurrency',
    original_pnl_currency: 'originalPnlCurrency',
    original_commission_currency: 'originalCommissionCurrency',
    original_fees_currency: 'originalFeesCurrency'
  };
  
  Object.keys(fieldMappings).forEach(snakeCase => {
    const camelCase = fieldMappings[snakeCase];
    if (normalized[snakeCase] !== undefined && normalized[camelCase] === undefined) {
      normalized[camelCase] = normalized[snakeCase];
    }
  });
  
  return normalized;
};

/**
 * Validate one payload against a schema outside the middleware chain (used by
 * bulk endpoints, where each array item must pass the same schema as the
 * single-item route). Returns { value } or { fields } on failure.
 */
const validatePayload = (schema, body) => {
  const { error, value } = schema.validate(normalizeFieldNames(body));
  if (error) {
    return {
      fields: error.details.map(d => ({
        field: d.path.join('.'),
        message: d.message,
        type: d.type
      }))
    };
  }
  return { value };
};

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

// Older iOS builds generate a hidden username from the name fields. That value
// can contain spaces even though the registration form does not expose a
// username field. Treat an invalid generated username as absent so the
// controller uses its existing email-based unique username generator.
const normalizeMobileRegistration = (body, userAgent = '') => {
  if (!body || typeof body !== 'object' || !/^TradeTally-iOS\//i.test(userAgent)) {
    return body;
  }

  const normalized = { ...body };

  if (normalized.fullName === undefined) {
    const firstName = normalized.firstName ?? normalized.first_name;
    const lastName = normalized.lastName ?? normalized.last_name;
    const fullName = [firstName, lastName]
      .filter(value => typeof value === 'string' && value.trim())
      .map(value => value.trim())
      .join(' ');

    if (fullName) {
      normalized.fullName = fullName;
    }
  }

  delete normalized.firstName;
  delete normalized.lastName;
  delete normalized.first_name;
  delete normalized.last_name;

  if (normalized.username !== undefined) {
    const username = typeof normalized.username === 'string'
      ? normalized.username.trim()
      : '';
    const isValidUsername = username.length >= 3 &&
      username.length <= 30 &&
      USERNAME_PATTERN.test(username);

    if (isValidUsername) {
      normalized.username = username;
    } else {
      delete normalized.username;
      console.warn('[REGISTER] Ignoring invalid auto-generated username from TradeTally iOS client');
    }
  }

  return normalized;
};

const validate = (schema) => {
  return (req, res, next) => {
    // Normalize snake_case to camelCase before validation
    req.body = normalizeFieldNames(schema === schemas.register
      ? normalizeMobileRegistration(req.body, req.headers?.['user-agent'] || '')
      : req.body);
    
    const { error, value } = schema.validate(req.body);
    if (error) {
      const fields = error.details.map(d => ({
        field: d.path.join('.'),
        message: d.message,
        type: d.type
      }));
      const errorMessages = error.details.map(d => `${d.path.join('.')}: ${d.message}`);
      const registrationMessage = schema === schemas.register
        ? fields.map(field => field.message).join(' ')
        : null;

      if (process.env.NODE_ENV !== 'production') {
        console.log('[VALIDATION ERROR]', {
          fields,
          body: sanitizeForLogging(req.body)
        });
      }

      if (isV1Request(req)) {
        return sendV1Error(res, 400, 'VALIDATION_ERROR', registrationMessage || 'Request validation failed', fields);
      }

      return res.status(400).json({
        error: registrationMessage || 'Validation Error',
        details: errorMessages.join(', '),
        fields
      });
    }
    req.body = value;
    next();
  };
};

const nullableString = (max = 255) => Joi.string().max(max).allow('', null);
// Strip invisible characters mobile keyboards inject, trim, and lowercase
// before validating - see utils/normalizeEmail.js (issue #362).
const emailField = Joi.string()
  .replace(INVISIBLE_CHARS_REGEX, '')
  .trim()
  .lowercase()
  .email();
// Date-only fields (DATE columns) must stay strings through validation.
// Joi.date() converts to a UTC-midnight Date object, which pg serializes in
// the server's LOCAL timezone - on servers west of UTC the stored DATE lands
// one day early (issue #349). .raw() validates but returns the original value.
const isoDateOnly = Joi.date().iso().raw();
const nullableDate = Joi.alternatives().try(
  isoDateOnly,
  Joi.valid(null, '')
);
const nullableNumber = Joi.alternatives().try(Joi.number(), Joi.valid(null, ''));
const currencyCode = Joi.string().trim().uppercase().pattern(/^[A-Z]{3}$/).allow(null, '');
const aiProviderSchema = Joi.string().valid('gemini', 'claude', 'openai', 'deepseek', 'kimi', 'codex_cli', 'claude_cli', 'ollama', 'lmstudio', 'perplexity', 'local', 'custom');

const schemas = {
  register: Joi.object({
    email: emailField.required().messages({
      'any.required': 'Enter your email address.',
      'string.empty': 'Enter your email address.',
      'string.email': 'Enter a valid email address, such as name@example.com.',
      'string.base': 'Enter a valid email address, such as name@example.com.'
    }),
    username: Joi.string().pattern(/^[a-zA-Z0-9_-]+$/).min(3).max(30).optional().messages({
      'string.pattern.base': 'Your username can only contain letters, numbers, underscores, and hyphens.',
      'string.min': 'Your username must contain at least 3 characters.',
      'string.max': 'Your username must contain no more than 30 characters.'
    }),
    password: Joi.string().min(8).required().messages({
      'any.required': 'Enter a password with at least 8 characters.',
      'string.empty': 'Enter a password with at least 8 characters.',
      'string.min': 'Your password must contain at least 8 characters.'
    }),
    fullName: Joi.string().max(255).allow(''),
    marketing_consent: Joi.boolean().default(false),
    // Client IANA zone. Deliberately loose: User.create validates it and falls
    // back to UTC, so a bad zone never blocks a signup.
    timezone: Joi.any().optional(),
    utm_source: Joi.string().max(255).allow('', null),
    utm_medium: Joi.string().max(255).allow('', null),
    utm_campaign: Joi.string().max(255).allow('', null),
    utm_term: Joi.string().max(255).allow('', null),
    utm_content: Joi.string().max(255).allow('', null),
    referral_source: Joi.string().max(2048).allow('', null),
    landing_page: Joi.string().max(2048).allow('', null),
    deviceInfo: Joi.object({
      name: Joi.string().max(255).required(),
      type: Joi.string().valid('ios', 'android', 'web', 'desktop').required(),
      model: Joi.string().max(255).allow(''),
      fingerprint: Joi.string().max(255).allow(''),
      platformVersion: Joi.string().max(50).allow(''),
      appVersion: Joi.string().max(50).allow('')
    }).optional()
  }),

  login: Joi.object({
    email: emailField.required(),
    password: Joi.string().required(),
    biometric_enrollment: Joi.boolean().optional()
  }),

  biometricLogin: Joi.object({
    biometric_token: Joi.string().required()
  }),

  newsBackfill: Joi.object({
    user_id: Joi.string().guid({ version: ['uuidv4'] }).optional(),
    userId: Joi.string().guid({ version: ['uuidv4'] }).optional(),
    batch_size: Joi.number().integer().min(1).max(100).optional(),
    batchSize: Joi.number().integer().min(1).max(100).optional(),
    max_trades: Joi.number().integer().min(1).max(10000).allow(null).optional(),
    maxTrades: Joi.number().integer().min(1).max(10000).allow(null).optional()
  }).oxor('user_id', 'userId').oxor('batch_size', 'batchSize').oxor('max_trades', 'maxTrades'),

  forgotPassword: Joi.object({
    email: emailField.required()
  }),

  resetPassword: Joi.object({
    token: Joi.string().required(),
    password: Joi.string().min(8).required()
  }),

  verify2FA: Joi.object({
    tempToken: Joi.string().allow('', null),
    temp_token: Joi.string().allow('', null),
    token: Joi.string().allow('', null),
    twoFactorCode: Joi.string().allow('', null),
    two_factor_code: Joi.string().allow('', null),
    code: Joi.string().allow('', null),
    biometric_enrollment: Joi.boolean().optional()
  }).or('tempToken', 'temp_token', 'token')
    .or('twoFactorCode', 'two_factor_code', 'code'),


  createTrade: Joi.object({
    symbol: Joi.string().max(20).required(),
    entryTime: Joi.date().iso().required(),
    exitTime: Joi.date().iso().allow(null, ''),
    entryPrice: Joi.number().positive().required(),
    exitPrice: Joi.number().min(0).allow(null, ''),
    quantity: Joi.number().positive().required(),
    side: Joi.string().valid('long', 'short').required(),
    instrumentType: Joi.string().valid('stock', 'option', 'future', 'crypto', 'forex', 'cfd').default('stock'),
    instrument_type: Joi.string().valid('stock', 'option', 'future', 'crypto', 'forex', 'cfd').optional(), // Accept snake_case for API compatibility
    commission: Joi.number().default(0),  // Can be negative for rebates
    entryCommission: Joi.number().default(0),  // Can be negative for rebates
    exitCommission: Joi.number().default(0),  // Can be negative for rebates
    fees: Joi.number().default(0),  // Can be negative for rebates
    originalCurrency: currencyCode.default('USD'),
    exchangeRate: Joi.number().positive().allow(null, ''),
    originalEntryPriceCurrency: Joi.number().allow(null, ''),
    originalExitPriceCurrency: Joi.number().allow(null, ''),
    originalPnlCurrency: Joi.number().allow(null, ''),
    originalCommissionCurrency: Joi.number().allow(null, ''),
    originalFeesCurrency: Joi.number().allow(null, ''),
    excursion_unit: Joi.string().valid('dollars', 'points', 'r'),
    mae: Joi.number().allow(null, ''),
    mfe: Joi.number().allow(null, ''),
    postExitMae: Joi.number().allow(null, ''),
    postExitMfe: Joi.number().allow(null, ''),
    post_exit_mae: Joi.number().allow(null, ''),
    post_exit_mfe: Joi.number().allow(null, ''),
    postExitWindowOverrideMinutes: Joi.number().integer().positive().allow(null, ''),
    post_exit_window_override_minutes: Joi.number().integer().positive().allow(null, ''),
    notes: Joi.string().allow(''),
    isPublic: Joi.boolean().default(false),
    broker: Joi.string().max(50).allow(''),
    account_identifier: Joi.string().max(50).allow(''),
    strategy: Joi.string().max(100).allow(''),
    setup: Joi.string().max(100).allow(''),
    tags: Joi.array().items(Joi.string().max(50)),
    confidence: Joi.number().integer().min(1).max(10).allow(null, ''),
    // Risk management fields
    stopLoss: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    takeProfit: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    // Additional take profit targets (TP2, TP3, etc.)
    takeProfitTargets: Joi.array().items(Joi.object({
      price: Joi.number().positive().required(),
      shares: Joi.number().integer().positive().allow(null).optional(),
      percentage: Joi.number().min(1).max(100).allow(null).optional()
    })).default([]),
    // Chart URL for TradingView links
    chartUrl: Joi.string().uri().max(1000).allow(null, ''),
    // Manual target hit override (SL/TP hit first)
    manualTargetHitFirst: Joi.string().valid('take_profit', 'stop_loss').allow(null, ''),
    // Options-specific fields
    underlyingSymbol: Joi.string().max(10).allow(null, ''),
    optionType: Joi.string().valid('call', 'put').allow(null, ''),
    strikePrice: Joi.number().positive().allow(null, ''),
    expirationDate: isoDateOnly.allow(null, ''),
    contractSize: Joi.number().integer().positive().allow(null, ''),
    // Futures-specific fields
    underlyingAsset: Joi.string().max(50).allow(null, ''),
    contractMonth: Joi.string().valid('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC').allow(null, ''),
    contractYear: Joi.number().integer().min(2020).max(2100).allow(null, ''),
    tickSize: Joi.number().positive().allow(null, ''),
    pointValue: Joi.number().positive().allow(null, ''),
    // Executions array - supports both individual fills and grouped round-trip executions
    executions: Joi.array().items(
      Joi.alternatives().try(
        // Individual fill format
        Joi.object({
          action: Joi.string().valid('buy', 'sell').required(),
          quantity: Joi.number().positive().required(),
          price: Joi.number().min(0).required(),
          datetime: Joi.date().iso().required(),
          commission: Joi.number().default(0),  // Can be negative for rebates
          fees: Joi.number().default(0),  // Can be negative for rebates
          stopLoss: Joi.number().positive().allow(null, '').optional(),
          takeProfit: Joi.number().positive().allow(null, '').optional(),
          takeProfitTargets: Joi.array().items(Joi.object({
            price: Joi.number().positive().required(),
            shares: Joi.number().integer().positive().allow(null).optional(),
            percentage: Joi.number().min(1).max(100).allow(null).optional()
          })).default([]).optional()
        }).unknown(true),
        // Grouped round-trip format
        Joi.object({
          side: Joi.string().valid('long', 'short').required(),
          quantity: Joi.number().positive().required(),
          entryPrice: Joi.number().positive().required(),
          exitPrice: Joi.number().min(0).allow(null).optional(),
          entryTime: Joi.date().iso().required(),
          exitTime: Joi.date().iso().allow(null).optional(),
          commission: Joi.number().default(0),  // Can be negative for rebates
          fees: Joi.number().default(0),  // Can be negative for rebates
          pnl: Joi.number().allow(null).optional(),
          stopLoss: Joi.number().positive().allow(null, '').optional(),
          takeProfit: Joi.number().positive().allow(null, '').optional(),
          takeProfitTargets: Joi.array().items(Joi.object({
            price: Joi.number().positive().required(),
            shares: Joi.number().integer().positive().allow(null).optional(),
            percentage: Joi.number().min(1).max(100).allow(null).optional()
          })).default([]).optional()
        }).unknown(true)
      )
    ).optional()
  }),

  createShellTrade: Joi.object({
    symbol: Joi.string().max(20).required(),
    side: Joi.string().valid('long', 'short').required(),
    instrumentType: Joi.string().valid('stock', 'option', 'future', 'crypto', 'forex', 'cfd').default('stock'),
    instrument_type: Joi.string().valid('stock', 'option', 'future', 'crypto', 'forex', 'cfd').optional(),
    broker: Joi.string().max(50).allow(''),
    account_identifier: Joi.string().max(50).allow(''),
    strategy: Joi.string().max(100).allow(''),
    setup: Joi.string().max(100).allow(''),
    tags: Joi.array().items(Joi.string().max(50)),
    notes: Joi.string().allow(''),
    confidence: Joi.number().integer().min(1).max(10).allow(null, ''),
    stopLoss: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    takeProfit: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    takeProfitTargets: Joi.array().items(Joi.object({
      price: Joi.number().positive().required(),
      shares: Joi.number().integer().positive().allow(null).optional(),
      percentage: Joi.number().min(1).max(100).allow(null).optional()
    })).default([]),
    chartUrl: Joi.string().uri().max(1000).allow(null, ''),
    // Options-specific fields
    underlyingSymbol: Joi.string().max(10).allow(null, ''),
    optionType: Joi.string().valid('call', 'put').allow(null, ''),
    strikePrice: Joi.number().positive().allow(null, ''),
    expirationDate: isoDateOnly.allow(null, ''),
    contractSize: Joi.number().integer().positive().allow(null, ''),
    // Futures-specific fields
    underlyingAsset: Joi.string().max(50).allow(null, ''),
    contractMonth: Joi.string().valid('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC').allow(null, ''),
    contractYear: Joi.number().integer().min(2020).max(2100).allow(null, ''),
    tickSize: Joi.number().positive().allow(null, ''),
    pointValue: Joi.number().positive().allow(null, '')
  }),

  addFill: Joi.object({
    action: Joi.string().valid('buy', 'sell').required(),
    quantity: Joi.number().positive().required(),
    price: Joi.number().min(0).required(),
    datetime: Joi.date().iso().required(),
    commission: Joi.number().default(0),
    fees: Joi.number().default(0)
  }),

  updateTrade: Joi.object({
    symbol: Joi.string().max(20),
    entryTime: Joi.date().iso(),
    exitTime: Joi.date().iso().allow(null, ''),
    // null: a close-only broker trade has no known entry; editing its other
    // fields must not require inventing one.
    entryPrice: Joi.number().positive().allow(null),
    exitPrice: Joi.number().min(0).allow(null, ''),
    quantity: Joi.number().positive(),
    side: Joi.string().valid('long', 'short'),
    instrumentType: Joi.string().valid('stock', 'option', 'future', 'crypto', 'forex', 'cfd'),
    commission: Joi.number(),  // Can be negative for rebates
    entryCommission: Joi.number(),  // Can be negative for rebates
    exitCommission: Joi.number(),  // Can be negative for rebates
    fees: Joi.number(),  // Can be negative for rebates
    originalCurrency: currencyCode,
    exchangeRate: Joi.number().positive().allow(null, ''),
    originalEntryPriceCurrency: Joi.number().allow(null, ''),
    originalExitPriceCurrency: Joi.number().allow(null, ''),
    originalPnlCurrency: Joi.number().allow(null, ''),
    originalCommissionCurrency: Joi.number().allow(null, ''),
    originalFeesCurrency: Joi.number().allow(null, ''),
    excursion_unit: Joi.string().valid('dollars', 'points', 'r'),
    mae: Joi.number().allow(null, ''),
    mfe: Joi.number().allow(null, ''),
    postExitMae: Joi.number().allow(null, ''),
    postExitMfe: Joi.number().allow(null, ''),
    post_exit_mae: Joi.number().allow(null, ''),
    post_exit_mfe: Joi.number().allow(null, ''),
    postExitWindowOverrideMinutes: Joi.number().integer().positive().allow(null, ''),
    postExitWindowMinutes: Joi.number().integer().positive().allow(null, ''),
    postExitWindowSource: Joi.string().max(30).allow(null, ''),
    postExitWindowEnd: Joi.date().iso().allow(null, ''),
    postExitCalculatedAt: Joi.date().iso().allow(null, ''),
    post_exit_window_override_minutes: Joi.number().integer().positive().allow(null, ''),
    notes: Joi.string().allow(''),
    isPublic: Joi.boolean(),
    broker: Joi.string().max(50).allow(''),
    account_identifier: Joi.string().max(50).allow(''),
    strategy: Joi.string().max(100).allow(''),
    setup: Joi.string().max(100).allow(''),
    tags: Joi.array().items(Joi.string().max(50)),
    confidence: Joi.number().integer().min(1).max(10).allow(null, ''),
    // Risk management fields
    stopLoss: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    takeProfit: Joi.alternatives().try(
      Joi.number().positive(),
      Joi.valid(null, '')
    ),
    // Additional take profit targets (TP2, TP3, etc.). No .default([])
    // here: updateTrade handles partial payloads, and an injected empty
    // array would silently wipe saved targets on any update that omits
    // the field (same bug class as issue #345).
    takeProfitTargets: Joi.array().items(Joi.object({
      price: Joi.number().positive().required(),
      shares: Joi.number().integer().positive().allow(null).optional(),
      percentage: Joi.number().min(1).max(100).allow(null).optional()
    })),
    // Chart URL for TradingView links
    chartUrl: Joi.string().uri().max(1000).allow(null, ''),
    // Manual target hit override (SL/TP hit first)
    manualTargetHitFirst: Joi.string().valid('take_profit', 'stop_loss').allow(null, ''),
    // Options-specific fields
    underlyingSymbol: Joi.string().max(10).allow(null, ''),
    optionType: Joi.string().valid('call', 'put').allow(null, ''),
    strikePrice: Joi.number().positive().allow(null, ''),
    expirationDate: isoDateOnly.allow(null, ''),
    contractSize: Joi.number().integer().positive().allow(null, ''),
    // Futures-specific fields
    underlyingAsset: Joi.string().max(50).allow(null, ''),
    contractMonth: Joi.string().valid('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC').allow(null, ''),
    contractYear: Joi.number().integer().min(2020).max(2100).allow(null, ''),
    tickSize: Joi.number().positive().allow(null, ''),
    pointValue: Joi.number().positive().allow(null, ''),
    // Executions array - supports both individual fills and grouped round-trip executions
    executions: Joi.array().items(
      Joi.alternatives().try(
        // Individual fill format
        Joi.object({
          action: Joi.string().valid('buy', 'sell').required(),
          quantity: Joi.number().positive().required(),
          price: Joi.number().min(0).required(),
          datetime: Joi.date().iso().required(),
          commission: Joi.number().default(0),  // Can be negative for rebates
          fees: Joi.number().default(0),  // Can be negative for rebates
          stopLoss: Joi.number().positive().allow(null, '').optional(),
          takeProfit: Joi.number().positive().allow(null, '').optional(),
          takeProfitTargets: Joi.array().items(Joi.object({
            price: Joi.number().positive().required(),
            shares: Joi.number().integer().positive().allow(null).optional(),
            percentage: Joi.number().min(1).max(100).allow(null).optional()
          })).default([]).optional()
        }).unknown(true),
        // Grouped round-trip format
        Joi.object({
          side: Joi.string().valid('long', 'short').required(),
          quantity: Joi.number().positive().required(),
          entryPrice: Joi.number().positive().required(),
          exitPrice: Joi.number().min(0).allow(null).optional(),
          entryTime: Joi.date().iso().required(),
          exitTime: Joi.date().iso().allow(null).optional(),
          commission: Joi.number().default(0),  // Can be negative for rebates
          fees: Joi.number().default(0),  // Can be negative for rebates
          pnl: Joi.number().allow(null).optional(),
          stopLoss: Joi.number().positive().allow(null, '').optional(),
          takeProfit: Joi.number().positive().allow(null, '').optional(),
          takeProfitTargets: Joi.array().items(Joi.object({
            price: Joi.number().positive().required(),
            shares: Joi.number().integer().positive().allow(null).optional(),
            percentage: Joi.number().min(1).max(100).allow(null).optional()
          })).default([]).optional()
        }).unknown(true)
      )
    ).optional()
  }).min(1),

  updateSettings: Joi.object({
    emailNotifications: Joi.boolean(),
    publicProfile: Joi.boolean(),
    defaultTags: Joi.array().items(Joi.string().max(50)),
    importSettings: Joi.object(),
    theme: Joi.string().valid('light', 'dark'),
    timezone: Joi.string().max(50),
    timeDisplayFormat: Joi.string().valid('12h', '24h'),
    statisticsCalculation: Joi.string().valid('average', 'median'),
    analyticsPositionGrouping: Joi.boolean(),
    edgeReportEnabled: Joi.boolean(),
    breakevenToleranceMode: Joi.string().valid('ticks', 'dollars'),
    breakeven_tolerance_mode: Joi.string().valid('ticks', 'dollars'),
    breakevenToleranceTicks: Joi.number().integer().min(0).max(1000).allow(null),
    breakevenToleranceDollars: Joi.number().min(0).max(1000000).allow(null),
    breakeven_tolerance_dollars: Joi.number().min(0).max(1000000).allow(null),
    breakevenToleranceTicksByUnderlying: Joi.object()
      .pattern(/^[A-Za-z0-9]+$/, Joi.number().integer().min(0).max(1000))
      .allow(null),
    enableTradeGrouping: Joi.boolean(),
    tradeGroupingTimeGapMinutes: Joi.number().integer().min(1).max(1440),
    autoCloseExpiredOptions: Joi.boolean(),
    defaultStopLossType: Joi.string().valid('percent', 'lod', 'dollar', 'points'),
    default_stop_loss_points: Joi.number().positive().max(1000000).allow(null),
    default_stop_loss_points_by_underlying: Joi.object()
      .pattern(/^[A-Z0-9]{1,20}$/, Joi.number().positive().max(1000000)).max(100),
    defaultStopLossPercent: Joi.number().min(0).max(100).allow(null),
    defaultStopLossDollars: Joi.number().min(0).allow(null),
    defaultTakeProfitType: Joi.string().valid('percent', 'risk_reward', 'dollar'),
    defaultTakeProfitPercent: Joi.number().min(0).max(1000).allow(null),
    defaultTakeProfitRMultiple: Joi.number().min(0).max(1000).allow(null),
    defaultTakeProfitDollars: Joi.number().min(0).allow(null),
    dashboardLayout: Joi.array().items(Joi.object({
      id: Joi.string().required(),
      visible: Joi.boolean().required()
    })).allow(null),
    analyticsChartLayout: Joi.array().items(Joi.object({
      id: Joi.string().required(),
      visible: Joi.boolean().required(),
      size: Joi.string().valid('full', 'half').optional()
    })).allow(null),
    displayCurrency: Joi.string().max(10),
    tradeAllocationsEnabled: Joi.boolean(),
    uiPreferences: Joi.object()
  }).min(1),

  // Mobile-specific validation schemas
  deviceLogin: Joi.object({
    email: emailField.required(),
    password: Joi.string().required(),
    deviceInfo: Joi.object({
      name: Joi.string().max(255).required(),
      type: Joi.string().valid('ios', 'android', 'web', 'desktop').required(),
      model: Joi.string().max(255).allow(''),
      fingerprint: Joi.string().max(255).allow(''),
      platformVersion: Joi.string().max(50).allow(''),
      appVersion: Joi.string().max(50).allow('')
    }).required()
  }),

  deviceRegistration: Joi.object({
    name: Joi.string().max(255).required(),
    type: Joi.string().valid('ios', 'android', 'web', 'desktop').required(),
    model: Joi.string().max(255).allow(''),
    fingerprint: Joi.string().max(255).allow(''),
    platformVersion: Joi.string().max(50).allow(''),
    appVersion: Joi.string().max(50).allow('')
  }),

  deviceUpdate: Joi.object({
    name: Joi.string().max(255),
    model: Joi.string().max(255).allow(''),
    platformVersion: Joi.string().max(50).allow(''),
    appVersion: Joi.string().max(50).allow('')
  }).min(1),

  pushToken: Joi.object({
    token: Joi.string().max(500).required(),
    platform: Joi.string().valid('fcm', 'apns').required()
  }),

  deltaSync: Joi.object({
    lastSyncVersion: Joi.number().integer().min(0).required(),
    changes: Joi.array().items(Joi.object({
      entityType: Joi.string().valid('trade', 'journal', 'settings', 'user_profile').required(),
      entityId: Joi.string().uuid().required(),
      action: Joi.string().valid('create', 'update', 'delete').required(),
      data: Joi.object().when('action', {
        is: 'delete',
        then: Joi.optional(),
        otherwise: Joi.required()
      })
    })).default([])
  }),

  conflictResolution: Joi.object({
    conflicts: Joi.array().items(Joi.object({
      conflictId: Joi.string().uuid().required(),
      resolution: Joi.string().valid('client', 'server', 'merge').required(),
      mergedData: Joi.object().when('resolution', {
        is: 'merge',
        then: Joi.required(),
        otherwise: Joi.optional()
      })
    })).required()
  }),

  pushChanges: Joi.object({
    changes: Joi.array().items(Joi.object({
      entityType: Joi.string().valid('trade', 'journal', 'settings', 'user_profile').required(),
      entityId: Joi.string().uuid().required(),
      action: Joi.string().valid('create', 'update', 'delete').required(),
      data: Joi.object().required(),
      timestamp: Joi.date().iso().required()
    })).required()
  }),

  queueItem: Joi.object({
    entityType: Joi.string().valid('trade', 'journal', 'settings', 'user_profile').required(),
    entityId: Joi.string().uuid().required(),
    action: Joi.string().valid('create', 'update', 'delete').required(),
    data: Joi.object().required(),
    priority: Joi.number().integer().min(1).max(10).default(5)
  }),

  journalEntry: Joi.object({
    content: Joi.string().required(),
    type: Joi.string().valid('note', 'lesson', 'emotion', 'setup').default('note'),
    tags: Joi.array().items(Joi.string().max(50)).default([])
  }),
  updateProfile: Joi.object({
    fullName: Joi.string().max(255).allow(''),
    timezone: Joi.string().max(50)
  }).min(1),
  changePassword: Joi.object({
    currentPassword: Joi.string().required(),
    newPassword: Joi.string().min(8).required()
  }),
  settings: Joi.ref('updateSettings'),

  // API Key validation schemas
  createApiKey: Joi.object({
    name: Joi.string().min(1).max(255).required(),
    permissions: Joi.array().items(Joi.string().valid('read', 'write', 'admin')).default(['read']),
    scopes: Joi.array().items(Joi.string().valid(...ALL_SCOPES)).optional(),
    expiresIn: Joi.number().integer().min(1).max(365).allow(null)
  }),

  updateApiKey: Joi.object({
    name: Joi.string().min(1).max(255),
    permissions: Joi.array().items(Joi.string().valid('read', 'write', 'admin')),
    scopes: Joi.array().items(Joi.string().valid(...ALL_SCOPES)),
    expiresIn: Joi.number().integer().min(1).max(365).allow(null),
    isActive: Joi.boolean()
  }).min(1),

  // Webhook validation schemas
  createWebhook: Joi.object({
    url: Joi.string().uri({ scheme: ['http', 'https'] }).required(),
    providerType: Joi.string().valid(...WEBHOOK_PROVIDER_TYPES).default('custom'),
    description: Joi.string().max(500).allow('', null),
    eventTypes: Joi.array().items(Joi.string().valid(...WEBHOOK_EVENT_TYPES)).min(1).optional(),
    customHeaders: Joi.object().pattern(Joi.string(), Joi.string().max(1000)).default({}),
    isActive: Joi.boolean().default(true),
    secret: Joi.string().max(255).allow('', null)
  }),

  updateWebhook: Joi.object({
    url: Joi.string().uri({ scheme: ['http', 'https'] }),
    providerType: Joi.string().valid(...WEBHOOK_PROVIDER_TYPES),
    description: Joi.string().max(500).allow('', null),
    eventTypes: Joi.array().items(Joi.string().valid(...WEBHOOK_EVENT_TYPES)).min(1),
    customHeaders: Joi.object().pattern(Joi.string(), Joi.string().max(1000)),
    isActive: Joi.boolean(),
    secret: Joi.string().max(255).allow('', null),
    rotateSecret: Joi.boolean()
  }).min(1),

  // Diary validation schemas
  createDiaryEntry: Joi.object({
    entryDate: isoDateOnly.required(),
    entryType: Joi.string().valid('diary', 'playbook').default('diary'),
    title: Joi.string().max(255).allow(null, ''),
    marketBias: Joi.string().valid('bullish', 'bearish', 'neutral').allow(null, ''),
    content: Joi.string().allow(null, ''),
    keyLevels: Joi.string().allow(null, ''),
    watchlist: Joi.array().items(Joi.string().max(50)).default([]),
    linkedTrades: Joi.array().items(Joi.string().uuid()).default([]),
    tags: Joi.array().items(Joi.string().max(50)).default([]),
    followedPlan: Joi.boolean().allow(null),
    lessonsLearned: Joi.string().allow(null, '')
  }),

  updateDiaryEntry: Joi.object({
    entryDate: isoDateOnly, // Add entryDate for update operations
    entryType: Joi.string().valid('diary', 'playbook'),
    title: Joi.string().max(255).allow(null, ''),
    marketBias: Joi.string().valid('bullish', 'bearish', 'neutral').allow(null, ''),
    content: Joi.string().allow(null, ''),
    keyLevels: Joi.string().allow(null, ''),
    watchlist: Joi.array().items(Joi.string().max(50)),
    linkedTrades: Joi.array().items(Joi.string().uuid()),
    tags: Joi.array().items(Joi.string().max(50)),
    followedPlan: Joi.boolean().allow(null),
    lessonsLearned: Joi.string().allow(null, '')
  }).min(1),

  createPlaybook: Joi.object({
    name: Joi.string().trim().max(120).required(),
    description: Joi.string().allow('', null),
    market: Joi.string().trim().max(50).allow('', null),
    timeframe: Joi.string().valid('scalper', 'day_trading', 'swing', 'position').allow(null, ''),
    side: Joi.string().valid('long', 'short', 'both').default('both'),
    requiredStrategy: Joi.string().trim().max(100).allow('', null),
    requiredSetup: Joi.string().trim().max(100).allow('', null),
    requiredTags: Joi.array().items(Joi.string().trim().max(50)).default([]),
    requireStopLoss: Joi.boolean().default(false),
    minimumTargetR: Joi.number().min(0).max(100).allow(null),
    reviewMode: Joi.string().valid('checklist', 'score').default('checklist'),
    autoAssignEnabled: Joi.boolean().default(false),
    checklistItems: Joi.array().items(
      Joi.object({
        label: Joi.string().trim().max(255).required(),
        itemOrder: Joi.number().integer().min(0).allow(null),
        weight: Joi.number().positive().max(100).default(1),
        isRequired: Joi.boolean().default(false)
      })
    ).min(1).required()
  }),

  updatePlaybook: Joi.object({
    name: Joi.string().trim().max(120).required(),
    description: Joi.string().allow('', null),
    market: Joi.string().trim().max(50).allow('', null),
    timeframe: Joi.string().valid('scalper', 'day_trading', 'swing', 'position').allow(null, ''),
    side: Joi.string().valid('long', 'short', 'both').default('both'),
    requiredStrategy: Joi.string().trim().max(100).allow('', null),
    requiredSetup: Joi.string().trim().max(100).allow('', null),
    requiredTags: Joi.array().items(Joi.string().trim().max(50)).default([]),
    requireStopLoss: Joi.boolean().default(false),
    minimumTargetR: Joi.number().min(0).max(100).allow(null),
    reviewMode: Joi.string().valid('checklist', 'score').default('checklist'),
    autoAssignEnabled: Joi.boolean().default(false),
    checklistItems: Joi.array().items(
      Joi.object({
        id: Joi.string().uuid(),
        label: Joi.string().trim().max(255).required(),
        itemOrder: Joi.number().integer().min(0).allow(null),
        weight: Joi.number().positive().max(100).default(1),
        isRequired: Joi.boolean().default(false)
      })
    ).unique((a, b) => Boolean(a.id && b.id && a.id === b.id)).min(1).required()
  }),

  submitPlaybookReview: Joi.object({
    playbookId: Joi.string().uuid().required(),
    checklistResponses: Joi.array().items(
      Joi.object({
        checklistItemId: Joi.string().uuid().required(),
        checked: Joi.boolean(),
        score: Joi.number().min(0).max(5)
      }).or('checked', 'score')
    ).required(),
    followedPlan: Joi.boolean().allow(null),
    reviewNotes: Joi.string().allow('', null)
  }),

  billingCheckout: Joi.object({
    priceId: Joi.string().required(),
    redirectUrl: Joi.string().max(2048).allow('', null),
    referral: nullableString(255)
  }),

  billingCancelSubscription: Joi.object({
    cancellationReason: Joi.string().max(100).required(),
    feedbackText: nullableString(2000)
  }),

  billingAppleReceipt: Joi.object({
    transaction_id: Joi.string().trim().max(255).required(),
    product_id: Joi.string().trim().max(255).required(),
    receipt_data: Joi.string().trim().max(100000).required(),
    environment: Joi.string().valid('Sandbox', 'Production', 'Xcode', 'LocalTesting').allow('', null)
  }),

  supportContact: Joi.object({
    subject: Joi.string().trim().max(200).required(),
    message: Joi.string().trim().max(5000).required()
  }),

  aiCreateSession: Joi.object({
    filters: Joi.object().unknown(true).default({}),
    tradeId: Joi.string().trim().max(64),
    analysisType: Joi.string().valid('single_trade'),
    request_id: Joi.string().trim().max(100).pattern(/^[a-zA-Z0-9_-]+$/),
    apiKey: Joi.string().trim().max(500),
    modelName: Joi.string().trim().max(200)
  }),

  aiCreateChat: Joi.object({
    message: Joi.string().trim().max(4000).required(),
    accounts: Joi.array().items(Joi.string().trim().max(200)).max(20),
    request_id: Joi.string().trim().max(100).pattern(/^[a-zA-Z0-9_-]+$/),
    apiKey: Joi.string().trim().max(500),
    modelName: Joi.string().trim().max(200)
  }),

  aiFollowup: Joi.object({
    message: Joi.string().trim().max(4000).required(),
    request_id: Joi.string().trim().max(100).pattern(/^[a-zA-Z0-9_-]+$/),
    accounts: Joi.array().items(Joi.string().trim().max(200)).max(20),
    apiKey: Joi.string().trim().max(500),
    modelName: Joi.string().trim().max(200)
  }),

  aiMemoryNote: Joi.object({
    note: Joi.string().trim().min(3).max(300).required()
  }),

  brokerSyncIbkrConnection: Joi.object({
    ibkr_trade_confirmation_query_id: nullableString(100),
    ibkr_confirmation_interval_minutes: Joi.number().integer().min(15).max(1440).multiple(15),
    flexToken: Joi.string().trim().required(),
    flexQueryId: Joi.string().trim().required(),
    accountLabel: nullableString(255),
    autoSyncEnabled: Joi.boolean().default(false),
    syncFrequency: Joi.string().valid('manual', 'hourly', 'every_4_hours', 'every_6_hours', 'every_12_hours', 'daily').default('manual'),
    syncTime: nullableString(10),
    syncStartDate: nullableDate
  }),

  brokerSyncOandaAccounts: Joi.object({
    api_token: Joi.string().trim().min(1).max(512).required(),
    broker_environment: Joi.string().valid('practice', 'live').default('practice')
  }),

  brokerSyncOandaConnection: Joi.object({
    api_token: Joi.string().trim().min(1).max(512).required(),
    account_id: Joi.string().trim().pattern(/^[0-9-]{1,32}$/).required(),
    broker_environment: Joi.string().valid('practice', 'live').default('practice'),
    account_label: Joi.string().trim().max(100).allow('').default(''),
    auto_sync_enabled: Joi.boolean().default(false),
    sync_frequency: Joi.string().valid('manual', 'daily', 'hourly', 'every_4_hours', 'every_6_hours', 'every_12_hours').default('daily'),
    sync_time: Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/).default('06:00:00'),
    sync_start_date: Joi.string().isoDate().allow(null).default(null)
  }),

  brokerSyncTrading212Connection: Joi.object({
    api_key: Joi.string().trim().required(),
    api_secret: Joi.string().trim().required(),
    broker_environment: Joi.string().valid('live', 'demo').default('live'),
    account_label: nullableString(255),
    auto_sync_enabled: Joi.boolean().default(false),
    sync_frequency: Joi.string().valid('manual', 'hourly', 'every_4_hours', 'every_6_hours', 'every_12_hours', 'daily').default('manual'),
    sync_time: nullableString(10),
    sync_start_date: nullableDate
  }),

  brokerSyncCredentialConnection: Joi.object({
    credentials: Joi.object().pattern(Joi.string().max(64), Joi.string().allow('').max(8192)).max(20).required(),
    broker_environment: Joi.string().trim().max(32).allow('', null),
    account_label: nullableString(100),
    auto_sync_enabled: Joi.boolean().default(false),
    sync_frequency: Joi.string().valid('manual', 'hourly', 'every_4_hours', 'every_6_hours', 'every_12_hours', 'daily').default('daily'),
    sync_time: nullableString(10),
    sync_start_date: nullableDate
  }),

  brokerSyncConnectionUpdate: Joi.object({
    ibkr_trade_confirmation_query_id: nullableString(100),
    ibkr_confirmation_interval_minutes: Joi.number().integer().min(15).max(1440).multiple(15),
    accountLabel: nullableString(255),
    autoSyncEnabled: Joi.boolean(),
    syncFrequency: Joi.string().valid('manual', 'hourly', 'every_4_hours', 'every_6_hours', 'every_12_hours', 'daily'),
    syncTime: nullableString(10),
    syncStartDate: nullableDate,
    excluded_account_identifiers: Joi.array().items(Joi.string().trim().max(50)).max(50)
  }).min(1),

  brokerSyncManualSync: Joi.object({
    report_type: Joi.string().valid('activity', 'trade_confirmation', 'all'),
    startDate: nullableDate,
    endDate: nullableDate
  }),

  accountCreate: Joi.object({
    accountName: Joi.string().trim().max(255).required(),
    accountIdentifier: nullableString(100),
    broker: nullableString(100),
    initialBalance: Joi.number().min(0).default(0),
    initialBalanceDate: nullableDate.required(),
    isPrimary: Joi.boolean().default(false),
    notes: nullableString(2000),
    isArchived: Joi.boolean().default(false),
    includeInReports: Joi.boolean().default(true),
    feeProfileId: Joi.string().uuid().allow(null, '')
  }),

  accountUpdate: Joi.object({
    accountName: Joi.string().trim().max(255),
    accountIdentifier: nullableString(100),
    broker: nullableString(100),
    initialBalance: Joi.number().min(0),
    initialBalanceDate: nullableDate,
    isPrimary: Joi.boolean(),
    notes: nullableString(2000),
    isArchived: Joi.boolean(),
    includeInReports: Joi.boolean(),
    feeProfileId: Joi.string().uuid().allow(null, '')
  }).min(1),

  accountTransaction: Joi.object({
    transactionType: Joi.string().valid('deposit', 'withdrawal').required(),
    amount: Joi.number().positive().required(),
    transactionDate: nullableDate.required(),
    description: nullableString(1000)
  }),

  accountTransactionUpdate: Joi.object({
    transactionType: Joi.string().valid('deposit', 'withdrawal'),
    amount: Joi.number().positive(),
    transactionDate: nullableDate,
    description: nullableString(1000)
  }).min(1),

  accountLinkTrades: Joi.object({
    sourceIdentifier: nullableString(100),
    linkAll: Joi.boolean().default(false)
  }).custom((value, helpers) => {
    if (!value.sourceIdentifier && !value.linkAll) {
      return helpers.error('any.invalid');
    }
    return value;
  }, 'link trades validation').messages({
    'any.invalid': 'Must provide sourceIdentifier or set linkAll to true'
  }),

  investmentHoldingCreate: Joi.object({
    symbol: Joi.string().trim().max(20).required(),
    shares: Joi.number().positive().required(),
    costPerShare: Joi.number().positive().required(),
    purchaseDate: nullableDate,
    notes: nullableString(2000),
    broker: nullableString(100),
    accountIdentifier: nullableString(100)
  }),

  investmentHoldingUpdate: Joi.object({
    notes: nullableString(2000),
    targetAllocationPercent: nullableNumber,
    sector: nullableString(100)
  }).min(1),

  positionThesisSave: Joi.object({
    symbol: Joi.string().trim().max(30).required(),
    is_contract: Joi.boolean().default(false),
    reason: nullableString(2000).required()
  }),

  positionThesisCheck: Joi.object({
    symbol: Joi.string().trim().max(30).required(),
    is_contract: Joi.boolean().default(false)
  }),

  investmentLotCreate: Joi.object({
    shares: Joi.number().positive().required(),
    costPerShare: Joi.number().positive().required(),
    purchaseDate: nullableDate,
    broker: nullableString(100),
    accountIdentifier: nullableString(100),
    notes: nullableString(2000)
  }),

  investmentDividendCreate: Joi.object({
    dividendPerShare: Joi.number().positive().required(),
    sharesHeld: Joi.number().positive().required(),
    paymentDate: nullableDate.required(),
    exDividendDate: nullableDate,
    isDrip: Joi.boolean().default(false),
    dripShares: nullableNumber,
    dripPrice: nullableNumber,
    notes: nullableString(2000)
  }),

  // Retirement planner uses snake_case end to end.
  retirementPlan: Joi.object({
    current_age: Joi.number().integer().min(18).max(99).required(),
    age_as_of_date: isoDateOnly.optional(),
    target_retirement_age: Joi.number()
      .integer()
      .min(19)
      .max(100)
      .greater(Joi.ref('current_age'))
      .required(),
    current_annual_cost_of_living: Joi.number().min(0).max(1_000_000_000_000).required(),
    desired_annual_retirement_spending: Joi.number().positive().max(1_000_000_000_000).required(),
    target_portfolio_balance: Joi.number().min(0).max(1_000_000_000_000).allow(null, '').optional(),
    monthly_contribution: Joi.number().min(0).max(1_000_000_000).required(),
    annual_contribution_increase_percent: Joi.number().greater(-100).max(100).required(),
    additional_retirement_savings: Joi.number().min(0).max(1_000_000_000_000).required(),
    other_annual_retirement_income: Joi.number().min(0).max(1_000_000_000_000).required(),
    other_income_start_age: Joi.number().integer().min(18).max(100).allow(null, '').optional(),
    custom_return_rate_percent: Joi.number().greater(-100).max(100).required(),
    inflation_rate_percent: Joi.number().min(0).max(20).required(),
    withdrawal_rate_percent: Joi.number().greater(0).max(20).required()
  }),

  retirementCashflowCategory: Joi.object({
    category: Joi.string()
      .valid('income', 'essential', 'discretionary', 'debt_payment', 'savings', 'transfer', 'refund', 'other')
      .required()
  }),

  retirementAffordabilityAccount: Joi.object({
    include_in_retirement_savings: Joi.boolean().required()
  }),

  investmentFavoriteToggle: Joi.object({
    symbol: Joi.string().trim().max(20).required()
  }),

  investmentCompare: Joi.object({
    symbols: Joi.array().items(Joi.string().trim().max(20)).min(2).max(3).required()
  }),

  investmentDcfCalculate: Joi.object({
    revenue_growth_low: nullableNumber,
    revenue_growth_medium: nullableNumber,
    revenue_growth_high: nullableNumber,
    profit_margin_low: nullableNumber,
    profit_margin_medium: nullableNumber,
    profit_margin_high: nullableNumber,
    fcf_margin_low: nullableNumber,
    fcf_margin_medium: nullableNumber,
    fcf_margin_high: nullableNumber,
    pe_low: nullableNumber,
    pe_medium: nullableNumber,
    pe_high: nullableNumber,
    pfcf_low: nullableNumber,
    pfcf_medium: nullableNumber,
    pfcf_high: nullableNumber,
    desired_return_low: nullableNumber,
    desired_return_medium: nullableNumber,
    desired_return_high: nullableNumber,
    projection_years: Joi.number().integer().min(1).max(30).default(10)
  }).unknown(false),

  gamificationChallengeCreate: Joi.object({
    key: Joi.string().trim().max(100).required(),
    title: Joi.string().trim().max(255).required(),
    description: nullableString(2000),
    challengeType: Joi.string().trim().max(100),
    metricType: Joi.string().trim().max(100),
    targetValue: Joi.number(),
    startDate: nullableDate,
    endDate: nullableDate,
    rewardPoints: Joi.number().integer().min(0),
    isActive: Joi.boolean()
  }).unknown(true),

  adminAiSettings: Joi.object({
    aiProvider: aiProviderSchema.allow('').required(),
    aiApiKey: nullableString(4096),
    aiApiUrl: nullableString(2048),
    aiModel: nullableString(255),
    aiClassifierEnabled: Joi.boolean().default(false),
    aiClassifierProvider: aiProviderSchema.allow('', null),
    aiClassifierApiKey: nullableString(4096),
    aiClassifierApiUrl: nullableString(2048),
    aiClassifierModel: nullableString(255)
  }),

  testimonialSubmit: Joi.object({
    rating: Joi.number().integer().min(1).max(5).required(),
    body: Joi.string().trim().max(2000).required(),
    display_name: nullableString(100)
  }),

  // Prop-firm rule profiles use snake_case end to end (project standard for new fields)
  propFirmProfileCreate: Joi.object({
    account_identifier: Joi.string().trim().min(1).max(50).required(),
    label: nullableString(100),
    account_size: Joi.number().positive().required(),
    max_daily_loss: Joi.number().positive().allow(null),
    max_drawdown: Joi.number().positive().allow(null),
    drawdown_mode: Joi.string().valid('static', 'trailing').default('static'),
    profit_target: Joi.number().positive().allow(null),
    min_trading_days: Joi.number().integer().positive().allow(null),
    start_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
    is_active: Joi.boolean().default(true)
  }),

  propFirmProfileUpdate: Joi.object({
    account_identifier: Joi.string().trim().min(1).max(50),
    label: nullableString(100),
    account_size: Joi.number().positive(),
    max_daily_loss: Joi.number().positive().allow(null),
    max_drawdown: Joi.number().positive().allow(null),
    drawdown_mode: Joi.string().valid('static', 'trailing'),
    profit_target: Joi.number().positive().allow(null),
    min_trading_days: Joi.number().integer().positive().allow(null),
    start_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    is_active: Joi.boolean()
  }).min(1),

  propFirmSimulate: Joi.object({
    rules: Joi.object({
      account_size: Joi.number().positive().max(100000000).required(),
      profit_target: Joi.number().positive().max(100000000).required(),
      max_daily_loss: Joi.number().positive().max(100000000).allow(null),
      max_drawdown: Joi.number().positive().max(100000000).allow(null),
      drawdown_mode: Joi.string().valid('static', 'trailing').default('static'),
      trailing_locks_at_start: Joi.boolean().default(false),
      min_trading_days: Joi.number().integer().min(0).max(500).allow(null),
      max_trading_days: Joi.number().integer().min(1).max(500).allow(null)
    }).or('max_daily_loss', 'max_drawdown').required(),
    size_multiplier: Joi.number().positive().max(100).default(1),
    simulations: Joi.number().integer().min(100).max(10000).default(5000),
    filters: Joi.object({
      accounts: Joi.alternatives().try(Joi.string().max(2000), Joi.array().items(Joi.string().max(255)).max(100)),
      startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('', null),
      endDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('', null),
      strategies: Joi.alternatives().try(Joi.string().max(2000), Joi.array().items(Joi.string().max(255)).max(100)),
      tags: Joi.alternatives().try(Joi.string().max(2000), Joi.array().items(Joi.string().max(255)).max(100))
    }).default({})
  })
};

schemas.trade = schemas.createTrade;

module.exports = { validate, validatePayload, schemas };
