// Revokes every credential that can act as the user without their password:
// browser/mobile refresh tokens, OAuth grants issued to connected apps (MCP
// clients and other integrations, including unexchanged authorization codes)
// and personal API keys. Access JWTs are
// revoked separately by bumping users.session_version.
//
// Used when the password changes, so someone who hijacked a session cannot
// keep access by minting a longer-lived credential before the user notices.

const db = require('../config/database');

/**
 * @param {string} userId
 * @param {string} reason recorded on refresh_tokens.revoked_reason
 * @param {object} [client] a transaction client; defaults to the pool
 * @returns {Promise<{refresh_tokens: number, oauth_access_tokens: number, oauth_refresh_tokens: number, oauth_authorization_codes: number, api_keys: number}>}
 */
async function revokeAllUserCredentials(userId, reason, client = db) {
  const refreshTokens = await client.query(
    `UPDATE refresh_tokens
        SET revoked_at = CURRENT_TIMESTAMP, revoked_reason = $2
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, reason]
  );

  // An authorization code issued before the change but not yet exchanged
  // would otherwise mint fresh OAuth tokens afterwards. Marking it used makes
  // the token endpoint reject it.
  const oauthCodes = await client.query(
    `UPDATE oauth_authorization_codes
        SET used_at = NOW()
      WHERE user_id = $1 AND used_at IS NULL`,
    [userId]
  );

  const oauthRefreshTokens = await client.query(
    `UPDATE oauth_refresh_tokens
        SET revoked_at = NOW()
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  );

  const oauthAccessTokens = await client.query(
    `UPDATE oauth_access_tokens
        SET revoked_at = NOW()
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  );

  const apiKeys = await client.query(
    `UPDATE api_keys
        SET is_active = false, revoked_at = CURRENT_TIMESTAMP
      WHERE user_id = $1 AND is_active = true`,
    [userId]
  );

  return {
    refresh_tokens: refreshTokens.rowCount || 0,
    oauth_access_tokens: oauthAccessTokens.rowCount || 0,
    oauth_refresh_tokens: oauthRefreshTokens.rowCount || 0,
    oauth_authorization_codes: oauthCodes.rowCount || 0,
    api_keys: apiKeys.rowCount || 0
  };
}

module.exports = { revokeAllUserCredentials };
