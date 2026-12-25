/**
 * Broker Sync Controller
 * Handles API endpoints for managing broker connections and syncing trades
 */

const BrokerConnection = require('../models/BrokerConnection');
const ibkrService = require('../services/brokerSync/ibkrService');
const schwabService = require('../services/brokerSync/schwabService');
const tradestationService = require('../services/brokerSync/tradestationService');
const alpacaService = require('../services/brokerSync/alpacaService');
const webullService = require('../services/brokerSync/webullService');
const tradovateService = require('../services/brokerSync/tradovateService');
const trading212Service = require('../services/brokerSync/trading212Service');
const oanda_service = require('../services/brokerSync/oandaService');
const credentialBrokers = require('../services/brokerSync/credentialBrokers');
const brokerSyncService = require('../services/brokerSync');
const TierService = require('../services/tierService');
const AnalyticsCache = require('../services/analyticsCache');
const OptionStrategyGroupingService = require('../services/optionStrategyGroupingService');
const logger = require('../utils/logger');
const { getUserTimezone } = require('../utils/timezone');
const db = require('../config/database');
const crypto = require('crypto');
const BrokerTradeExclusions = require('../services/brokerTradeExclusions');

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const SCHWAB_REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const OAUTH_BROKER_SERVICES = {
  tradestation: tradestationService,
  alpaca: alpacaService,
  webull: webullService,
  tradovate: tradovateService
};

function redactAccountNumber(accountNumber) {
  if (!accountNumber) return null;
  const value = String(accountNumber);
  if (value.length <= 4) return value;
  return `****${value.slice(-4)}`;
}

function normalizeExcludedAccountIdentifiers(value) {
  if (!Array.isArray(value)) return [];

  return [...new Set(
    value
      .map(identifier => String(identifier || '').trim())
      .filter(identifier => identifier.length > 0 && identifier.length <= 50)
  )].slice(0, 50);
}

// Send a consistent 403 when a free user hits a Pro-only broker-sync action.
function sendProRequired(res, check) {
  return res.status(403).json({
    success: false,
    error: check.message,
    code: check.code || 'PRO_FEATURE_REQUIRED',
    feature: check.feature || 'broker_sync',
    requiredTier: 'pro',
    currentTier: check.tier
  });
}

function normalizeOAuthContext(context) {
  if (!context) return {};
  if (typeof context === 'string') {
    try {
      return JSON.parse(context) || {};
    } catch {
      return {};
    }
  }
  return context;
}

function buildBrokerSyncRedirect(params = {}, context = {}) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  });

  const queryString = query.toString();
  const suffix = queryString ? `?${queryString}` : '';

  if (context.platform === 'ios') {
    return `tradetally://broker-sync${suffix}`;
  }

  return `${process.env.FRONTEND_URL}/settings/broker-sync${suffix}`;
}

async function getOAuthStateContext(stateToken, provider) {
  if (!stateToken || !provider) return {};

  try {
    const result = await db.query(
      `SELECT context
         FROM oauth_pending_states
        WHERE state_token = $1
          AND provider = $2
        LIMIT 1`,
      [stateToken, provider]
    );

    return normalizeOAuthContext(result.rows[0]?.context);
  } catch (error) {
    logger.logError('Error looking up OAuth state context:', error);
    return {};
  }
}

async function redirectBrokerSync(res, provider, stateToken, params = {}, context = null) {
  const resolvedContext = context ? normalizeOAuthContext(context) : await getOAuthStateContext(stateToken, provider);
  return res.redirect(buildBrokerSyncRedirect(params, resolvedContext));
}

function parse_history_options(query) {
  const limit = Number(query.limit ?? 20);
  const offset = Number(query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    return { error: 'History limit must be 1–100 and offset must be a non-negative integer up to 1000000' };
  }
  if (query.group_date) {
    if (typeof query.group_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(query.group_date) || Number.isNaN(Date.parse(`${query.group_date}T00:00:00Z`)) ||
        new Date(`${query.group_date}T00:00:00Z`).toISOString().slice(0, 10) !== query.group_date) return { error: 'Invalid history date' };
  }
  return { limit, offset };
}

const brokerSyncController = {
  /**
   * Get all broker connections for the current user
   */
  async getConnections(req, res, next) {
    try {
      const userId = req.user.id;
      const connections = await BrokerConnection.findByUserId(userId);
      const access = await TierService.getBrokerSyncAccess(userId, req.headers?.host);

      res.json({
        success: true,
        data: connections,
        access
      });
    } catch (error) {
      logger.logError('Error fetching broker connections:', error);
      next(error);
    }
  },

  /**
   * Get a specific broker connection by ID
   */
  async getConnection(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      const connection = await BrokerConnection.findById(id, false);

      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      res.json({
        success: true,
        data: connection
      });
    } catch (error) {
      logger.logError('Error fetching broker connection:', error);
      next(error);
    }
  },

  /**
   * Add IBKR connection
   */
  async addIBKRConnection(req, res, next) {
    try {
      const userId = req.user.id;

      // Broker sync is a Pro feature
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      const {
        flexToken,
        flexQueryId,
        accountLabel = '',
        autoSyncEnabled = false,
        syncFrequency = 'daily',
        syncTime = '06:00:00',
        syncStartDate = null
      } = req.body;

      // Validate required fields
      if (!flexToken || !flexQueryId) {
        return res.status(400).json({
          success: false,
          error: 'Flex Token and Query ID are required'
        });
      }

      // Validate credentials with IBKR
      console.log('[BROKER-SYNC] Validating IBKR credentials...');
      const validation = await ibkrService.validateCredentials(flexToken, flexQueryId);

      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          error: validation.message
        });
      }

      const confirmation_id = req.body.ibkr_trade_confirmation_query_id;
      if (confirmation_id) {
        const confirmation_validation = await ibkrService.validateCredentials(flexToken, confirmation_id, 'trade_confirmation');
        if (!confirmation_validation.valid) return res.status(400).json({ success: false, error: confirmation_validation.message });
        validation.warnings = [...(validation.warnings || []), ...(confirmation_validation.warnings || [])];
      }
      // Create or update connection (duplicate query IDs handled by DB unique constraint)
      const connection = await BrokerConnection.create(userId, {
        brokerType: 'ibkr',
        ...(req.body.ibkr_confirmation_interval_minutes !== undefined ? { ibkr_confirmation_interval_minutes: req.body.ibkr_confirmation_interval_minutes } : {}),
        ...(Object.prototype.hasOwnProperty.call(req.body, 'ibkr_trade_confirmation_query_id') ? { ibkr_trade_confirmation_query_id: confirmation_id || null } : {}),
        ibkrFlexToken: flexToken,
        ibkrFlexQueryId: flexQueryId,
        accountLabel: accountLabel || null,
        autoSyncEnabled,
        syncFrequency,
        syncTime,
        syncStartDate
      });

      // Update status to active after validation. Re-entering credentials on an
      // expired connection is the IBKR "reconnect" path, so clear the old
      // failure so the card and banner stop showing the stale token error.
      await BrokerConnection.updateStatus(connection.id, 'active', validation.message, true);
      if (confirmation_id) {
        await BrokerConnection.updateBrokerMetadata(connection.id, { ibkr_confirmation: {} });
        await BrokerConnection.update(connection.id, { ibkr_next_confirmation_sync_at: new Date() });
      }

      // Calculate next sync time if auto-sync enabled
      if (autoSyncEnabled && syncFrequency !== 'manual') {
        const userTimezone = await getUserTimezone(userId);
        const nextSync = BrokerConnection.calculateNextSync(syncFrequency, syncTime, userTimezone);
        if (nextSync) {
          await BrokerConnection.update(connection.id, { nextScheduledSync: nextSync });
        }
      }

      // Fetch updated connection
      const updatedConnection = await BrokerConnection.findById(connection.id, false);

      console.log(`[BROKER-SYNC] IBKR connection created for user ${userId}`);

      res.status(201).json({
        success: true,
        data: updatedConnection,
        message: 'IBKR connection added successfully',
        warnings: validation.warnings || []
      });
    } catch (error) {
      logger.logError('Error adding IBKR connection:', error);
      next(error);
    }
  },

  /**
   * Discover and connect OANDA v20 accounts using a personal token.
   */
  async getOandaAccounts(req, res, next) {
    try {
      const access = await TierService.canCreateBrokerConnection(req.user.id, req.headers?.host);
      if (!access.allowed) return sendProRequired(res, access);
      const accounts = await oanda_service.list_accounts(req.body.api_token, req.body.broker_environment);
      return res.json({ success: true, data: accounts });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ success: false, error: error.message });
      next(error);
    }
  },

  async addOandaConnection(req, res, next) {
    try {
      const user_id = req.user.id;
      const access = await TierService.canCreateBrokerConnection(user_id, req.headers?.host);
      if (!access.allowed) return sendProRequired(res, access);
      const body = req.body;
      const account = await oanda_service.get_account(body.api_token, body.broker_environment, body.account_id);
      const connection = await BrokerConnection.create(user_id, {
        brokerType: 'oanda', oanda_api_token: body.api_token,
        externalAccountId: body.account_id, brokerEnvironment: body.broker_environment,
        brokerMetadata: { currency: account.currency }, accountLabel: body.account_label || account.alias || null,
        autoSyncEnabled: body.auto_sync_enabled, syncFrequency: body.sync_frequency,
        syncTime: body.sync_time, syncStartDate: body.sync_start_date
      });
      await BrokerConnection.updateStatus(connection.id, 'active', 'OANDA account connected');
      if (body.auto_sync_enabled && body.sync_frequency !== 'manual') {
        const timezone = await getUserTimezone(user_id);
        const next_sync = BrokerConnection.calculateNextSync(body.sync_frequency, body.sync_time, timezone);
        if (next_sync) await BrokerConnection.update(connection.id, { nextScheduledSync: next_sync });
      }
      return res.status(201).json({ success: true, data: await BrokerConnection.findById(connection.id, false) });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ success: false, error: error.message });
      next(error);
    }
  },

  /**
   * Add a key-based broker/exchange connection (see services/brokerSync/
   * credentialBrokers.js). The provider validates the credentials against
   * its API before anything is stored.
   */
  async addCredentialConnection(req, res, next) {
    try {
      const userId = req.user.id;
      const { brokerType } = req.params;
      const provider = credentialBrokers.getProvider(brokerType);
      if (!provider || !credentialBrokers.usesGenericForm(provider)) {
        return res.status(404).json({ success: false, error: 'Broker integration not found' });
      }

      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      const descriptor = provider.descriptor;
      const body = req.body || {};
      const { credentials, missing } = credentialBrokers.sanitizeCredentials(descriptor, body.credentials || {});
      if (missing.length > 0) {
        return res.status(400).json({ success: false, error: `Missing or invalid: ${missing.join(', ')}` });
      }

      const environments = Array.isArray(descriptor.environments) ? descriptor.environments.map(env => env.value) : [];
      const brokerEnvironment = environments.length > 0
        ? (environments.includes(body.broker_environment) ? body.broker_environment : environments[0])
        : 'live';

      // Body shape is enforced by schemas.brokerSyncCredentialConnection.
      const syncFrequency = body.sync_frequency || 'daily';
      const syncTime = body.sync_time || '06:00:00';
      const syncStartDate = body.sync_start_date || null;
      const autoSyncEnabled = body.auto_sync_enabled === true;
      const accountLabelInput = typeof body.account_label === 'string' ? body.account_label.trim() : '';

      const validation = await provider.validateCredentials(credentials, brokerEnvironment);
      if (!validation || !validation.valid) {
        return res.status(400).json({ success: false, error: validation?.message || `${descriptor.displayName} rejected these credentials` });
      }

      const connection = await BrokerConnection.create(userId, {
        brokerType,
        apiCredentials: validation.credentials || credentials,
        externalAccountId: validation.accountId || null,
        brokerEnvironment,
        brokerMetadata: validation.metadata || {},
        accountLabel: accountLabelInput || validation.accountLabel || null,
        autoSyncEnabled,
        syncFrequency,
        syncTime,
        syncStartDate
      });

      await BrokerConnection.updateStatus(connection.id, 'active', 'Connection validated successfully');
      if (autoSyncEnabled && syncFrequency !== 'manual') {
        const userTimezone = await getUserTimezone(userId);
        const nextSync = BrokerConnection.calculateNextSync(syncFrequency, syncTime, userTimezone);
        if (nextSync) await BrokerConnection.update(connection.id, { nextScheduledSync: nextSync });
      }

      console.log(`[BROKER-SYNC] ${descriptor.displayName} ${brokerEnvironment} connection created for user ${userId}`);
      return res.status(201).json({
        success: true,
        data: await BrokerConnection.findById(connection.id, false),
        message: `${descriptor.displayName} connection added successfully`
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ success: false, error: error.message });
      logger.logError('Error adding credential broker connection:', error);
      next(error);
    }
  },

  /** Add a Trading 212 API-key connection. */
  async addTrading212Connection(req, res, next) {
    try {
      const userId = req.user.id;
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      const {
        api_key: apiKey,
        api_secret: apiSecret,
        broker_environment: brokerEnvironment = 'live',
        account_label: accountLabel = '',
        auto_sync_enabled: autoSyncEnabled = false,
        sync_frequency: syncFrequency = 'daily',
        sync_time: syncTime = '06:00:00',
        sync_start_date: syncStartDate = null
      } = req.body;

      const validation = await trading212Service.validateCredentials(apiKey, apiSecret, brokerEnvironment);
      if (!validation.valid) {
        return res.status(400).json({ success: false, error: validation.message });
      }

      const connection = await BrokerConnection.create(userId, {
        brokerType: 'trading212',
        trading212ApiKey: apiKey,
        trading212ApiSecret: apiSecret,
        externalAccountId: validation.accountId,
        brokerEnvironment,
        brokerMetadata: { currency: validation.currency || null },
        accountLabel: accountLabel || null,
        autoSyncEnabled,
        syncFrequency,
        syncTime,
        syncStartDate
      });

      await BrokerConnection.updateStatus(connection.id, 'active', 'Connection validated successfully');
      if (autoSyncEnabled && syncFrequency !== 'manual') {
        const userTimezone = await getUserTimezone(userId);
        const nextSync = BrokerConnection.calculateNextSync(syncFrequency, syncTime, userTimezone);
        if (nextSync) await BrokerConnection.update(connection.id, { nextScheduledSync: nextSync });
      }

      const updatedConnection = await BrokerConnection.findById(connection.id, false);
      console.log(`[BROKER-SYNC] Trading 212 ${brokerEnvironment} connection created for user ${userId}`);
      return res.status(201).json({
        success: true,
        data: updatedConnection,
        message: 'Trading 212 connection added successfully'
      });
    } catch (error) {
      logger.logError('Error adding Trading 212 connection:', error);
      next(error);
    }
  },

  /**
   * Initialize Schwab OAuth flow
   */
  async initSchwabOAuth(req, res, next) {
    try {
      const userId = req.user.id;
      const { platform } = req.body || {};

      // Broker sync is a Pro feature
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      // Check if Schwab OAuth is configured
      if (!process.env.SCHWAB_CLIENT_ID || !process.env.SCHWAB_CLIENT_SECRET) {
        return res.status(503).json({
          success: false,
          error: 'Schwab integration is not configured on this server'
        });
      }

      // Generate a random state token and persist it server-side. The callback
      // looks up the row to recover the initiating userId — never trusting the
      // client-supplied state blob (which was forgeable in the legacy design).
      const stateToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);
      const context = { platform: platform === 'ios' ? 'ios' : 'web' };

      await db.query(
        `INSERT INTO oauth_pending_states (state_token, user_id, provider, expires_at, context)
         VALUES ($1, $2, $3, $4, $5)`,
        [stateToken, userId, 'schwab', expiresAt, JSON.stringify(context)]
      );

      // Build authorization URL
      const authUrl = new URL('https://api.schwabapi.com/v1/oauth/authorize');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', process.env.SCHWAB_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', process.env.SCHWAB_REDIRECT_URI);
      authUrl.searchParams.set('scope', 'api');
      authUrl.searchParams.set('state', stateToken);

      console.log(`[BROKER-SYNC] Initiating Schwab OAuth for user ${userId}`);

      res.json({
        success: true,
        authUrl: authUrl.toString()
      });
    } catch (error) {
      logger.logError('Error initiating Schwab OAuth:', error);
      next(error);
    }
  },

  /**
   * Handle Schwab OAuth callback
   */
  async handleSchwabCallback(req, res, next) {
    try {
      const { code, state, error: oauthError } = req.query;

      // Handle OAuth errors
      if (oauthError) {
        console.error('[BROKER-SYNC] Schwab OAuth error:', oauthError);
        return redirectBrokerSync(res, 'schwab', state, { error: oauthError });
      }

      if (!code || !state) {
        return redirectBrokerSync(res, 'schwab', state, { error: 'missing_params' });
      }

      // Look up the state server-side. The row recovers the initiating userId;
      // the client-supplied state payload is never trusted. Mark the row
      // consumed atomically so the same state can't be replayed.
      const stateLookup = await db.query(
        `UPDATE oauth_pending_states
            SET consumed_at = NOW()
          WHERE state_token = $1
            AND provider = 'schwab'
            AND consumed_at IS NULL
            AND expires_at > NOW()
          RETURNING user_id, context`,
        [state]
      );

      if (stateLookup.rows.length === 0) {
        console.warn('[SCHWAB-OAUTH] Rejected callback with invalid, expired, or reused state');
        return redirectBrokerSync(res, 'schwab', state, { error: 'invalid_state' });
      }

      const userId = stateLookup.rows[0].user_id;
      const redirectContext = normalizeOAuthContext(stateLookup.rows[0].context);

      // Broker sync is a Pro feature. The init endpoint already gates this, but
      // re-check here in case the user's tier changed mid-flow.
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        console.warn('[SCHWAB-OAUTH] Rejected callback: broker sync is Pro-only for this free user');
        return redirectBrokerSync(res, 'schwab', state, { error: 'pro_required' }, redirectContext);
      }

      // Exchange code for tokens
      console.log('[SCHWAB-OAUTH] Exchanging authorization code for tokens...');
      console.log('[SCHWAB-OAUTH] Redirect URI:', process.env.SCHWAB_REDIRECT_URI);

      const axios = require('axios');
      const tokenResponse = await axios.post(
        'https://api.schwabapi.com/v1/oauth/token',
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: process.env.SCHWAB_REDIRECT_URI
        }),
        {
          auth: {
            username: process.env.SCHWAB_CLIENT_ID,
            password: process.env.SCHWAB_CLIENT_SECRET
          },
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          }
        }
      );

      console.log('[SCHWAB-OAUTH] Token exchange successful');
      const { access_token, refresh_token, expires_in } = tokenResponse.data;

      // Calculate token expiration
      const expiresAt = new Date(Date.now() + expires_in * 1000);
      const refreshTokenExpiresAt = new Date(Date.now() + SCHWAB_REFRESH_TOKEN_TTL_MS);
      console.log('[SCHWAB-OAUTH] Token expires at:', expiresAt);

      // Get account info
      console.log('[SCHWAB-OAUTH] Fetching account info...');
      const accountsResponse = await axios.get(
        'https://api.schwabapi.com/trader/v1/accounts',
        {
          headers: {
            Authorization: `Bearer ${access_token}`
          }
        }
      );

      const accountNumber = accountsResponse.data?.[0]?.securitiesAccount?.accountNumber;
      console.log(`[SCHWAB-OAUTH] Accounts response count: ${accountsResponse.data?.length || 0}`);
      console.log('[SCHWAB-OAUTH] Primary account (redacted):', redactAccountNumber(accountNumber) || 'unknown');

      // Create or update connection
      console.log('[SCHWAB-OAUTH] Creating broker connection for user:', userId);
      const connection = await BrokerConnection.create(userId, {
        brokerType: 'schwab',
        schwabAccessToken: access_token,
        schwabRefreshToken: refresh_token,
        schwabTokenExpiresAt: expiresAt,
        schwabRefreshTokenExpiresAt: refreshTokenExpiresAt,
        schwabAccountId: accountNumber,
        brokerMetadata: {
          schwab_accounts: (accountsResponse.data || [])
            .map(account => redactAccountNumber(account?.securitiesAccount?.accountNumber))
            .filter(Boolean)
            .map(accountIdentifier => ({ account_identifier: accountIdentifier }))
        },
        autoSyncEnabled: false,
        syncFrequency: 'daily'
      });
      console.log('[SCHWAB-OAUTH] Connection created:', connection.id);

      await BrokerConnection.updateStatus(connection.id, 'active', 'OAuth connection successful', true);
      await db.query(
        `UPDATE notifications
            SET read = true
          WHERE user_id = $1
            AND type IN ('broker_reauth_expiring', 'broker_reauth_required')
            AND data->>'connection_id' = $2
            AND COALESCE(read, false) = false`,
        [userId, connection.id]
      );
      console.log('[SCHWAB-OAUTH] Connection status updated to active');

      console.log(`[BROKER-SYNC] Schwab connection created for user ${userId}`);

      // Redirect back to frontend
      res.redirect(buildBrokerSyncRedirect({ success: 'schwab' }, redirectContext));
    } catch (error) {
      console.error('[SCHWAB-OAUTH] ERROR MESSAGE:', error.message);
      console.error('[SCHWAB-OAUTH] ERROR STATUS:', error.response?.status);
      if (error.response?.data?.error) {
        console.error('[SCHWAB-OAUTH] ERROR CODE:', error.response.data.error);
      }
      logger.logError('Error handling Schwab OAuth callback:', error);

      // Provide more specific error message in redirect
      const errorCode = error.response?.status || 'unknown';
      return redirectBrokerSync(res, 'schwab', req.query?.state, {
        error: 'oauth_failed',
        details: error.message || 'oauth_failed',
        status: errorCode
      });
    }
  },

  /**
   * Report which OAuth broker integrations are configured on this server so
   * the UI only offers connections that can succeed.
   */
  async getProviders(req, res, next) {
    try {
      const providers = Object.fromEntries(
        Object.entries(OAUTH_BROKER_SERVICES).map(([broker, service]) => [broker, { configured: service.isConfigured() }])
      );
      res.json({ success: true, providers, credential_providers: credentialBrokers.listEnabledDescriptors() });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Initialize a generic direct broker OAuth flow.
   */
  async initBrokerOAuth(req, res, next) {
    try {
      const userId = req.user.id;
      const { broker } = req.params;
      const { environment, platform } = req.body || {};
      const service = OAUTH_BROKER_SERVICES[broker];

      // Broker sync is a Pro feature
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      if (!service) {
        return res.status(404).json({
          success: false,
          error: 'Broker OAuth integration not found'
        });
      }

      if (!service.isConfigured()) {
        return res.status(503).json({
          success: false,
          error: `${service.config.displayName} integration is not configured on this server`
        });
      }

      const stateToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);
      const context = {
        environment: environment || null,
        platform: platform === 'ios' ? 'ios' : 'web'
      };

      await db.query(
        `INSERT INTO oauth_pending_states (state_token, user_id, provider, expires_at, context)
         VALUES ($1, $2, $3, $4, $5)`,
        [stateToken, userId, broker, expiresAt, JSON.stringify(context)]
      );

      res.json({
        success: true,
        authUrl: service.getAuthorizationUrl(stateToken, context)
      });
    } catch (error) {
      logger.logError('Error initiating broker OAuth:', error);
      next(error);
    }
  },

  /**
   * Handle a generic direct broker OAuth callback.
   */
  async handleBrokerOAuthCallback(req, res, next) {
    try {
      const { broker } = req.params;
      const { code, state, error: oauthError } = req.query;
      const service = OAUTH_BROKER_SERVICES[broker];

      if (!service) {
        return res.redirect(buildBrokerSyncRedirect({ error: 'unsupported_broker' }));
      }

      if (oauthError) {
        return redirectBrokerSync(res, broker, state, { error: oauthError, broker });
      }

      if (!code || !state) {
        return redirectBrokerSync(res, broker, state, { error: 'missing_params', broker });
      }

      const stateLookup = await db.query(
        `UPDATE oauth_pending_states
            SET consumed_at = NOW()
          WHERE state_token = $1
            AND provider = $2
            AND consumed_at IS NULL
            AND expires_at > NOW()
          RETURNING user_id, context`,
        [state, broker]
      );

      if (stateLookup.rows.length === 0) {
        return redirectBrokerSync(res, broker, state, { error: 'invalid_state', broker });
      }

      const userId = stateLookup.rows[0].user_id;
      const context = normalizeOAuthContext(stateLookup.rows[0].context);

      // Broker sync is a Pro feature. The init endpoint already gates this, but
      // re-check here in case the user's tier changed mid-flow.
      const access = await TierService.canCreateBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return redirectBrokerSync(res, broker, state, { error: 'pro_required', broker }, context);
      }

      const tokens = await service.exchangeCodeForTokens(code);
      await service.createConnectionFromTokens(userId, tokens, context);

      res.redirect(buildBrokerSyncRedirect({ success: broker }, context));
    } catch (error) {
      logger.logError('Error handling broker OAuth callback:', error);
      return redirectBrokerSync(res, req.params?.broker, req.query?.state, {
        error: 'oauth_failed',
        details: error.message || 'oauth_failed'
      });
    }
  },

  /**
   * Refresh the list of Schwab accounts available to this connection.
   */
  async getConnectionAccounts(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const connection = await BrokerConnection.findById(id, true);

      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      if (connection.brokerType !== 'schwab') {
        return res.status(400).json({
          success: false,
          error: 'Account exclusions are currently available for Schwab connections only'
        });
      }

      const { accessToken, needsReauth } = await schwabService.ensureValidToken(connection);
      if (needsReauth) {
        return res.status(409).json({
          success: false,
          error: 'Schwab authentication expired. Please reconnect your account.'
        });
      }

      const accounts = await schwabService.getAccountNumbers(accessToken);
      const accountIdentifiers = [...new Set(
        accounts.map(account => redactAccountNumber(account.accountNumber)).filter(Boolean)
      )];
      const schwabAccounts = accountIdentifiers.map(accountIdentifier => ({
        account_identifier: accountIdentifier
      }));

      await BrokerConnection.updateBrokerMetadata(id, {
        schwab_accounts: schwabAccounts
      });

      const excludedAccountIdentifiers = normalizeExcludedAccountIdentifiers(
        connection.excluded_account_identifiers
      );

      return res.json({
        success: true,
        data: {
          accounts: schwabAccounts.map(account => ({
            ...account,
            excluded: excludedAccountIdentifiers.includes(account.account_identifier)
          })),
          excluded_account_identifiers: excludedAccountIdentifiers
        }
      });
    } catch (error) {
      logger.logError('Error fetching broker connection accounts:', error);
      next(error);
    }
  },

  /**
   * Update broker connection settings
   */
  async updateConnection(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const {
        accountLabel,
        autoSyncEnabled,
        syncFrequency,
        syncTime,
        syncStartDate,
        excluded_account_identifiers: excludedAccountIdentifiers
      } = req.body;

      // Verify ownership
      const connection = await BrokerConnection.findById(id, false);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      if (
        Object.prototype.hasOwnProperty.call(req.body, 'excluded_account_identifiers') &&
        connection.brokerType !== 'schwab'
      ) {
        return res.status(400).json({
          success: false,
          error: 'Account exclusions are currently available for Schwab connections only'
        });
      }

      if (Object.prototype.hasOwnProperty.call(req.body, 'ibkr_confirmation_interval_minutes') && connection.brokerType !== 'ibkr') {
        return res.status(400).json({ success: false, error: 'Confirmation intervals are available for IBKR connections only' });
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'ibkr_trade_confirmation_query_id')) {
        if (connection.brokerType !== 'ibkr') return res.status(400).json({ success: false, error: 'Confirmation queries are available for IBKR connections only' });
        const confirmation_id = req.body.ibkr_trade_confirmation_query_id || null;
        if (confirmation_id) {
          const credentials = await BrokerConnection.findById(id, true);
          const validation = await ibkrService.validateCredentials(credentials.ibkrFlexToken, confirmation_id, 'trade_confirmation');
          if (!validation.valid) return res.status(400).json({ success: false, error: validation.message });
        }
      }

      // Update settings. syncStartDate and accountLabel may be explicitly null
      // (meaning "all time" / "clear label"), so only forward them when present.
      const updates = {};
      if (req.body.ibkr_confirmation_interval_minutes !== undefined) updates.ibkr_confirmation_interval_minutes = req.body.ibkr_confirmation_interval_minutes;
      if (Object.prototype.hasOwnProperty.call(req.body, 'ibkr_trade_confirmation_query_id')) {
        updates.ibkr_trade_confirmation_query_id = req.body.ibkr_trade_confirmation_query_id || null;
        updates.ibkr_next_confirmation_sync_at = req.body.ibkr_trade_confirmation_query_id ? new Date() : null;
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'autoSyncEnabled')) {
        updates.autoSyncEnabled = autoSyncEnabled;
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'syncFrequency')) {
        updates.syncFrequency = syncFrequency;
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'syncTime')) {
        updates.syncTime = syncTime;
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'syncStartDate')) {
        updates.syncStartDate = syncStartDate;
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'accountLabel')) {
        updates.accountLabel = accountLabel;
      }
      if (Object.keys(updates).length > 0) {
        await BrokerConnection.update(id, updates);
        if (Object.prototype.hasOwnProperty.call(updates, 'ibkr_trade_confirmation_query_id')) await BrokerConnection.updateBrokerMetadata(id, { ibkr_confirmation: {} });
      }

      if (Object.prototype.hasOwnProperty.call(req.body, 'excluded_account_identifiers')) {
        await BrokerConnection.updateBrokerMetadata(id, {
          excluded_account_identifiers: normalizeExcludedAccountIdentifiers(excludedAccountIdentifiers)
        });
      }

      // Recalculate next sync time
      if (autoSyncEnabled && syncFrequency !== 'manual') {
        const userTimezone = await getUserTimezone(userId);
        const nextSync = BrokerConnection.calculateNextSync(
          syncFrequency || connection.syncFrequency,
          syncTime || connection.syncTime,
          userTimezone
        );
        if (nextSync) {
          await BrokerConnection.update(id, { nextScheduledSync: nextSync });
        }
      }

      const finalConnection = await BrokerConnection.findById(id, false);

      res.json({
        success: true,
        data: finalConnection
      });
    } catch (error) {
      logger.logError('Error updating broker connection:', error);
      next(error);
    }
  },

  /**
   * Delete broker connection
   */
  async deleteConnection(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      // Verify ownership
      const connection = await BrokerConnection.findById(id, false);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      await BrokerConnection.delete(id);

      console.log(`[BROKER-SYNC] Connection ${id} deleted for user ${userId}`);

      res.json({
        success: true,
        message: 'Broker connection deleted successfully'
      });
    } catch (error) {
      logger.logError('Error deleting broker connection:', error);
      next(error);
    }
  },

  /**
   * Trigger manual sync
   */
  async triggerSync(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const { startDate, endDate, report_type } = req.body;

      // Verify ownership and get connection with credentials
      const connection = await BrokerConnection.findById(id, true);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      // Broker sync is a Pro feature (free users with an existing connection
      // keep syncing until the grace cutoff). Checked here so the user gets an
      // immediate 403 rather than a silently-failed background sync.
      const access = await TierService.canSyncBrokerConnection(userId, req.headers?.host);
      if (!access.allowed) {
        return sendProRequired(res, access);
      }

      // Check connection status
      if (connection.connectionStatus !== 'active') {
        return res.status(400).json({
          success: false,
          error: `Cannot sync: connection status is ${connection.connectionStatus}`
        });
      }

      if (report_type && connection.brokerType !== 'ibkr') return res.status(400).json({ success: false, error: 'Report selection is available for IBKR only' });
      if (report_type === 'trade_confirmation' && !connection.ibkr_trade_confirmation_query_id) return res.status(400).json({ success: false, error: 'Add a Trade Confirmation Query ID first' });
      console.log(`[BROKER-SYNC] Starting manual sync for connection ${id}`);

      // Use the broker sync service orchestrator which handles both IBKR and Schwab
      // Start sync in background
      process.nextTick(async () => {
        try {
          const result = await brokerSyncService.syncConnection(id, {
            syncType: 'manual',
            startDate,
            endDate,
            report_type
          });

          console.log(`[BROKER-SYNC] Sync completed for connection ${id}: ${result.imported || 0} imported`);
        } catch (error) {
          console.error('[BROKER-SYNC] Sync failed for connection %s:', id, error.message);
          // Error handling is done in the service layer
        }
      });

      res.status(202).json({
        success: true,
        message: 'Sync started'
      });
    } catch (error) {
      logger.logError('Error triggering sync:', error);
      next(error);
    }
  },

  /**
   * Get sync logs for a connection
   */
  async getSyncLogs(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const { limit = 20 } = req.query;

      // Verify ownership
      const connection = await BrokerConnection.findById(id, false);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      if (req.query.group_date || req.query.group_by === 'day') {
        const options = parse_history_options(req.query);
        if (options.error) return res.status(400).json({ success: false, error: options.error });
        const timezone = await getUserTimezone(userId);
        const history = req.query.group_date
          ? await require('../services/brokerSync/syncHistory').getDay(userId, { ...options, timezone, connection_id: id, local_date: req.query.group_date })
          : await require('../services/brokerSync/syncHistory').getHistory(userId, { ...options, timezone, connection_id: id });
        return res.json({ success: true, ...history });
      }
      const logs = await BrokerConnection.getSyncLogs(id, parseInt(limit));

      res.json({
        success: true,
        data: logs
      });
    } catch (error) {
      logger.logError('Error fetching sync logs:', error);
      next(error);
    }
  },

  /**
   * Get all sync logs for user
   */
  async getAllSyncLogs(req, res, next) {
    try {
      const userId = req.user.id;
      const { limit = 50 } = req.query;

      if (req.query.group_by === 'day') {
        const options = parse_history_options(req.query);
        if (options.error) return res.status(400).json({ success: false, error: options.error });
        const timezone = await getUserTimezone(userId);
        const history = await require('../services/brokerSync/syncHistory').getHistory(userId, { ...options, timezone });
        return res.json({ success: true, ...history });
      }
      const logs = await BrokerConnection.getSyncLogsByUser(userId, parseInt(limit));

      res.json({
        success: true,
        data: logs
      });
    } catch (error) {
      logger.logError('Error fetching all sync logs:', error);
      next(error);
    }
  },

  /**
   * Test broker connection
   */
  async testConnection(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      // Get connection with credentials
      const connection = await BrokerConnection.findById(id, true);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      let testResult;

      if (connection.brokerType === 'ibkr') {
        testResult = await ibkrService.validateCredentials(
          connection.ibkrFlexToken,
          connection.ibkrFlexQueryId
        );
      } else if (connection.brokerType === 'schwab') {
        // Test Schwab connection by checking token validity
        const { accessToken, needsReauth } = await schwabService.ensureValidToken(connection);
        if (needsReauth) {
          testResult = { valid: false, message: 'Schwab authentication expired. Please re-connect your account.' };
        } else {
          // Try to fetch accounts to verify token works
          try {
            await schwabService.getAccounts(accessToken);
            testResult = { valid: true, message: 'Schwab connection is valid' };
          } catch (error) {
            testResult = { valid: false, message: `Schwab connection test failed: ${error.message}` };
          }
        }
      } else if (connection.brokerType === 'oanda') {
        testResult = await oanda_service.validate_connection(connection);
      } else if (connection.brokerType === 'trading212') {
        testResult = await trading212Service.validateCredentials(
          connection.trading212ApiKey,
          connection.trading212ApiSecret,
          connection.brokerEnvironment || 'live'
        );
      } else if (credentialBrokers.isCredentialBroker(connection.brokerType)) {
        const provider = credentialBrokers.getProvider(connection.brokerType);
        if (!provider) {
          testResult = { valid: false, message: 'This broker integration is not available on this server' };
        } else if (!connection.apiCredentials) {
          testResult = { valid: false, message: 'Stored credentials could not be read. Please reconnect.' };
        } else {
          // A single TradeZero account can be selected implicitly at setup.
          // Recheck the same account even if the key later sees others.
          const credentials = connection.brokerType === 'tradezero' && connection.externalAccountId
            ? { ...connection.apiCredentials, accountId: connection.externalAccountId }
            : connection.apiCredentials;
          testResult = await provider.validateCredentials(credentials, connection.brokerEnvironment || 'live');
          if (testResult?.valid && testResult.credentials) {
            await BrokerConnection.updateApiCredentials(connection.id, testResult.credentials);
          }
        }
      } else if (OAUTH_BROKER_SERVICES[connection.brokerType]) {
        const service = OAUTH_BROKER_SERVICES[connection.brokerType];
        const { accessToken, needsReauth } = await service.ensureValidToken(connection);
        if (needsReauth) {
          testResult = { valid: false, message: `${service.config.displayName} authentication expired. Please reconnect.` };
        } else {
          testResult = { valid: true, message: `${service.config.displayName} connection is valid` };
        }
      }

      if (testResult.valid && connection.brokerType === 'ibkr' && connection.ibkr_trade_confirmation_query_id) {
        const confirmation = await ibkrService.validateCredentials(connection.ibkrFlexToken, connection.ibkr_trade_confirmation_query_id, 'trade_confirmation');
        if (!confirmation.valid) {
          await BrokerConnection.updateConfirmationSync(id, { error: Object.assign(new Error(confirmation.message), { errorCode: confirmation.errorCode, transient: confirmation.transient }) });
          return res.json({ success: false, message: `Activity query is valid. Trade Confirmation query: ${confirmation.message}`, warnings: confirmation.warnings || [] });
        }
        testResult.warnings = [...(testResult.warnings || []), ...(confirmation.warnings || [])];
        await BrokerConnection.updateBrokerMetadata(id, { ibkr_confirmation: {} });
      }
      if (testResult.valid) {
        await BrokerConnection.updateStatus(id, 'active', 'Connection test successful', true);
      } else {
        await BrokerConnection.updateStatus(id, 'error', testResult.message);
      }

      res.json({
        success: testResult.valid,
        message: testResult.message,
        warnings: testResult.warnings || []
      });
    } catch (error) {
      logger.logError('Error testing connection:', error);
      next(error);
    }
  },

  /**
   * Get sync status for a specific sync
   */
  async getSyncStatus(req, res, next) {
    try {
      const userId = req.user.id;
      const { syncId } = req.params;

      // Get the sync log
      const logs = await BrokerConnection.getSyncLogsByUser(userId, 100);
      const log = logs.find(l => l.id === syncId);

      if (!log) {
        return res.status(404).json({
          success: false,
          error: 'Sync log not found'
        });
      }

      res.json({
        success: true,
        data: log
      });
    } catch (error) {
      logger.logError('Error fetching sync status:', error);
      next(error);
    }
  },

  /**
   * Delete all trades from a specific broker connection (only synced trades, not manual imports)
   */
  async deleteBrokerTrades(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      // Verify ownership
      const connection = await BrokerConnection.findById(id, false);
      if (!connection || connection.userId !== userId) {
        return res.status(404).json({
          success: false,
          error: 'Broker connection not found'
        });
      }

      // Delete trades synced from this specific broker connection. IBKR legacy
      // sync rows can be missing broker_connection_id, so fall back by broker.
      const db = require('../config/database');
      const { deletedCount, legacyDeletedCount } = await db.withTransaction(async client => {
        const current = await client.query(
          'SELECT id FROM trades WHERE user_id = $1 AND broker_connection_id = $2',
          [userId, id]
        );
        // Deleting every trade of a connection is a reset: only IBKR keeps
        // its exclusions across one, so a Schwab re-sync imports everything.
        await BrokerTradeExclusions.recordDeleted(client, userId, current.rows.map(row => row.id), { brokerTypes: ['ibkr'] });
        const result = await client.query(
          'DELETE FROM trades WHERE user_id = $1 AND broker_connection_id = $2 RETURNING id',
          [userId, id]
        );
        let legacyCount = 0;
        if (String(connection.brokerType).toLowerCase() === 'ibkr') {
          const legacy = await client.query(
            `SELECT id FROM trades WHERE user_id = $1
              AND broker_connection_id IS NULL AND LOWER(broker) = LOWER($2)
              AND import_id IS NULL`, [userId, connection.brokerType]
          );
          await BrokerTradeExclusions.recordDeleted(client, userId, legacy.rows.map(row => row.id), { brokerTypes: ['ibkr'] });
          const deletedLegacy = await client.query(
            `DELETE FROM trades WHERE user_id = $1
              AND broker_connection_id IS NULL AND LOWER(broker) = LOWER($2)
              AND import_id IS NULL RETURNING id`, [userId, connection.brokerType]
          );
          legacyCount = deletedLegacy.rowCount;
        }
        return { deletedCount: result.rowCount + legacyCount, legacyDeletedCount: legacyCount };
      });
      console.log(`[BROKER-SYNC] Deleted ${deletedCount} synced trades for connection ${id} (user ${userId}); legacy=${legacyDeletedCount}`);

      if (deletedCount > 0) {
        await OptionStrategyGroupingService.rebuildUserGroupsSafe(userId, 'broker trade deletion');
        console.log(`[BROKER-SYNC] Invalidating analytics cache for user ${userId}`);
        await AnalyticsCache.invalidate(userId);
      }

      res.json({
        success: true,
        message: `Deleted ${deletedCount} synced trades from ${connection.brokerType}`,
        deletedCount,
        legacyDeletedCount
      });
    } catch (error) {
      logger.logError('Error deleting broker trades:', error);
      next(error);
    }
  },

  async listExcludedTrades(req, res, next) {
    try {
      const exclusions = await BrokerTradeExclusions.list(req.user.id);
      res.json({ exclusions: exclusions.map(({ executions, ...entry }) => entry) });
    } catch (error) { next(error); }
  },

  async restoreExcludedTrade(req, res, next) {
    try {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
        return res.status(400).json({ error: 'Invalid excluded trade ID' });
      }
      if (!await BrokerTradeExclusions.restore(req.user.id, req.params.id)) {
        return res.status(404).json({ error: 'Excluded trade not found' });
      }
      res.json({ success: true });
    } catch (error) { next(error); }
  }
};

module.exports = brokerSyncController;
