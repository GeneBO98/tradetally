const crypto = require('crypto');
const db = require('../../config/database');
const { PLATFORMS } = require('./config');

// One-time link codes: 32 random bytes as base64url (43 chars, inside
// Telegram's 64-char /start parameter limit, A-Z a-z 0-9 _ - only). Only the
// SHA-256 hash is stored. A code is single use and expires after 10 minutes;
// issuing a new code for the same platform drops any earlier unused one.
const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const LINK_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Per-sender attempt limiter for link codes. All webhook traffic arrives from
// the platform's own IPs, so an IP-keyed limit cannot tell senders apart.
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;
const attempts = new Map();

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

function constantTimeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

function assertPlatform(platform) {
  if (!PLATFORMS.includes(platform)) {
    const error = new Error('Unknown platform');
    error.status = 400;
    throw error;
  }
}

function allowAttempt(platform, externalUserId, now = Date.now()) {
  const key = `${platform}:${externalUserId}`;
  const entry = attempts.get(key);
  if (!entry || now - entry.start > ATTEMPT_WINDOW_MS) {
    attempts.set(key, { start: now, count: 1 });
    if (attempts.size > 10000) {
      for (const [k, v] of attempts) {
        if (now - v.start > ATTEMPT_WINDOW_MS) attempts.delete(k);
      }
    }
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_ATTEMPTS;
}

function resetAttemptLimiter() {
  attempts.clear();
}

async function issueLinkCode(userId, platform) {
  assertPlatform(platform);
  const code = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS);
  // Serialized per user and platform so two concurrent requests cannot both
  // delete before either inserts and leave two valid codes.
  await db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-bot-link-code:${userId}:${platform}`]);
    await client.query(
      'DELETE FROM chat_bot_link_codes WHERE user_id = $1 AND platform = $2 AND used_at IS NULL',
      [userId, platform]
    );
    await client.query(
      `INSERT INTO chat_bot_link_codes (user_id, platform, code_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [userId, platform, hashCode(code), expiresAt]
    );
  });
  return { code, expiresAt };
}

/**
 * Consume a link code sent from a chat account and link that account.
 * Returns { ok: true, link } or { ok: false, reason } where reason is one of
 * invalid_code, rate_limited, linked_elsewhere.
 */
async function consumeLinkCode({ platform, code, externalUserId, externalChatId = null, externalUsername = null }) {
  assertPlatform(platform);
  const sender = String(externalUserId || '');
  if (!sender) return { ok: false, reason: 'invalid_code' };
  if (!allowAttempt(platform, sender)) return { ok: false, reason: 'rate_limited' };
  const candidate = String(code || '').trim();
  if (!LINK_CODE_PATTERN.test(candidate)) return { ok: false, reason: 'invalid_code' };
  const codeHash = hashCode(candidate);

  try {
    return await db.withTransaction((client) => linkInTransaction(client, {
      platform, codeHash, sender, externalChatId, externalUsername
    }));
  } catch (error) {
    // Two concurrent redemptions from one chat account with codes for two
    // different users both see no existing link; the loser hits the
    // (platform, external_user_id) unique constraint.
    if (error.code === '23505' && error.constraint === EXTERNAL_UNIQUE_CONSTRAINT) {
      return { ok: false, reason: 'linked_elsewhere' };
    }
    throw error;
  }
}

const EXTERNAL_UNIQUE_CONSTRAINT = 'chat_bot_links_platform_external_user_id_key';

async function linkInTransaction(client, { platform, codeHash, sender, externalChatId, externalUsername }) {
  // Codes issued to a since-deactivated account cannot link it.
  const found = await client.query(
    `SELECT c.id, c.user_id, c.code_hash FROM chat_bot_link_codes c
     JOIN users u ON u.id = c.user_id
     WHERE c.code_hash = $1 AND c.platform = $2 AND c.used_at IS NULL AND c.expires_at > NOW()
       AND COALESCE(u.is_active, TRUE) = TRUE
     FOR UPDATE OF c`,
    [codeHash, platform]
  );
  const row = found.rows[0];
  if (!row || !constantTimeEqualHex(row.code_hash, codeHash)) {
    return { ok: false, reason: 'invalid_code' };
  }

  const existing = await client.query(
    'SELECT user_id FROM chat_bot_links WHERE platform = $1 AND external_user_id = $2 FOR UPDATE',
    [platform, sender]
  );
  if (existing.rows[0] && String(existing.rows[0].user_id) !== String(row.user_id)) {
    // The code stays usable: the chat account can /unlink and try again.
    return { ok: false, reason: 'linked_elsewhere' };
  }

  await client.query('UPDATE chat_bot_link_codes SET used_at = NOW() WHERE id = $1', [row.id]);
  const linked = await client.query(
    `INSERT INTO chat_bot_links (user_id, platform, external_user_id, external_chat_id, external_username)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, platform) DO UPDATE SET
       external_user_id = EXCLUDED.external_user_id,
       external_chat_id = EXCLUDED.external_chat_id,
       external_username = EXCLUDED.external_username,
       delivery_error = NULL,
       linked_at = NOW(),
       updated_at = NOW()
     RETURNING *`,
    [row.user_id, platform, sender, externalChatId ? String(externalChatId) : null, externalUsername ? String(externalUsername).slice(0, 100) : null]
  );
  return { ok: true, link: linked.rows[0] };
}

// A deactivated account's links stay in place but resolve to nothing, so its
// chats get the not-linked reply and no account data.
async function findLinkByExternal(platform, externalUserId) {
  if (!externalUserId) return null;
  const result = await db.query(
    `SELECT l.* FROM chat_bot_links l
     JOIN users u ON u.id = l.user_id
     WHERE l.platform = $1 AND l.external_user_id = $2
       AND COALESCE(u.is_active, TRUE) = TRUE`,
    [platform, String(externalUserId)]
  );
  return result.rows[0] || null;
}

async function listLinks(userId) {
  const result = await db.query(
    'SELECT * FROM chat_bot_links WHERE user_id = $1 ORDER BY platform',
    [userId]
  );
  return result.rows;
}

async function unlinkUser(userId, platform) {
  assertPlatform(platform);
  const result = await db.query(
    'DELETE FROM chat_bot_links WHERE user_id = $1 AND platform = $2 RETURNING *',
    [userId, platform]
  );
  return result.rows[0] || null;
}

async function unlinkExternal(platform, externalUserId) {
  const result = await db.query(
    'DELETE FROM chat_bot_links WHERE platform = $1 AND external_user_id = $2 RETURNING *',
    [platform, String(externalUserId)]
  );
  return result.rows[0] || null;
}

const RECAP_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

async function updateSettings(userId, platform, settings = {}) {
  assertPlatform(platform);
  const sets = [];
  const values = [];
  const push = (sql, value) => {
    values.push(value);
    sets.push(sql.replace('?', `$${values.length}`));
  };
  if (typeof settings.recapEnabled === 'boolean') push('recap_enabled = ?', settings.recapEnabled);
  if (settings.recapTime !== undefined) {
    if (typeof settings.recapTime !== 'string' || !RECAP_TIME_PATTERN.test(settings.recapTime)) {
      const error = new Error('recapTime must be HH:MM (24-hour)');
      error.status = 400;
      throw error;
    }
    push('recap_time = ?', settings.recapTime);
  }
  if (typeof settings.tradeAlertsEnabled === 'boolean') {
    push('trade_alerts_enabled = ?', settings.tradeAlertsEnabled);
    sets.push(settings.tradeAlertsEnabled
      ? 'trade_alerts_enabled_at = COALESCE(CASE WHEN trade_alerts_enabled THEN trade_alerts_enabled_at END, NOW())'
      : 'trade_alerts_enabled_at = NULL');
  }
  if (sets.length === 0) {
    const error = new Error('No settings to update');
    error.status = 400;
    throw error;
  }
  values.push(userId, platform);
  const result = await db.query(
    `UPDATE chat_bot_links SET ${sets.join(', ')}, updated_at = NOW()
     WHERE user_id = $${values.length - 1} AND platform = $${values.length}
     RETURNING *`,
    values
  );
  return result.rows[0] || null;
}

// Store a DM channel opened for externalUserId. A relink keeps the row id, so
// the update only applies while the link still points at that account.
// Returns false when it no longer does (the channel must not be used).
async function setChatId(linkId, chatId, externalUserId) {
  const result = await db.query(
    `UPDATE chat_bot_links SET external_chat_id = $2, updated_at = NOW()
     WHERE id = $1 AND external_user_id = $3`,
    [linkId, String(chatId), String(externalUserId)]
  );
  return result.rowCount > 0;
}

async function setDeliveryError(linkId, category) {
  await db.query(
    'UPDATE chat_bot_links SET delivery_error = $2, updated_at = NOW() WHERE id = $1 AND delivery_error IS DISTINCT FROM $2',
    [linkId, category]
  );
}

// Record an inbound update id. Returns false when it was already handled.
async function markProcessed(platform, updateId) {
  const result = await db.query(
    `INSERT INTO chat_bot_processed_updates (platform, update_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING RETURNING update_id`,
    [platform, String(updateId)]
  );
  return result.rows.length > 0;
}

async function pruneExpired() {
  await db.query("DELETE FROM chat_bot_link_codes WHERE expires_at < NOW() - INTERVAL '1 day'");
  await db.query("DELETE FROM chat_bot_processed_updates WHERE created_at < NOW() - INTERVAL '2 days'");
  await db.query("DELETE FROM chat_bot_trade_notifications WHERE sent_at < NOW() - INTERVAL '7 days'");
}

module.exports = {
  LINK_CODE_TTL_MS,
  LINK_CODE_PATTERN,
  hashCode,
  constantTimeEqualHex,
  issueLinkCode,
  consumeLinkCode,
  findLinkByExternal,
  listLinks,
  unlinkUser,
  unlinkExternal,
  updateSettings,
  setChatId,
  setDeliveryError,
  markProcessed,
  pruneExpired,
  resetAttemptLimiter
};
