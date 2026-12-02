/**
 * Export sync orchestration: OAuth connect/callback, disconnect (with token
 * revocation), status, and the locked sync run shared by the scheduler,
 * "Sync now" and debounced trade events.
 */

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../utils/logger');
const TierService = require('../tierService');
const { getUserTimezone } = require('../../utils/timezone');
const config = require('./config');
const store = require('./store');
const { ExportSyncError, httpStatus, describeError } = require('./http');
const { mapTradeToRecord } = require('./tradeRecords');
const googleClient = require('./googleSheetsClient');
const googleSync = require('./googleSheetsSync');
const notionClient = require('./notionClient');
const notionSync = require('./notionSync');

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const RUN_TIME_BUDGET_MS = 8 * 60 * 1000;
const LOG_PREFIX = '[EXPORT-SYNC]';

const OAUTH_CLIENTS = {
  google_sheets: googleClient,
  notion: notionClient
};

function assertProvider(provider) {
  if (!config.PROVIDERS[provider] || !config.isProviderConfigured(provider)) {
    throw new ExportSyncError('not_configured', 'This integration is not available on this server');
  }
}

async function isPro(userId) {
  const pro = await TierService.filterProUserIds([userId]);
  return pro.includes(String(userId));
}

function publicConnection(connection) {
  if (!connection) return { connected: false };
  return {
    connected: true,
    status: connection.status,
    targetUrl: connection.targetUrl || null,
    accountLabel: connection.accountLabel || null,
    lastSyncAt: connection.lastSyncAt || null,
    lastSyncStatus: connection.lastSyncStatus || null,
    lastSyncError: connection.lastSyncError || null,
    lastSyncCount: connection.lastSyncCount ?? null,
    syncing: Boolean(connection.syncLockUntil && new Date(connection.syncLockUntil).getTime() > Date.now())
  };
}

async function getStatus(userId) {
  const enabledProviders = config.configuredProviders();
  if (!enabledProviders.length) return { enabled: false };
  const connections = await store.findByUser(userId);
  const providers = {};
  for (const provider of config.PROVIDER_IDS) {
    const enabled = enabledProviders.includes(provider);
    providers[provider] = enabled
      ? { enabled: true, ...publicConnection(connections.find(c => c.provider === provider)) }
      : { enabled: false };
  }
  return { enabled: true, providers };
}

/** Persist a random state bound to the user (same table as broker OAuth). */
async function startConnect(userId, provider) {
  assertProvider(provider);
  const stateToken = crypto.randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO oauth_pending_states (state_token, user_id, provider, expires_at, context)
     VALUES ($1, $2, $3, $4, $5)`,
    [stateToken, userId, config.PROVIDERS[provider].stateProvider, new Date(Date.now() + OAUTH_STATE_TTL_MS), JSON.stringify({ platform: 'web' })]
  );
  return { authUrl: OAUTH_CLIENTS[provider].getAuthorizationUrl(stateToken) };
}

/** Consume the state atomically; returns the initiating userId or null. */
async function consumeState(provider, stateToken) {
  if (!stateToken || typeof stateToken !== 'string' || stateToken.length > 128) return null;
  const result = await db.query(
    `UPDATE oauth_pending_states
        SET consumed_at = NOW()
      WHERE state_token = $1
        AND provider = $2
        AND consumed_at IS NULL
        AND expires_at > NOW()
      RETURNING user_id`,
    [stateToken, config.PROVIDERS[provider].stateProvider]
  );
  return result.rows[0]?.user_id || null;
}

/**
 * Token-injecting wrapper for one connection. Refreshes ahead of expiry
 * (Google) and once on a 401 (both). Must only be used while holding the
 * connection lock, because Notion rotates refresh tokens, and only one caller
 * may exist per lock hold: a second caller built from the same connection
 * object would still hold the tokens the first one already rotated away.
 * Refreshed tokens are written only while the lease is still ours.
 */
function createCaller(connection) {
  const provider = connection.provider;
  const oauthClient = OAUTH_CLIENTS[provider];
  let accessToken = store.getAccessToken(connection);
  let refreshToken = store.getRefreshToken(connection);
  let expiresAt = connection.tokenExpiresAt ? new Date(connection.tokenExpiresAt) : null;

  async function refresh() {
    if (!refreshToken) {
      throw new ExportSyncError('reauth_required', `${config.PROVIDERS[provider].displayName} access expired. Reconnect to keep syncing.`);
    }
    const tokens = await oauthClient.refreshAccessToken(refreshToken);
    accessToken = tokens.accessToken;
    refreshToken = tokens.refreshToken || refreshToken;
    expiresAt = tokens.expiresAt || null;
    await store.updateTokens(connection.id, { accessToken, refreshToken: tokens.refreshToken, expiresAt }, connection.lockToken || null);
  }

  return async function call(fn) {
    if (expiresAt && expiresAt.getTime() - Date.now() < TOKEN_REFRESH_BUFFER_MS) {
      await refresh();
    }
    try {
      return await fn(accessToken);
    } catch (error) {
      if (httpStatus(error) !== 401) throw error;
      await refresh();
      try {
        return await fn(accessToken);
      } catch (retryError) {
        if (httpStatus(retryError) === 401) {
          throw new ExportSyncError('reauth_required', `${config.PROVIDERS[provider].displayName} access was revoked. Reconnect to keep syncing.`);
        }
        throw retryError;
      }
    }
  };
}

async function withLock(connectionId, fn) {
  const connection = await store.claimLock(connectionId);
  if (!connection) return { skipped: true, reason: 'locked' };
  try {
    return await fn(connection);
  } finally {
    await store.releaseLock(connectionId, connection.lockToken).catch(error => {
      logger.logError(`${LOG_PREFIX} Failed to release lock: ${describeError(error)}`);
    });
  }
}

/**
 * Provision the spreadsheet / database for a freshly authorized connection.
 * Pass the lock holder's `call` (and Notion `api`) when one already exists.
 */
async function provisionTarget(connection, { parentPageId, call = createCaller(connection), api } = {}) {
  if (connection.provider === 'google_sheets') {
    const target = await googleSync.provision(call);
    await store.setTarget(connection.id, { ...target, status: 'active' }, connection.lockToken || null);
    return target;
  }
  const notionApi = api || notionClient.createApi();
  let pageId = parentPageId;
  if (!pageId) {
    const pages = await notionSync.listCandidatePages(call, notionApi);
    if (pages.length !== 1) {
      await store.setStatus(connection.id, 'needs_setup', null, connection.lockToken || null);
      return null;
    }
    pageId = pages[0].id;
  }
  const target = await notionSync.provision(call, notionApi, pageId);
  await store.setTarget(connection.id, { ...target, status: 'active' }, connection.lockToken || null);
  return target;
}

// Notion page ids arrive hyphenated or not, in either case.
function normalizeNotionId(id) {
  return String(id || '').replace(/-/g, '').toLowerCase();
}

/** Record a revoked/expired grant found outside runSync, then rethrow. */
async function markReauthOnError(connection, error) {
  if (error instanceof ExportSyncError && error.code === 'reauth_required') {
    await store.setStatus(connection.id, 'reauth_required', null, connection.lockToken || null).catch(statusError => {
      logger.logError(`${LOG_PREFIX} Failed to record reauth_required: ${describeError(statusError)}`);
    });
  }
  throw error;
}

/**
 * OAuth callback. Always resolves to a redirect URL for /integrations.
 */
async function handleCallback(provider, { code, state, error: oauthError }) {
  const redirect = params => config.buildIntegrationsRedirect({ provider, ...params });
  if (!config.PROVIDERS[provider] || !config.isProviderConfigured(provider)) {
    return redirect({ error: 'not_configured' });
  }
  if (oauthError) {
    // Consume the state anyway so it cannot be replayed.
    await consumeState(provider, state).catch(() => null);
    return redirect({ error: oauthError === 'access_denied' ? 'access_denied' : 'oauth_failed' });
  }
  if (!code || !state) return redirect({ error: 'missing_params' });

  const userId = await consumeState(provider, state);
  if (!userId) return redirect({ error: 'invalid_state' });

  // The connect endpoint is Pro-gated; re-check in case the tier changed mid-flow.
  if (!(await isPro(userId))) return redirect({ error: 'pro_required' });

  let connection;
  let preserveTarget = false;
  try {
    const tokens = await OAUTH_CLIENTS[provider].exchangeCode(String(code));
    const previous = await store.findByUserAndProvider(userId, provider);
    // Re-authorizing an expired/revoked connection keeps its spreadsheet or
    // database (and what was already written). A broken target is replaced.
    // Notion also requires the same workspace.
    preserveTarget = Boolean(
      previous?.targetId &&
      previous.status === 'reauth_required' &&
      (provider !== 'notion' || (previous.externalWorkspaceId && previous.externalWorkspaceId === tokens.workspaceId))
    );
    connection = await store.saveOAuthConnection(userId, provider, {
      preserveTarget,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes || [],
      accountLabel: tokens.workspaceName || null,
      externalWorkspaceId: tokens.workspaceId || null,
      // A new target is only 'active' once provisioning stores it (setTarget),
      // so an interrupted setup shows Reconnect instead of a dead "Sync now".
      status: preserveTarget ? 'active' : 'needs_setup'
    });
    if (previous) {
      logger.info(`${LOG_PREFIX} Replaced ${provider} connection for user ${userId}`);
    }
  } catch (error) {
    logger.logError(`${LOG_PREFIX} ${provider} token exchange failed: ${describeError(error)}`);
    return redirect({ error: error?.code === 'scope_denied' ? 'scope_denied' : 'oauth_failed' });
  }

  if (preserveTarget) {
    queueSync(connection.id, 'reconnect');
    return redirect({ connected: provider });
  }

  try {
    const result = await withLock(connection.id, locked => provisionTarget(locked));
    if (result?.skipped) {
      // Another run holds the new connection's lease; it stays needs_setup.
      logger.logError(`${LOG_PREFIX} ${provider} provisioning skipped: connection is locked`);
      return redirect({ error: 'setup_failed' });
    }
    if (result === null) return redirect({ connected: provider, setup: 'choose_page' });
  } catch (error) {
    logger.logError(`${LOG_PREFIX} ${provider} provisioning failed: ${describeError(error)}`);
    // A lost lease means a newer connect replaced this one; leave it alone.
    if (!(error instanceof store.LockLostError)) {
      await store.setStatus(connection.id, 'broken', describeError(error)).catch(() => {});
    }
    return redirect({ error: 'setup_failed' });
  }

  queueSync(connection.id, 'connect');
  return redirect({ connected: provider });
}

async function listNotionPages(userId) {
  assertProvider('notion');
  const connection = await store.findByUserAndProvider(userId, 'notion');
  if (!connection) throw new ExportSyncError('not_connected', 'Notion is not connected');
  const result = await withLock(connection.id, locked =>
    notionSync.listCandidatePages(createCaller(locked), notionClient.createApi())
      .catch(error => markReauthOnError(locked, error)));
  if (result?.skipped) throw new ExportSyncError('busy', 'A sync is in progress. Try again in a moment.');
  return result;
}

// Setup only creates the first database of a connection. A connection that
// already has one (even a broken or expired one) must reconnect, which
// clears the target and its page mappings; provisioning over it would keep
// mappings that point into the old database.
function assertNotionSetupAllowed(connection) {
  if (!connection.targetId) return;
  if (connection.status === 'active') {
    throw new ExportSyncError('already_setup', 'The Notion database already exists');
  }
  throw new ExportSyncError('not_active', 'Reconnect Notion to create a new database');
}

async function setupNotion(userId, pageId) {
  assertProvider('notion');
  const connection = await store.findByUserAndProvider(userId, 'notion');
  if (!connection) throw new ExportSyncError('not_connected', 'Notion is not connected');
  assertNotionSetupAllowed(connection);
  const result = await withLock(connection.id, async locked => {
    // Re-check under the lock: a concurrent setup may have just finished.
    assertNotionSetupAllowed(locked);
    // One caller for the whole hold, so a refresh during the page listing
    // (Notion rotates the refresh token) is seen by the provisioning calls.
    const call = createCaller(locked);
    const api = notionClient.createApi();
    try {
      // Only pages shared with the integration are accepted.
      const pages = await notionSync.listCandidatePages(call, api);
      const page = pages.find(candidate => normalizeNotionId(candidate.id) === normalizeNotionId(pageId));
      if (!page) {
        throw new ExportSyncError('invalid_page', 'Choose one of the pages you shared with TradeTally');
      }
      return await provisionTarget(locked, { parentPageId: page.id, call, api });
    } catch (error) {
      return markReauthOnError(locked, error);
    }
  });
  if (result?.skipped) throw new ExportSyncError('busy', 'A sync is in progress. Try again in a moment.');
  queueSync(connection.id, 'setup');
  return result;
}

async function disconnect(userId, provider) {
  if (!config.PROVIDERS[provider]) throw new ExportSyncError('not_configured', 'Unknown integration');
  const connection = await store.findByUserAndProvider(userId, provider);
  if (!connection) return { disconnected: false };

  // Revoke at the provider first (best effort): the user asked us to forget
  // access, so a provider outage must not keep the tokens stored here.
  if (config.isProviderConfigured(provider)) {
    try {
      const token = provider === 'google_sheets'
        ? (store.getRefreshToken(connection) || store.getAccessToken(connection))
        : store.getAccessToken(connection);
      await OAUTH_CLIENTS[provider].revokeToken(token);
    } catch (error) {
      logger.logError(`${LOG_PREFIX} ${provider} token revoke failed: ${describeError(error)}`);
    }
  }
  await store.deleteConnection(connection.id, userId);
  return { disconnected: true };
}

async function saveNotionProgress(connectionId, { items = [], removedTradeIds = [] }, lockToken = null) {
  await store.upsertItems(connectionId, items, lockToken);
  await store.deleteItems(connectionId, removedTradeIds, lockToken);
}

/**
 * One locked sync run. Loops batches until there is no backlog or the time
 * budget is spent; a leftover backlog is recorded as 'partial' so the
 * scheduler picks it up on its next tick.
 */
async function runSync(connectionId, { reason = 'scheduled' } = {}) {
  return withLock(connectionId, async connection => {
    if (connection.status !== 'active' || !connection.targetId) {
      return { skipped: true, reason: connection.status };
    }
    if (!config.isProviderConfigured(connection.provider)) {
      return { skipped: true, reason: 'not_configured' };
    }

    const call = createCaller(connection);
    const isGoogle = connection.provider === 'google_sheets';
    const api = isGoogle ? null : notionClient.createApi();
    const recordLimit = isGoogle ? googleSync.MAX_RECORDS_PER_BATCH : notionSync.MAX_RECORDS_PER_BATCH;
    const removalLimit = isGoogle ? googleSync.MAX_REMOVALS_PER_BATCH : notionSync.MAX_REMOVALS_PER_BATCH;
    const timezone = await getUserTimezone(connection.userId);
    const lockToken = connection.lockToken || null;
    const startedAt = Date.now();
    let written = 0;
    let removedCount = 0;
    let backlog = false;
    const rejected = [];

    try {
      for (let batch = 0; ; batch++) {
        // Keep the lease ahead of long runs; stop if it was taken over.
        if (batch > 0 && lockToken) await store.renewLock(connection.id, lockToken);
        const removedRows = await store.findRemovedItems(connection.id, connection.userId, removalLimit);
        const tradeRows = await store.findChangedTrades(connection.id, connection.userId, recordLimit);
        if (!removedRows.length && !tradeRows.length) break;

        const records = tradeRows.map(row => ({
          ...mapTradeToRecord(row, { timezone }),
          externalId: row.external_id || null
        }));
        const removed = removedRows.map(row => ({ tradeId: String(row.trade_id), externalId: row.external_id || null }));

        if (isGoogle) {
          await googleSync.syncBatch({ call, connection, records, removedTradeIds: removed.map(entry => entry.tradeId) });
          await store.upsertItems(connection.id, records.map(record => ({ tradeId: record.tradeId, externalId: null, sourceVersion: record.sourceVersion })), lockToken);
          await store.deleteItems(connection.id, removed.map(entry => entry.tradeId), lockToken);
          written += records.length;
          removedCount += removed.length;
        } else {
          let result;
          try {
            result = await notionSync.syncBatch({ call, api, connection, records, removed });
          } catch (error) {
            // Keep what was written before the failure.
            if (error?.partial) await saveNotionProgress(connection.id, error.partial, lockToken);
            throw error;
          }
          await saveNotionProgress(connection.id, result, lockToken);
          written += result.items.length - result.rejected.length;
          removedCount += result.removedTradeIds.length;
          rejected.push(...result.rejected);
        }

        const full = tradeRows.length >= recordLimit || removedRows.length >= removalLimit;
        if (!full) break;
        if (Date.now() - startedAt > RUN_TIME_BUDGET_MS) {
          backlog = true;
          break;
        }
      }

      const rejectedNote = rejected.length
        ? `${rejected.length} trade${rejected.length === 1 ? ' was' : 's were'} rejected by ${config.PROVIDERS[connection.provider].displayName} and will be retried when edited: ${rejected[0].message}`.slice(0, 300)
        : null;
      await store.recordSyncResult(connection.id, {
        syncStatus: backlog ? 'partial' : 'success',
        error: rejectedNote,
        count: written + removedCount
      }, lockToken);
      if (written || removedCount) {
        logger.info(`${LOG_PREFIX} ${connection.provider} sync (${reason}) for user ${connection.userId}: ${written} written, ${removedCount} removed${backlog ? ', backlog remains' : ''}`);
      }
      return { written, removed: removedCount, backlog };
    } catch (error) {
      if (error instanceof store.LockLostError) {
        // A reconnect or a newer run owns the connection now; write nothing.
        logger.logError(`${LOG_PREFIX} ${connection.provider} sync (${reason}) for user ${connection.userId} stopped: lease lost`);
        return { error: error.message, code: error.code, written, removed: removedCount };
      }
      const message = describeError(error);
      try {
        if (error instanceof ExportSyncError && error.code === 'reauth_required') {
          await store.setStatus(connection.id, 'reauth_required', null, lockToken);
        } else if (error instanceof ExportSyncError && ['target_missing', 'layout_changed'].includes(error.code)) {
          await store.setStatus(connection.id, 'broken', null, lockToken);
        }
        await store.recordSyncResult(connection.id, { syncStatus: 'error', error: message, count: written + removedCount }, lockToken);
      } catch (recordError) {
        if (!(recordError instanceof store.LockLostError)) throw recordError;
      }
      logger.logError(`${LOG_PREFIX} ${connection.provider} sync (${reason}) failed for user ${connection.userId}: ${message}`);
      return { error: message, code: error?.code || null, written, removed: removedCount };
    }
  });
}

/** Fire-and-forget run; failures are recorded on the connection. */
function queueSync(connectionId, reason) {
  setImmediate(() => {
    runSync(connectionId, { reason }).catch(error => {
      logger.logError(`${LOG_PREFIX} Background sync crashed: ${describeError(error)}`);
    });
  });
}

async function requestSync(userId, provider) {
  assertProvider(provider);
  const connection = await store.findByUserAndProvider(userId, provider);
  if (!connection) throw new ExportSyncError('not_connected', 'Not connected');
  if (connection.status !== 'active' || !connection.targetId) {
    throw new ExportSyncError('not_active', 'Reconnect this integration before syncing');
  }
  queueSync(connection.id, 'manual');
  return { queued: true };
}

module.exports = {
  OAUTH_STATE_TTL_MS,
  getStatus,
  startConnect,
  consumeState,
  handleCallback,
  listNotionPages,
  setupNotion,
  disconnect,
  runSync,
  requestSync,
  queueSync,
  createCaller,
  isPro
};
