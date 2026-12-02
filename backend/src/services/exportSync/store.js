/**
 * Persistence for export sync connections and per-trade sync items.
 * Tokens are encrypted with the broker encryption service before they are
 * written and decrypted only when a sync needs them.
 */

const crypto = require('crypto');
const db = require('../../config/database');
const encryptionService = require('../brokerSync/encryptionService');

const LOCK_LEASE_MS = 15 * 60 * 1000;

const CONNECTION_COLUMNS = `
  id, user_id, provider, status, access_token_encrypted, refresh_token_encrypted,
  token_expires_at, scopes, target_id, target_sub_id, target_url, account_label,
  external_workspace_id, last_sync_at, last_sync_status, last_sync_error,
  last_sync_count, sync_lock_until, sync_lock_token, created_at, updated_at
`;

/**
 * Thrown when a run's lease was taken over (expired and re-claimed, or the
 * connection was replaced by a reconnect). The run must stop without writing.
 */
class LockLostError extends Error {
  constructor() {
    super('The sync lease was lost');
    this.name = 'LockLostError';
    this.code = 'lock_lost';
  }
}

// Optional fencing clause: with a token, the write only applies while this
// run still holds the lease. Without one (unlocked callers) it always applies.
function fence(paramIndex) {
  return `($${paramIndex}::uuid IS NULL OR sync_lock_token = $${paramIndex}::uuid)`;
}

function toConnection(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    status: row.status,
    tokenExpiresAt: row.token_expires_at,
    scopes: row.scopes || [],
    targetId: row.target_id,
    targetSubId: row.target_sub_id,
    targetUrl: row.target_url,
    accountLabel: row.account_label,
    externalWorkspaceId: row.external_workspace_id,
    lastSyncAt: row.last_sync_at,
    lastSyncStatus: row.last_sync_status,
    lastSyncError: row.last_sync_error,
    lastSyncCount: row.last_sync_count,
    syncLockUntil: row.sync_lock_until,
    lockToken: row.sync_lock_token || null,
    createdAt: row.created_at,
    // Encrypted values stay encrypted until a caller asks for them.
    _accessTokenEncrypted: row.access_token_encrypted,
    _refreshTokenEncrypted: row.refresh_token_encrypted
  };
}

function getAccessToken(connection) {
  return connection?._accessTokenEncrypted ? encryptionService.decrypt(connection._accessTokenEncrypted) : null;
}

function getRefreshToken(connection) {
  return connection?._refreshTokenEncrypted ? encryptionService.decrypt(connection._refreshTokenEncrypted) : null;
}

async function findByUser(userId) {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM export_sync_connections WHERE user_id = $1`,
    [userId]
  );
  return result.rows.map(toConnection);
}

async function findByUserAndProvider(userId, provider) {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM export_sync_connections WHERE user_id = $1 AND provider = $2`,
    [userId, provider]
  );
  return toConnection(result.rows[0]);
}

async function findById(id) {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM export_sync_connections WHERE id = $1`,
    [id]
  );
  return toConnection(result.rows[0]);
}

/**
 * Create or replace the user's connection for a provider after a successful
 * OAuth exchange. Replacing resets target and sync state and clears the old
 * items (they describe a different spreadsheet/database), unless
 * preserveTarget is set: re-authorizing an expired connection keeps writing
 * to the same spreadsheet/database.
 */
async function saveOAuthConnection(userId, provider, { accessToken, refreshToken, expiresAt, scopes, accountLabel, externalWorkspaceId, status, preserveTarget = false }) {
  const result = await db.query(
    `INSERT INTO export_sync_connections (
        user_id, provider, status, access_token_encrypted, refresh_token_encrypted,
        token_expires_at, scopes, account_label, external_workspace_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (user_id, provider) DO UPDATE SET
        status = EXCLUDED.status,
        access_token_encrypted = EXCLUDED.access_token_encrypted,
        refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
        token_expires_at = EXCLUDED.token_expires_at,
        scopes = EXCLUDED.scopes,
        account_label = EXCLUDED.account_label,
        external_workspace_id = EXCLUDED.external_workspace_id,
        target_id = CASE WHEN $10::boolean THEN export_sync_connections.target_id END,
        target_sub_id = CASE WHEN $10::boolean THEN export_sync_connections.target_sub_id END,
        target_url = CASE WHEN $10::boolean THEN export_sync_connections.target_url END,
        last_sync_at = CASE WHEN $10::boolean THEN export_sync_connections.last_sync_at END,
        last_sync_status = NULL,
        last_sync_error = NULL,
        last_sync_count = NULL,
        sync_lock_until = NULL,
        sync_lock_token = NULL,
        next_attempt_at = NULL,
        updated_at = NOW()
      RETURNING ${CONNECTION_COLUMNS}`,
    [
      userId,
      provider,
      status || 'active',
      encryptionService.encrypt(accessToken),
      refreshToken ? encryptionService.encrypt(refreshToken) : null,
      expiresAt || null,
      scopes || [],
      accountLabel || null,
      externalWorkspaceId || null,
      Boolean(preserveTarget)
    ]
  );
  const connection = toConnection(result.rows[0]);
  if (!preserveTarget) {
    await db.query('DELETE FROM export_sync_items WHERE connection_id = $1', [connection.id]);
  }
  return connection;
}

// Fenced writes (lockToken given) throw LockLostError when nothing matched.
function assertFenced(result, lockToken) {
  if (lockToken && result.rowCount === 0) throw new LockLostError();
}

async function updateTokens(id, { accessToken, refreshToken, expiresAt }, lockToken = null) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET access_token_encrypted = $2,
            refresh_token_encrypted = COALESCE($3, refresh_token_encrypted),
            token_expires_at = $4,
            updated_at = NOW()
      WHERE id = $1 AND ${fence(5)}`,
    [id, encryptionService.encrypt(accessToken), refreshToken ? encryptionService.encrypt(refreshToken) : null, expiresAt || null, lockToken]
  );
  assertFenced(result, lockToken);
}

async function setTarget(id, { targetId, targetSubId, targetUrl, status = 'active' }, lockToken = null) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET target_id = $2, target_sub_id = $3, target_url = $4, status = $5, updated_at = NOW()
      WHERE id = $1 AND ${fence(6)}`,
    [id, targetId, targetSubId, targetUrl, status, lockToken]
  );
  assertFenced(result, lockToken);
}

async function setStatus(id, status, error = null, lockToken = null) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET status = $2, last_sync_error = COALESCE($3, last_sync_error), updated_at = NOW()
      WHERE id = $1 AND ${fence(4)}`,
    [id, status, error, lockToken]
  );
  assertFenced(result, lockToken);
}

async function recordSyncResult(id, { syncStatus, error = null, count = 0 }, lockToken = null) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET last_sync_at = NOW(),
            last_sync_status = $2,
            last_sync_error = $3,
            last_sync_count = $4,
            next_attempt_at = NULL,
            updated_at = NOW()
      WHERE id = $1 AND ${fence(5)}`,
    [id, syncStatus, error, count, lockToken]
  );
  assertFenced(result, lockToken);
}

/**
 * Atomically take the per-connection lease. Returns the connection (with a
 * fresh lockToken) or null.
 */
async function claimLock(id, leaseMs = LOCK_LEASE_MS) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET sync_lock_until = NOW() + ($2::int * INTERVAL '1 millisecond'),
            sync_lock_token = $3::uuid
      WHERE id = $1
        AND (sync_lock_until IS NULL OR sync_lock_until < NOW())
      RETURNING ${CONNECTION_COLUMNS}`,
    [id, leaseMs, crypto.randomUUID()]
  );
  return toConnection(result.rows[0]);
}

/** Extend a held lease. Throws LockLostError when the lease was taken over. */
async function renewLock(id, lockToken, leaseMs = LOCK_LEASE_MS) {
  const result = await db.query(
    `UPDATE export_sync_connections
        SET sync_lock_until = NOW() + ($3::int * INTERVAL '1 millisecond')
      WHERE id = $1 AND sync_lock_token = $2::uuid`,
    [id, lockToken, leaseMs]
  );
  if (result.rowCount === 0) throw new LockLostError();
}

/** Release only the lease this run holds; a newer holder's lease is kept. */
async function releaseLock(id, lockToken) {
  await db.query(
    `UPDATE export_sync_connections
        SET sync_lock_until = NULL, sync_lock_token = NULL
      WHERE id = $1 AND sync_lock_token = $2::uuid`,
    [id, lockToken]
  );
}

async function deleteConnection(id, userId) {
  const result = await db.query(
    'DELETE FROM export_sync_connections WHERE id = $1 AND user_id = $2 RETURNING id',
    [id, userId]
  );
  return result.rowCount > 0;
}

/**
 * Connections due for a scheduled run: active, unlocked, and either never
 * synced, synced longer ago than the interval, or left with a backlog.
 */
async function findDue(intervalMinutes, limit = 50, providers = ['google_sheets', 'notion']) {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS}
       FROM export_sync_connections
      WHERE status = 'active'
        AND target_id IS NOT NULL
        AND provider = ANY($3::text[])
        AND (sync_lock_until IS NULL OR sync_lock_until < NOW())
        AND (next_attempt_at IS NULL OR next_attempt_at < NOW())
        AND (
          last_sync_at IS NULL
          OR last_sync_status = 'partial'
          OR last_sync_at < NOW() - ($1::int * INTERVAL '1 minute')
        )
      ORDER BY last_sync_at ASC NULLS FIRST
      LIMIT $2`,
    [intervalMinutes, limit, providers]
  );
  return result.rows.map(toConnection);
}

/** Push skipped connections back so they do not starve the due queue. */
async function deferConnections(ids, hours = 24) {
  if (!ids.length) return;
  await db.query(
    `UPDATE export_sync_connections
        SET next_attempt_at = NOW() + ($2::int * INTERVAL '1 hour')
      WHERE id = ANY($1::uuid[])`,
    [ids, hours]
  );
}

async function findActiveByUser(userId) {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS}
       FROM export_sync_connections
      WHERE user_id = $1 AND status = 'active' AND target_id IS NOT NULL`,
    [userId]
  );
  return result.rows.map(toConnection);
}

/**
 * Closed trades that are new to this connection or changed since they were
 * last written. Comparing trades.updated_at (maintained by the
 * update_trades_updated_at trigger) with the stored version avoids a
 * timestamp cursor, so late-committing transactions are never skipped.
 * The version is compared as text so microsecond precision is kept.
 */
async function findChangedTrades(connectionId, userId, limit) {
  const result = await db.query(
    `SELECT t.id, t.symbol, t.side, t.quantity, t.entry_price, t.exit_price, t.pnl,
            t.commission, t.fees, t.r_value, t.tags, t.strategy, t.notes,
            t.exit_time, t.trade_date, t.updated_at, t.updated_at::text AS source_version,
            t.original_currency, t.original_entry_price_currency, t.original_exit_price_currency,
            t.original_pnl_currency,
            i.external_id
       FROM trades t
       LEFT JOIN export_sync_items i
         ON i.connection_id = $1 AND i.trade_id = t.id
      WHERE t.user_id = $2
        AND t.exit_price IS NOT NULL
        AND (i.trade_id IS NULL OR i.source_version IS DISTINCT FROM t.updated_at::text)
      ORDER BY t.updated_at ASC, t.id ASC
      LIMIT $3`,
    [connectionId, userId, limit]
  );
  return result.rows;
}

/** Items whose trade was deleted or is no longer closed. */
async function findRemovedItems(connectionId, userId, limit) {
  const result = await db.query(
    `SELECT i.trade_id, i.external_id
       FROM export_sync_items i
      WHERE i.connection_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM trades t
           WHERE t.id = i.trade_id AND t.user_id = $2 AND t.exit_price IS NOT NULL
        )
      LIMIT $3`,
    [connectionId, userId, limit]
  );
  return result.rows;
}

// Item writes are fenced through the parent row: a run that lost its lease
// (e.g. to a reconnect, which clears the items) must not write page ids that
// belong to the previous target.
function itemFence(connectionParam, tokenParam) {
  return `($${tokenParam}::uuid IS NULL OR EXISTS (
       SELECT 1 FROM export_sync_connections c
        WHERE c.id = $${connectionParam} AND c.sync_lock_token = $${tokenParam}::uuid))`;
}

async function upsertItems(connectionId, items, lockToken = null) {
  if (!items.length) return;
  const tradeIds = items.map(item => item.tradeId);
  const externalIds = items.map(item => item.externalId || null);
  const versions = items.map(item => item.sourceVersion || null);
  const result = await db.query(
    `INSERT INTO export_sync_items (connection_id, trade_id, external_id, source_version, synced_at)
     SELECT $1, x.trade_id, x.external_id, x.source_version, NOW()
       FROM UNNEST($2::uuid[], $3::text[], $4::text[]) AS x(trade_id, external_id, source_version)
      WHERE ${itemFence(1, 5)}
     ON CONFLICT (connection_id, trade_id) DO UPDATE SET
       external_id = COALESCE(EXCLUDED.external_id, export_sync_items.external_id),
       source_version = EXCLUDED.source_version,
       synced_at = NOW()`,
    [connectionId, tradeIds, externalIds, versions, lockToken]
  );
  assertFenced(result, lockToken);
}

async function deleteItems(connectionId, tradeIds, lockToken = null) {
  if (!tradeIds.length) return;
  await db.query(
    `DELETE FROM export_sync_items
      WHERE connection_id = $1 AND trade_id = ANY($2::uuid[]) AND ${itemFence(1, 3)}`,
    [connectionId, tradeIds, lockToken]
  );
}

module.exports = {
  LOCK_LEASE_MS,
  LockLostError,
  toConnection,
  getAccessToken,
  getRefreshToken,
  findByUser,
  findByUserAndProvider,
  findById,
  saveOAuthConnection,
  updateTokens,
  setTarget,
  setStatus,
  recordSyncResult,
  claimLock,
  renewLock,
  releaseLock,
  deleteConnection,
  findDue,
  deferConnections,
  findActiveByUser,
  findChangedTrades,
  findRemovedItems,
  upsertItems,
  deleteItems
};
