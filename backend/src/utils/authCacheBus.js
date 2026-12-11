// Cross-process invalidation for the in-memory auth user cache.
//
// middleware/auth.js keeps a short-lived per-process cache of user rows,
// including session_version. Clearing it only in the process that revoked a
// session leaves other processes (PM2 cluster workers, extra instances behind
// a load balancer) accepting revoked tokens until their entry expires.
//
// This module broadcasts invalidations over Postgres LISTEN/NOTIFY so every
// process drops its copy right away. While the bus is started but not
// connected, isCacheSafe() returns false and the auth middleware reads the
// user row from the database on every request instead of trusting the cache.
// When the bus is never started (tests, scripts, a read-only standby), the
// cache behaves exactly as before.

const crypto = require('crypto');
const db = require('../config/database');

const CHANNEL = 'tradetally_auth_cache';
const ORIGIN_ID = crypto.randomUUID();
const MIN_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30000;

let state = 'off'; // off | connecting | ready | down
let client = null;
let reconnectTimer = null;
let reconnectDelayMs = MIN_RECONNECT_MS;
let onRemoteInvalidate = null;
let stopped = false;

function isCacheSafe() {
  return state === 'off' || state === 'ready';
}

function getState() {
  return state;
}

function handleNotification(message) {
  if (message.channel !== CHANNEL || !onRemoteInvalidate) return;

  let payload;
  try {
    payload = JSON.parse(message.payload);
  } catch (_) {
    // A malformed payload still means "something changed": flush everything.
    onRemoteInvalidate(null);
    return;
  }

  if (payload.origin === ORIGIN_ID) return;
  onRemoteInvalidate(payload.user_id || null);
}

function scheduleReconnect() {
  if (stopped || reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
  if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
}

function dropClient(error) {
  if (!client) return;
  const dropped = client;
  client = null;
  dropped.removeListener('notification', handleNotification);
  dropped.removeListener('error', handleConnectionLost);
  dropped.removeListener('end', handleConnectionEnded);
  // Swallow late errors from the dead connection.
  dropped.on('error', () => {});
  try {
    dropped.release(error || true);
  } catch (_) {
    // Already released.
  }
}

function handleConnectionLost(error) {
  if (stopped) return;
  console.warn('[AUTH-CACHE] Invalidation listener lost its connection; bypassing the auth cache until it reconnects:', error?.message || 'connection ended');
  state = 'down';
  dropClient(error);
  scheduleReconnect();
}

function handleConnectionEnded() {
  handleConnectionLost(new Error('connection ended'));
}

async function connect() {
  if (stopped) return;
  state = state === 'off' ? 'connecting' : state;

  try {
    const newClient = await db.connect();
    if (stopped) {
      newClient.release();
      return;
    }

    client = newClient;
    client.on('notification', handleNotification);
    client.on('error', handleConnectionLost);
    client.on('end', handleConnectionEnded);
    await client.query(`LISTEN ${CHANNEL}`);

    const wasDown = state === 'down';
    state = 'ready';
    reconnectDelayMs = MIN_RECONNECT_MS;

    // Anything published while we were disconnected was missed: start clean.
    if (wasDown && onRemoteInvalidate) onRemoteInvalidate(null);
    console.log('[AUTH-CACHE] Cross-process invalidation listener ready');
  } catch (error) {
    if (stopped) return;
    console.warn('[AUTH-CACHE] Could not start invalidation listener; bypassing the auth cache until it connects:', error.message);
    state = 'down';
    dropClient(error);
    scheduleReconnect();
  }
}

/**
 * Start listening for invalidations from other processes.
 * @param {(userId: string|null) => void} handler clears the local cache;
 *   null means clear every user.
 */
async function start(handler) {
  if (state !== 'off') return;
  stopped = false;
  onRemoteInvalidate = handler;
  state = 'connecting';
  await connect();
}

async function stop() {
  stopped = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (client) {
    try {
      await client.query(`UNLISTEN ${CHANNEL}`);
    } catch (_) {
      // Connection may already be gone.
    }
    dropClient();
  }
  state = 'off';
  onRemoteInvalidate = null;
}

/**
 * Tell other processes to drop their cached copy of a user (or all users).
 * No-op unless the bus was started, so tests and scripts never hit the DB.
 */
function publish(userId = null) {
  if (state === 'off') return Promise.resolve();
  const payload = JSON.stringify({ origin: ORIGIN_ID, user_id: userId || null });
  return db.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]).catch((error) => {
    console.warn('[AUTH-CACHE] Failed to publish auth cache invalidation:', error.message);
  });
}

module.exports = {
  CHANNEL,
  start,
  stop,
  publish,
  isCacheSafe,
  getState,
  // Exposed for tests.
  _handleNotification: handleNotification,
  _originId: ORIGIN_ID
};
