/**
 * Persistence for wearable_connections (migration 929). Tokens are stored
 * encrypted with the broker-sync encryption service and only decrypted inside
 * this module and the sync service.
 */
const crypto = require('crypto');
const db = require('../../config/database');
const encryptionService = require('../brokerSync/encryptionService');

const PUBLIC_COLUMNS = `id, user_id, provider, status, scopes, last_sync_at, last_sync_status,
  last_sync_error, last_synced_through, created_at, updated_at`;

const SYNC_LEASE_MINUTES = 15;

// With a lease token, a write applies only while that run still holds the
// lease (a reconnect or an expired-and-reclaimed lease takes it over).
function fence(paramIndex) {
  return `($${paramIndex}::uuid IS NULL OR sync_lock_token = $${paramIndex}::uuid)`;
}

function expiresAtFrom(expiresIn) {
  return expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
}

async function listForUser(userId) {
  const result = await db.query(
    `SELECT ${PUBLIC_COLUMNS} FROM wearable_connections WHERE user_id = $1 ORDER BY provider`,
    [userId]
  );
  return result.rows;
}

async function findForUser(userId, provider) {
  const result = await db.query(
    `SELECT ${PUBLIC_COLUMNS} FROM wearable_connections WHERE user_id = $1 AND provider = $2`,
    [userId, provider]
  );
  return result.rows[0] || null;
}

/**
 * Create or replace the connection after a successful OAuth exchange.
 * Resets sync progress so the next sync backfills 30 days.
 */
async function saveTokens(userId, provider, tokens) {
  const result = await db.query(
    `INSERT INTO wearable_connections
       (user_id, provider, access_token, refresh_token, token_expires_at, scopes, status,
        last_sync_status, last_sync_error, last_synced_through, sync_lock_until, sync_lock_token, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', NULL, NULL, NULL, NULL, NULL, NOW())
     ON CONFLICT (user_id, provider) DO UPDATE SET
       access_token = EXCLUDED.access_token,
       refresh_token = EXCLUDED.refresh_token,
       token_expires_at = EXCLUDED.token_expires_at,
       scopes = EXCLUDED.scopes,
       status = 'active',
       last_sync_status = NULL,
       last_sync_error = NULL,
       last_synced_through = NULL,
       sync_lock_until = NULL,
       sync_lock_token = NULL,
       updated_at = NOW()
     RETURNING ${PUBLIC_COLUMNS}`,
    [
      userId,
      provider,
      encryptionService.encrypt(tokens.accessToken),
      tokens.refreshToken ? encryptionService.encrypt(tokens.refreshToken) : null,
      expiresAtFrom(tokens.expiresIn),
      tokens.scope
    ]
  );
  return result.rows[0];
}

/**
 * Take the sync lease. Returns the connection row (with the lease's
 * sync_lock_token), or null when another sync holds the lease or the
 * connection is not active.
 */
async function claimSyncLease(connectionId) {
  const result = await db.query(
    `UPDATE wearable_connections
        SET sync_lock_until = NOW() + ($2 || ' minutes')::interval,
            sync_lock_token = $3::uuid
      WHERE id = $1
        AND status = 'active'
        AND (sync_lock_until IS NULL OR sync_lock_until < NOW())
      RETURNING ${PUBLIC_COLUMNS}, sync_lock_token`,
    [connectionId, String(SYNC_LEASE_MINUTES), crypto.randomUUID()]
  );
  return result.rows[0] || null;
}

async function recordSyncSuccess(connectionId, syncedThrough, lockToken = null) {
  await db.query(
    `UPDATE wearable_connections
        SET last_sync_at = NOW(),
            last_sync_status = 'success',
            last_sync_error = NULL,
            last_synced_through = $2,
            sync_lock_until = NULL,
            sync_lock_token = NULL,
            updated_at = NOW()
      WHERE id = $1 AND ${fence(3)}`,
    [connectionId, syncedThrough, lockToken]
  );
}

/**
 * Record a failed run and release its lease. markReauth also flips the
 * connection to reauth_required (the grant no longer covers what we need).
 */
async function recordSyncFailure(connectionId, status, message, { lockToken = null, markReauth = false } = {}) {
  await db.query(
    `UPDATE wearable_connections
        SET last_sync_at = NOW(),
            last_sync_status = $2,
            last_sync_error = $3,
            status = CASE WHEN $5::boolean THEN 'reauth_required' ELSE status END,
            sync_lock_until = NULL,
            sync_lock_token = NULL,
            updated_at = NOW()
      WHERE id = $1 AND ${fence(4)}`,
    [connectionId, status, message ? String(message).slice(0, 500) : null, lockToken, Boolean(markReauth)]
  );
}

/**
 * Return a usable access token, refreshing it when it expires within two
 * minutes (or when force is set after a 401). Refresh tokens are single-use
 * for both providers, so the row is locked for the whole read-refresh-write
 * cycle and the new pair is written in the same transaction.
 *
 * A sync passes its lease token: if the lease was taken over (reconnect,
 * or expired and re-claimed) it gets { lockLost: true } and must stop;
 * otherwise the lease is extended, so long runs keep it.
 *
 * @returns {Promise<{accessToken:string}|{reauthRequired:true}|{lockLost:true}>}
 */
async function getFreshAccessToken(connectionId, refreshFn, { force = false, lockToken = null } = {}) {
  return db.withTransaction(async (client) => {
    const result = await client.query(
      `SELECT id, status, access_token, refresh_token, token_expires_at, sync_lock_token
         FROM wearable_connections WHERE id = $1 FOR UPDATE`,
      [connectionId]
    );
    const row = result.rows[0];
    if (lockToken && row && row.sync_lock_token !== lockToken) return { lockLost: true };
    if (!row || row.status !== 'active') return { reauthRequired: true };
    if (lockToken) {
      await client.query(
        `UPDATE wearable_connections SET sync_lock_until = NOW() + ($2 || ' minutes')::interval WHERE id = $1`,
        [connectionId, String(SYNC_LEASE_MINUTES)]
      );
    }

    const expiresAt = row.token_expires_at ? new Date(row.token_expires_at).getTime() : null;
    const stillValid = expiresAt === null || expiresAt - Date.now() > 2 * 60 * 1000;
    if (!force && stillValid) {
      return { accessToken: encryptionService.decrypt(row.access_token) };
    }

    if (!row.refresh_token) {
      await client.query(
        `UPDATE wearable_connections SET status = 'reauth_required', updated_at = NOW() WHERE id = $1`,
        [connectionId]
      );
      return { reauthRequired: true };
    }

    let tokens;
    try {
      tokens = await refreshFn(encryptionService.decrypt(row.refresh_token));
    } catch (error) {
      if (error && error.code === 'reauth_required') {
        await client.query(
          `UPDATE wearable_connections SET status = 'reauth_required', updated_at = NOW() WHERE id = $1`,
          [connectionId]
        );
        return { reauthRequired: true };
      }
      throw error;
    }

    await client.query(
      `UPDATE wearable_connections
          SET access_token = $2,
              refresh_token = $3,
              token_expires_at = $4,
              scopes = COALESCE($5, scopes),
              updated_at = NOW()
        WHERE id = $1`,
      [
        connectionId,
        encryptionService.encrypt(tokens.accessToken),
        // Keep the old refresh token only if the provider did not rotate it.
        tokens.refreshToken ? encryptionService.encrypt(tokens.refreshToken) : row.refresh_token,
        expiresAtFrom(tokens.expiresIn),
        tokens.scope
      ]
    );
    return { accessToken: tokens.accessToken };
  });
}

/**
 * Inside a transaction: lock the connection row and check the run still
 * holds its lease. Health rows written in the same transaction then cannot
 * land after a reconnect (or a newer run) took the connection over, since
 * the reconnect waits for this row lock and the check fails after it.
 */
async function holdsLease(client, connectionId, lockToken) {
  const result = await client.query(
    'SELECT sync_lock_token FROM wearable_connections WHERE id = $1 FOR UPDATE',
    [connectionId]
  );
  return Boolean(result.rows[0]) && result.rows[0].sync_lock_token === lockToken;
}

/**
 * Remove the connection. Health data already synced is kept.
 */
async function deleteForUser(userId, provider) {
  const result = await db.query(
    'DELETE FROM wearable_connections WHERE user_id = $1 AND provider = $2 RETURNING id',
    [userId, provider]
  );
  return result.rowCount > 0;
}

async function listActiveConnections(providers) {
  const result = await db.query(
    `SELECT ${PUBLIC_COLUMNS} FROM wearable_connections
      WHERE status = 'active' AND provider = ANY($1)
      ORDER BY last_sync_at NULLS FIRST`,
    [providers]
  );
  return result.rows;
}

module.exports = {
  SYNC_LEASE_MINUTES,
  listForUser,
  findForUser,
  saveTokens,
  claimSyncLease,
  recordSyncSuccess,
  recordSyncFailure,
  getFreshAccessToken,
  holdsLease,
  deleteForUser,
  listActiveConnections
};
