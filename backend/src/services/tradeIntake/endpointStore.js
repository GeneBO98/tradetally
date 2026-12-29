/**
 * Trade-intake URL tokens, optional HMAC signing secrets and the bounded
 * delivery log.
 *
 * URL tokens: crypto.randomBytes(32), base64url, prefixed "tti_". Only the
 * SHA-256 hash is stored and the token is returned once. Signing secrets must
 * be recoverable to verify signatures, so they are encrypted at rest with
 * the broker credential key (encryptionService).
 */
const crypto = require('crypto');
const db = require('../../config/database');

const TOKEN_PREFIX = 'tti_';
const SECRET_PREFIX = 'ttis_';
const TOKEN_PATTERN = /^tti_[A-Za-z0-9_-]{43}$/;
const DELIVERY_LOG_LIMIT = 50;
const SIGNATURE_TOLERANCE_SECONDS = 300;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function generateToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function generateSigningSecret() {
  return SECRET_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function timingSafeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function publicEndpoint(row) {
  if (!row) return null;
  return {
    id: row.id,
    token_prefix: row.token_prefix,
    signing_enabled: Boolean(row.signing_secret_encrypted),
    created_at: row.created_at,
    rotated_at: row.rotated_at,
    last_used_at: row.last_used_at
  };
}

async function getEndpoint(userId) {
  const result = await db.query('SELECT * FROM trade_intake_endpoints WHERE user_id = $1', [userId]);
  return result.rows[0] || null;
}

/**
 * Create the user's intake URL, or rotate it (the old URL stops working
 * immediately). The signing secret, if any, is kept across rotations.
 * @returns {{ token: string, endpoint: object }}
 */
async function createOrRotate(userId) {
  const token = generateToken();
  const result = await db.query(
    `INSERT INTO trade_intake_endpoints (user_id, token_hash, token_prefix)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash,
           token_prefix = EXCLUDED.token_prefix,
           rotated_at = NOW()
     RETURNING *`,
    [userId, hashToken(token), token.slice(0, 10)]
  );
  return { token, endpoint: result.rows[0] };
}

async function revoke(userId) {
  const result = await db.query('DELETE FROM trade_intake_endpoints WHERE user_id = $1 RETURNING id', [userId]);
  return result.rowCount > 0;
}

/**
 * Resolve a URL token to its endpoint row. Malformed tokens never reach the
 * database. The stored hash is compared in constant time.
 */
async function resolveToken(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const tokenHash = hashToken(token);
  const result = await db.query(
    'SELECT * FROM trade_intake_endpoints WHERE token_hash = $1',
    [tokenHash]
  );
  const row = result.rows[0];
  if (!row || !timingSafeEqualHex(row.token_hash, tokenHash)) return null;
  return row;
}

// At most one write a minute per URL, so bursts of alerts do not churn the row.
async function touchEndpoint(endpointId) {
  await db.query(
    `UPDATE trade_intake_endpoints SET last_used_at = NOW()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '1 minute')`,
    [endpointId]
  );
}

function encryptionService() {
  // Lazy: the service validates its key on use, and an install without the
  // key must still serve unsigned intake URLs.
  return require('../brokerSync/encryptionService');
}

/** @returns {string|null} the new secret (shown once), or null when no endpoint exists */
async function setSigningSecret(userId) {
  const secret = generateSigningSecret();
  const encrypted = encryptionService().encrypt(secret);
  const result = await db.query(
    'UPDATE trade_intake_endpoints SET signing_secret_encrypted = $2 WHERE user_id = $1 RETURNING id',
    [userId, encrypted]
  );
  return result.rowCount > 0 ? secret : null;
}

async function clearSigningSecret(userId) {
  const result = await db.query(
    'UPDATE trade_intake_endpoints SET signing_secret_encrypted = NULL WHERE user_id = $1 RETURNING id',
    [userId]
  );
  return result.rowCount > 0;
}

function computeSignature(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/**
 * Verify X-TradeTally-Timestamp / X-TradeTally-Signature when the endpoint
 * has a signing secret. Signature = hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`),
 * sent as "sha256=<hex>" (bare hex also accepted).
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function verifySignature(endpoint, headers, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!endpoint.signing_secret_encrypted) return { ok: true };
  const timestamp = headers['x-tradetally-timestamp'];
  const signatureHeader = headers['x-tradetally-signature'];
  if (!timestamp || !signatureHeader) {
    return { ok: false, message: 'This intake URL requires X-TradeTally-Timestamp and X-TradeTally-Signature headers' };
  }
  if (!/^\d{9,11}$/.test(String(timestamp)) || Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, message: `X-TradeTally-Timestamp must be the current Unix time in seconds (within ${SIGNATURE_TOLERANCE_SECONDS} seconds)` };
  }
  let secret;
  try {
    secret = encryptionService().decrypt(endpoint.signing_secret_encrypted);
  } catch (error) {
    console.error('[TRADE-INTAKE] Signing secret could not be decrypted:', error.message);
    return { ok: false, message: 'The signing secret could not be read; create a new one in TradeTally' };
  }
  const provided = String(signatureHeader).trim().replace(/^sha256=/i, '').toLowerCase();
  const expected = computeSignature(secret, timestamp, rawBody || '');
  if (!timingSafeEqualHex(provided, expected)) {
    return { ok: false, message: 'Signature does not match the request body' };
  }
  return { ok: true };
}

function truncate(text, max) {
  if (!text) return null;
  const value = String(text);
  if (value.length <= max) return value;
  let head = value.slice(0, max - 1);
  // A cut must not leave a lone high surrogate: it breaks the JSON and UTF-8 text.
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

/**
 * Append a delivery log row and trim the user's log to the newest
 * DELIVERY_LOG_LIMIT rows. Never stores the raw payload. Never throws.
 */
async function recordDelivery(userId, delivery) {
  try {
    const results = (delivery.results || []).slice(0, 50).map(result => ({
      index: result.index,
      status: result.status,
      symbol: result.symbol || null,
      trade_id: result.trade_id || null,
      closed_trade_id: result.closed_trade_id || null,
      error: truncate(result.error, 200)
    }));
    await db.query(
      `INSERT INTO trade_intake_deliveries
         (user_id, status_code, item_count, created_count, updated_count, duplicate_count,
          failed_count, error_message, results, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        userId,
        delivery.statusCode,
        delivery.itemCount || 0,
        delivery.created || 0,
        delivery.updated || 0,
        delivery.duplicates || 0,
        delivery.failed || 0,
        truncate(delivery.errorMessage, 300),
        JSON.stringify(results),
        delivery.durationMs ?? null
      ]
    );
    await db.query(
      `DELETE FROM trade_intake_deliveries
       WHERE user_id = $1 AND id NOT IN (
         SELECT id FROM trade_intake_deliveries WHERE user_id = $1
         ORDER BY received_at DESC, id DESC LIMIT $2
       )`,
      [userId, DELIVERY_LOG_LIMIT]
    );
  } catch (error) {
    console.error('[TRADE-INTAKE] Failed to record delivery:', error.message);
  }
}

async function listDeliveries(userId, limit = DELIVERY_LOG_LIMIT) {
  const result = await db.query(
    `SELECT id, received_at, status_code, item_count, created_count, updated_count,
            duplicate_count, failed_count, error_message, results, duration_ms
     FROM trade_intake_deliveries
     WHERE user_id = $1
     ORDER BY received_at DESC, id DESC
     LIMIT $2`,
    [userId, Math.min(Math.max(Number(limit) || DELIVERY_LOG_LIMIT, 1), DELIVERY_LOG_LIMIT)]
  );
  return result.rows;
}

module.exports = {
  TOKEN_PATTERN,
  DELIVERY_LOG_LIMIT,
  SIGNATURE_TOLERANCE_SECONDS,
  hashToken,
  generateToken,
  publicEndpoint,
  getEndpoint,
  createOrRotate,
  revoke,
  resolveToken,
  touchEndpoint,
  setSigningSecret,
  clearSigningSecret,
  computeSignature,
  verifySignature,
  recordDelivery,
  listDeliveries
};
