/**
 * Wearable health data syncs (Oura, WHOOP).
 *
 * OAuth state reuses oauth_pending_states (migration 174) with namespaced
 * providers (wearable_oura, wearable_whoop): a 256-bit random token bound to
 * the initiating user server-side, consumed atomically on callback, expiring
 * after 10 minutes. The Oura PKCE verifier travels in the state row's context,
 * encrypted.
 *
 * Synced points are written to health_data with source = provider (see
 * services/healthDataService.js for the cross-source rule) and then the same
 * trade correlation the mobile app triggers through
 * POST /api/health/correlate-trades runs for the user.
 */
const crypto = require('crypto');
const db = require('../../config/database');
const encryptionService = require('../brokerSync/encryptionService');
const healthDataService = require('../healthDataService');
const TierService = require('../tierService');
const connections = require('./wearableConnections');
const config = require('./config');
const { WearableApiError, addDays } = require('./http');
const ouraClient = require('./ouraClient');
const whoopClient = require('./whoopClient');

const CLIENTS = { oura: ouraClient, whoop: whoopClient };
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const BACKFILL_DAYS = 30;
// Scores (sleep, readiness, recovery) can land a day or two late, so each
// incremental run re-reads a few trailing days.
const INCREMENTAL_OVERLAP_DAYS = 3;

class WearableError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'WearableError';
    this.code = code;
    this.status = status;
  }
}

function stateProvider(provider) {
  return `wearable_${provider}`;
}

function getClient(provider) {
  if (!config.isProviderConfigured(provider)) {
    throw new WearableError('provider_unavailable', 'This wearable is not available on this server', 404);
  }
  return CLIENTS[provider];
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

// Raised when another run (or a reconnect) took over this run's lease.
class LeaseLostError extends Error {
  constructor() {
    super('Sync lease lost');
    this.name = 'LeaseLostError';
  }
}

function frontendIntegrationsUrl(params) {
  const base = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const query = new URLSearchParams(params).toString();
  return `${base}/integrations${query ? `?${query}` : ''}`;
}

/**
 * Begin the OAuth flow for a user. Returns the provider authorize URL.
 */
async function startAuthorization(userId, provider) {
  const client = getClient(provider);
  const creds = config.getProviderCredentials(provider);
  const state = crypto.randomBytes(32).toString('hex');
  const context = {};
  let codeChallenge = null;

  if (client.usesPkce) {
    const pair = client.createPkcePair();
    codeChallenge = pair.codeChallenge;
    context.codeVerifier = encryptionService.encrypt(pair.codeVerifier);
  }

  await db.query(
    `INSERT INTO oauth_pending_states (state_token, user_id, provider, expires_at, context)
     VALUES ($1, $2, $3, $4, $5)`,
    [state, userId, stateProvider(provider), new Date(Date.now() + OAUTH_STATE_TTL_MS), JSON.stringify(context)]
  );

  return client.buildAuthorizeUrl({
    clientId: creds.clientId,
    redirectUri: creds.redirectUri,
    state,
    codeChallenge
  });
}

/**
 * Finish the OAuth flow from the provider callback query. Always resolves to
 * the frontend URL to redirect to; never throws.
 *
 * @returns {Promise<{redirectUrl:string, userId?:string, connectionId?:string}>}
 */
async function completeAuthorization(provider, query = {}) {
  const fail = (code) => ({ redirectUrl: frontendIntegrationsUrl({ wearable_error: code, provider }) });

  if (!config.isProviderConfigured(provider)) return fail('provider_unavailable');

  const { code, state, error } = query;
  if (typeof state !== 'string' || state.length < 16 || state.length > 256) return fail('invalid_state');

  // Consume the state first so it cannot be replayed, even on a denied grant.
  const stateResult = await db.query(
    `UPDATE oauth_pending_states
        SET consumed_at = NOW()
      WHERE state_token = $1
        AND provider = $2
        AND consumed_at IS NULL
        AND expires_at > NOW()
      RETURNING user_id, context`,
    [state, stateProvider(provider)]
  );
  if (stateResult.rows.length === 0) return fail('invalid_state');

  if (error) return fail('access_denied');
  if (typeof code !== 'string' || !code) return fail('missing_code');

  const userId = stateResult.rows[0].user_id;
  let context = stateResult.rows[0].context || {};
  if (typeof context === 'string') {
    try { context = JSON.parse(context); } catch { context = {}; }
  }

  // Re-check the tier: the callback is unauthenticated and the user's plan
  // may have changed since the flow started.
  if (!(await TierService.isProUser(userId))) return fail('pro_required');

  const client = CLIENTS[provider];
  const creds = config.getProviderCredentials(provider);
  let tokens;
  try {
    tokens = await client.exchangeCode({
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      redirectUri: creds.redirectUri,
      code,
      codeVerifier: context.codeVerifier ? encryptionService.decrypt(context.codeVerifier) : undefined
    });
  } catch (exchangeError) {
    console.warn(`[WEARABLES] ${client.name} code exchange failed: ${exchangeError.message}`);
    return fail('token_exchange_failed');
  }

  const connection = await connections.saveTokens(userId, provider, tokens);
  console.log(`[WEARABLES] ${client.name} connected for user ${userId}`);

  return {
    redirectUrl: frontendIntegrationsUrl({ connected: provider }),
    userId,
    connectionId: connection.id
  };
}

/**
 * Sync one connection. Backfills 30 days the first time, then re-reads from
 * a few days before the last synced day. Holds a lease so concurrent callers
 * (daily job, sync now, connect backfill) never refresh the same rotating
 * token at once.
 *
 * @returns {Promise<{status:'success'|'busy'|'reauth_required'|'error', inserted?, updated?, skipped?, correlatedTrades?}>}
 */
async function syncConnection(connectionId) {
  const conn = await connections.claimSyncLease(connectionId);
  if (!conn) return { status: 'busy' };

  const provider = conn.provider;
  const client = CLIENTS[provider];
  const lockToken = conn.sync_lock_token || null;
  if (!client || !config.isProviderConfigured(provider)) {
    await connections.recordSyncFailure(conn.id, 'error', 'Provider is not configured', { lockToken });
    return { status: 'error' };
  }
  const creds = config.getProviderCredentials(provider);
  const refreshFn = (refreshToken) => client.refreshAccessToken({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    refreshToken
  });

  const syncedThrough = todayUtc();
  // Provider days are the user's local calendar days (Oura `day`, WHOOP wake
  // date in the sleep's offset). East of UTC the local date is already
  // tomorrow's UTC date in the morning, so read and keep one day past the UTC
  // date (UTC+14 is the furthest ahead), or this morning's sleep would wait
  // until UTC midnight.
  const endDate = addDays(syncedThrough, 1);
  const backfillStart = addDays(syncedThrough, -BACKFILL_DAYS);
  let startDate = backfillStart;
  if (conn.last_synced_through) {
    const last = healthDataService.getDateKey(conn.last_synced_through);
    const incremental = addDays(last, -INCREMENTAL_OVERLAP_DAYS);
    if (incremental > startDate) startDate = incremental;
  }

  let reauth = false;
  // A 401 forces at most one refresh per run. Both providers rotate the
  // refresh token on every refresh (WHOOP also invalidates the access
  // token), so a collection the grant does not cover must not trigger a
  // rotation on every request; once the token is known fresh, a 401 is about
  // that collection, not the token.
  let forcedRefresh = false;
  const getToken = async (force) => {
    const token = await connections.getFreshAccessToken(conn.id, refreshFn, { force, lockToken });
    if (token.lockLost) throw new LeaseLostError();
    if (token.reauthRequired) { reauth = true; throw new WearableError('reauth_required', 'Reconnect required', 409); }
    return token.accessToken;
  };
  const withToken = async (fn) => {
    const accessToken = await getToken(false);
    try {
      return await fn(accessToken);
    } catch (error) {
      if (!(error instanceof WearableApiError) || error.status !== 401 || forcedRefresh) throw error;
      forcedRefresh = true;
      return fn(await getToken(true));
    }
  };

  try {
    const raw = await client.fetchRaw(withToken, { startDate, endDate });
    const points = client.mapToHealthPoints(raw, { startDate, endDate });

    const summary = await db.withTransaction(async (dbClient) => {
      // A run that lost its lease while waiting on the provider must not
      // overwrite what the newer run wrote (both write source = provider).
      if (lockToken && !(await connections.holdsLease(dbClient, conn.id, lockToken))) {
        throw new LeaseLostError();
      }
      return healthDataService.upsertSourcedHealthData(dbClient, conn.user_id, points, provider);
    });

    let correlatedTrades = null;
    if (summary.inserted + summary.updated > 0) {
      try {
        const correlation = await healthDataService.correlateHealthWithTradesForUser(conn.user_id, { since: startDate });
        correlatedTrades = correlation.updatedCount;
      } catch (error) {
        console.error(`[WEARABLES] Trade correlation failed after ${client.name} sync: ${error.message}`);
      }
    }

    await connections.recordSyncSuccess(conn.id, syncedThrough, lockToken);
    console.log(`[WEARABLES] ${client.name} sync for user ${conn.user_id}: ${summary.inserted} inserted, ${summary.updated} updated, ${summary.skipped} kept from other sources`);
    return { status: 'success', ...summary, correlatedTrades };
  } catch (error) {
    if (error instanceof LeaseLostError) {
      // A reconnect or a newer run owns the connection now; record nothing.
      console.warn(`[WEARABLES] ${client.name} sync for user ${conn.user_id} stopped: lease lost`);
      return { status: 'busy' };
    }
    // A required collection still refused after a fresh token: the grant
    // does not cover it (scope declined or access withdrawn), so only
    // reconnecting helps.
    const deniedAfterRefresh = error instanceof WearableApiError && error.status === 401;
    if (reauth || deniedAfterRefresh) {
      await connections.recordSyncFailure(conn.id, 'reauth_required', `Reconnect ${client.name} to resume syncing`, {
        lockToken,
        markReauth: deniedAfterRefresh
      });
      return { status: 'reauth_required' };
    }
    console.error(`[WEARABLES] ${client.name} sync failed for user ${conn.user_id}: ${error.message}`);
    await connections.recordSyncFailure(conn.id, 'error', `${client.name} sync failed. Try again later.`, { lockToken });
    return { status: 'error' };
  }
}

async function syncForUser(userId, provider) {
  getClient(provider);
  const conn = await connections.findForUser(userId, provider);
  if (!conn) throw new WearableError('not_connected', 'This wearable is not connected', 404);
  if (conn.status !== 'active') throw new WearableError('reauth_required', 'Reconnect this wearable to resume syncing', 409);
  return syncConnection(conn.id);
}

/**
 * Revoke the grant with the provider (best effort) and delete the
 * connection. Health data already synced stays.
 */
async function disconnect(userId, provider) {
  const client = getClient(provider);
  const conn = await connections.findForUser(userId, provider);
  if (!conn) return { removed: false, revoked: false };

  let revoked = false;
  try {
    const creds = config.getProviderCredentials(provider);
    const token = await connections.getFreshAccessToken(conn.id, (refreshToken) =>
      client.refreshAccessToken({ clientId: creds.clientId, clientSecret: creds.clientSecret, refreshToken })
    );
    if (token.accessToken) {
      await client.revokeAccess(token.accessToken);
      revoked = true;
    }
  } catch (error) {
    console.warn(`[WEARABLES] ${client.name} revoke failed for user ${userId}: ${error.message}`);
  }

  const removed = await connections.deleteForUser(userId, provider);
  return { removed, revoked };
}

async function getStatus(userId) {
  const configured = config.getConfiguredProviders();
  if (configured.length === 0) return { enabled: false };

  const allowed = await TierService.isProUser(userId);
  // Connections are listed for every tier: a lapsed Pro user must still see
  // and be able to disconnect (and revoke) a stored grant. `allowed` gates
  // connect and sync in the UI.
  const rows = await connections.listForUser(userId);
  const byProvider = new Map(rows.map((row) => [row.provider, row]));

  return {
    enabled: true,
    allowed,
    providers: configured.map((id) => {
      const row = byProvider.get(id);
      return {
        id,
        name: config.PROVIDERS[id].name,
        connected: Boolean(row),
        status: row ? row.status : null,
        lastSyncAt: row ? row.last_sync_at : null,
        lastSyncStatus: row ? row.last_sync_status : null,
        lastSyncError: row ? row.last_sync_error : null
      };
    })
  };
}

/**
 * Daily job body: sync every active connection of a configured provider whose
 * owner is still Pro, one at a time. No-op when nothing is configured.
 */
async function runDailySync() {
  const providers = config.getConfiguredProviders();
  if (providers.length === 0) return { skipped: true, reason: 'not_configured' };

  const active = await connections.listActiveConnections(providers);
  const proIds = new Set(await TierService.filterProUserIds(active.map((c) => c.user_id)));
  const results = { attempted: 0, succeeded: 0, failed: 0, skippedNotPro: 0, busy: 0 };

  for (const conn of active) {
    if (!proIds.has(String(conn.user_id))) {
      results.skippedNotPro++;
      continue;
    }
    results.attempted++;
    try {
      const outcome = await syncConnection(conn.id);
      if (outcome.status === 'success') results.succeeded++;
      else if (outcome.status === 'busy') results.busy++;
      else results.failed++;
    } catch (error) {
      results.failed++;
      console.error(`[WEARABLES] Daily sync error for connection ${conn.id}: ${error.message}`);
    }
  }

  return results;
}

module.exports = {
  WearableError,
  BACKFILL_DAYS,
  startAuthorization,
  completeAuthorization,
  syncConnection,
  syncForUser,
  disconnect,
  getStatus,
  runDailySync
};
