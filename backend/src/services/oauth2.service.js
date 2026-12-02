const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../config/database');
const { uuidv4 } = require('../utils/uuid');
const { redirectUriMatches } = require('../utils/oauthRedirectUri');

/**
 * RFC 8707 section 2: a resource the grant was not issued for is
 * invalid_target, not invalid_grant (which clients read as "sign in again").
 */
function invalidTargetError() {
  const error = new Error('Resource mismatch');
  error.oauthError = 'invalid_target';
  return error;
}

class OAuth2Service {
  constructor() {
    this.AUTHORIZATION_CODE_EXPIRE = 10 * 60 * 1000; // 10 minutes
    this.ACCESS_TOKEN_EXPIRE = process.env.OAUTH2_ACCESS_TOKEN_EXPIRE || '1h';
    this.REFRESH_TOKEN_EXPIRE = process.env.OAUTH2_REFRESH_TOKEN_EXPIRE || '30d';
  }

  /**
   * Generate a random secure token
   */
  generateSecureToken(length = 32) {
    return crypto.randomBytes(length).toString('hex');
  }

  splitOpaqueToken(token) {
    if (typeof token !== 'string') return null;
    const separatorIndex = token.indexOf('.');
    if (separatorIndex <= 0 || separatorIndex === token.length - 1) {
      return null;
    }

    return {
      id: token.slice(0, separatorIndex),
      secret: token.slice(separatorIndex + 1)
    };
  }

  isOpaqueTokenId(id) {
    return /^[0-9a-f-]{36}$/i.test(id);
  }

  /**
   * Hash a token using bcrypt
   */
  async hashToken(token) {
    return await bcrypt.hash(token, 10);
  }

  /**
   * Verify a token against its hash
   */
  async verifyToken(token, hash) {
    return await bcrypt.compare(token, hash);
  }

  /**
   * Generate PKCE code challenge
   */
  generateCodeChallenge(codeVerifier, method = 'S256') {
    if (method !== 'S256') {
      throw new Error('Unsupported PKCE code challenge method');
    }
    return crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
  }

  /**
   * Verify PKCE code challenge
   */
  verifyCodeChallenge(codeVerifier, codeChallenge, method = 'S256') {
    if (!this.isValidCodeVerifier(codeVerifier) || !this.isValidCodeChallenge(codeChallenge, method)) {
      return false;
    }
    const computedChallenge = this.generateCodeChallenge(codeVerifier, method);
    return crypto.timingSafeEqual(Buffer.from(computedChallenge), Buffer.from(codeChallenge));
  }

  isValidCodeVerifier(codeVerifier) {
    return typeof codeVerifier === 'string' &&
      /^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier);
  }

  isValidCodeChallenge(codeChallenge, method) {
    return method === 'S256' && typeof codeChallenge === 'string' &&
      /^[A-Za-z0-9_-]{43}$/.test(codeChallenge);
  }

  /**
   * Register a new OAuth2 client
   */
  async registerClient(data, createdBy) {
    const clientId = this.generateSecureToken(16);
    const clientSecret = this.generateSecureToken(32);
    const clientSecretHash = await this.hashToken(clientSecret);

    const query = `
      INSERT INTO oauth_clients (
        client_id, client_secret_hash, name, description,
        redirect_uris, allowed_scopes, logo_url, website_url,
        is_trusted, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `;

    const result = await db.query(query, [
      clientId,
      clientSecretHash,
      data.name,
      data.description || null,
      data.redirectUris,
      data.allowedScopes || ['openid', 'profile', 'email'],
      data.logoUrl || null,
      data.websiteUrl || null,
      data.isTrusted || false,
      createdBy
    ]);

    return {
      ...result.rows[0],
      client_secret: clientSecret // Return plain secret only on creation
    };
  }

  /**
   * Get OAuth2 client by client_id
   */
  async getClient(clientId) {
    const query = 'SELECT * FROM oauth_clients WHERE client_id = $1';
    const result = await db.query(query, [clientId]);
    return result.rows[0] || null;
  }

  /**
   * Verify client credentials
   */
  async verifyClientCredentials(clientId, clientSecret) {
    const client = await this.getClient(clientId);
    if (!client) return null;
    // Public clients have no secret to verify against.
    if (!client.client_secret_hash || typeof clientSecret !== 'string' || !clientSecret) return null;

    const isValid = await this.verifyToken(clientSecret, client.client_secret_hash);
    return isValid ? client : null;
  }

  /**
   * Validate redirect URI
   */
  validateRedirectUri(client, redirectUri) {
    // Exact match, plus port-agnostic matching for loopback http redirects
    // (RFC 8252 section 7.3) used by native MCP clients.
    return (client.redirect_uris || []).some(registered => redirectUriMatches(registered, redirectUri));
  }

  /**
   * Public clients (no secret) authenticate at the token endpoint with PKCE
   * only: self-registered MCP clients and Client ID Metadata Document clients.
   */
  isPublicClient(client) {
    return Boolean(client) && client.token_endpoint_auth_method === 'none';
  }

  /**
   * Validate requested scopes
   */
  validateScopes(client, requestedScopes) {
    if (!requestedScopes || requestedScopes.length === 0) {
      return true;
    }
    return requestedScopes.every(scope => client.allowed_scopes.includes(scope));
  }

  /**
   * Create authorization code
   */
  async createAuthorizationCode(data) {
    if (!this.isValidCodeChallenge(data.codeChallenge, data.codeChallengeMethod)) {
      throw new Error('PKCE S256 code challenge required');
    }

    const code = this.generateSecureToken(32);
    const expiresAt = new Date(Date.now() + this.AUTHORIZATION_CODE_EXPIRE);

    const query = `
      INSERT INTO oauth_authorization_codes (
        code, client_id, user_id, redirect_uri, scopes,
        code_challenge, code_challenge_method, nonce, expires_at, resource
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `;

    await db.query(query, [
      code,
      data.clientId,
      data.userId,
      data.redirectUri,
      data.scopes,
      data.codeChallenge,
      data.codeChallengeMethod,
      data.nonce || null,
      expiresAt,
      data.resource || null
    ]);

    return code;
  }

  /**
   * Verify and consume authorization code
   */
  async verifyAuthorizationCode(code, clientId, redirectUri, codeVerifier = null, resource = null) {
    const query = `
      SELECT * FROM oauth_authorization_codes
      WHERE code = $1 AND client_id = (
        SELECT id FROM oauth_clients WHERE client_id = $2
      )
    `;

    const result = await db.query(query, [code, clientId]);
    const authCode = result.rows[0];

    if (!authCode) {
      throw new Error('Invalid authorization code');
    }

    if (authCode.used_at) {
      throw new Error('Authorization code already used');
    }

    if (new Date() > new Date(authCode.expires_at)) {
      throw new Error('Authorization code expired');
    }

    if (authCode.redirect_uri !== redirectUri) {
      throw new Error('Redirect URI mismatch');
    }

    // PKCE is mandatory. This intentionally rejects legacy unconsumed codes
    // that were issued without an S256 challenge.
    if (!this.isValidCodeChallenge(authCode.code_challenge, authCode.code_challenge_method) ||
        !this.verifyCodeChallenge(codeVerifier, authCode.code_challenge, authCode.code_challenge_method)) {
      throw new Error('Invalid authorization code');
    }

    // RFC 8707: a resource named at the token endpoint must be the one the
    // code was issued for. A code issued without one (OIDC sign-in) cannot
    // be redeemed for a resource.
    if (resource && resource !== authCode.resource) {
      throw invalidTargetError();
    }

    // Mark code as used. Only the request that flips used_at may redeem it,
    // so two concurrent exchanges of the same code cannot both get tokens.
    const consumed = await db.query(
      'UPDATE oauth_authorization_codes SET used_at = NOW() WHERE id = $1 AND used_at IS NULL RETURNING id',
      [authCode.id]
    );
    if (!consumed.rows || consumed.rows.length === 0) {
      throw new Error('Authorization code already used');
    }

    return authCode;
  }

  /**
   * Create access token
   */
  async createAccessToken(data, executor = db) {
    const secret = this.generateSecureToken(32);
    const tokenHash = await this.hashToken(secret);

    // Parse expiry time (e.g., '1h', '30m')
    const expiresAt = this.parseExpiry(this.ACCESS_TOKEN_EXPIRE);

    const query = `
      INSERT INTO oauth_access_tokens (
        token_hash, client_id, user_id, scopes, expires_at, resource
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id, expires_at
    `;

    const result = await executor.query(query, [
      tokenHash,
      data.clientId,
      data.userId,
      data.scopes,
      expiresAt,
      data.resource || null
    ]);

    return {
      access_token: `${result.rows[0].id}.${secret}`,
      token_type: 'Bearer',
      expires_in: Math.floor((expiresAt - Date.now()) / 1000),
      scope: data.scopes.join(' '),
      token_id: result.rows[0].id
    };
  }

  /**
   * Create refresh token
   */
  async createRefreshToken(data, executor = db) {
    const secret = this.generateSecureToken(32);
    const tokenHash = await this.hashToken(secret);

    const expiresAt = this.parseExpiry(this.REFRESH_TOKEN_EXPIRE);

    const query = `
      INSERT INTO oauth_refresh_tokens (
        token_hash, access_token_id, client_id, user_id, scopes, expires_at, resource, family_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id
    `;

    const result = await executor.query(query, [
      tokenHash,
      data.accessTokenId,
      data.clientId,
      data.userId,
      data.scopes,
      expiresAt,
      data.resource || null,
      // Rotated tokens carry their grant's first refresh token id (the
      // family), so a replayed ancestor can revoke the whole grant.
      data.familyId || null
    ]);

    return `${result.rows[0].id}.${secret}`;
  }

  /**
   * Verify access token
   */
  async verifyAccessToken(token) {
    const tokenParts = this.splitOpaqueToken(token);

    if (tokenParts) {
      if (!this.isOpaqueTokenId(tokenParts.id)) {
        return null;
      }

      const directResult = await db.query(
        `
          SELECT at.*, u.email, u.username, u.full_name, u.role
          FROM oauth_access_tokens at
          JOIN users u ON at.user_id = u.id
          WHERE at.id = $1
            AND at.revoked_at IS NULL
            AND at.expires_at > NOW()
          LIMIT 1
        `,
        [tokenParts.id]
      );

      const directMatch = directResult.rows[0];
      if (!directMatch) {
        return null;
      }

      const isValidDirectToken = await this.verifyToken(tokenParts.secret, directMatch.token_hash);
      return isValidDirectToken ? directMatch : null;
    }

    const query = `
      SELECT at.*, u.email, u.username, u.full_name, u.role
      FROM oauth_access_tokens at
      JOIN users u ON at.user_id = u.id
      WHERE at.revoked_at IS NULL
        AND at.expires_at > NOW()
    `;

    const result = await db.query(query);

    for (const row of result.rows) {
      const isValid = await this.verifyToken(token, row.token_hash);
      if (isValid) {
        return row;
      }
    }

    return null;
  }

  /**
   * Issue a new access token for a refresh token. With `rotate` (required
   * for public clients, OAuth 2.1 section 4.3.1) the refresh token is
   * single-use: it is revoked and a new one is returned as `refresh_token`.
   * A `resource` named on the refresh request must match the token's.
   */
  async issueFromRefreshRow(row, { rotate = false, resource = null } = {}) {
    if (resource && resource !== row.resource) {
      throw invalidTargetError();
    }

    const tokenData = {
      clientId: row.client_id,
      userId: row.user_id,
      scopes: row.scopes,
      resource: row.resource || null
    };

    if (!rotate) {
      const accessToken = await this.createAccessToken(tokenData);
      await db.query(
        'UPDATE oauth_refresh_tokens SET access_token_id = $1 WHERE id = $2',
        [accessToken.token_id, row.id]
      );
      return accessToken;
    }

    // Single-use: only the request that flips revoked_at gets new tokens, so
    // a replayed refresh token cannot fork the grant. One transaction, so a
    // failure after the old token is revoked rolls the revocation back
    // instead of leaving the client without a working refresh token.
    return db.withTransaction(async client => {
      const revoked = await client.query(
        'UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING id',
        [row.id]
      );
      if (!revoked.rows || revoked.rows.length === 0) {
        throw new Error('Invalid refresh token');
      }

      const accessToken = await this.createAccessToken(tokenData, client);
      const newRefreshToken = await this.createRefreshToken({
        ...tokenData,
        accessTokenId: accessToken.token_id,
        familyId: row.family_id || row.id
      }, client);

      return { ...accessToken, refresh_token: newRefreshToken };
    });
  }

  /**
   * Revoke every refresh token of a rotated grant and the access tokens
   * issued with them, in one statement. The family is the grant's first
   * refresh token id.
   */
  async revokeRefreshFamily(row) {
    await db.query(
      `WITH family AS (
         UPDATE oauth_refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE (id = $1 OR family_id = $1) AND client_id = $2
         RETURNING access_token_id
       )
       UPDATE oauth_access_tokens SET revoked_at = NOW()
       WHERE id IN (SELECT access_token_id FROM family) AND revoked_at IS NULL`,
      [row.family_id || row.id, row.client_id]
    );
  }

  /**
   * Verify refresh token and create new access token.
   *
   * options.rotate (public clients): a revoked refresh token that is
   * presented again means it leaked, so the whole grant is revoked
   * (RFC 9700 section 4.14.2).
   * options.legacyLookup (default true): allow tokens without the
   * "<id>.<secret>" shape, found by comparing against every active token of
   * the client. Public clients only ever hold the new shape, and the scan
   * costs one bcrypt per stored token, so they pass false.
   */
  async refreshAccessToken(refreshToken, clientId, options = {}) {
    const { legacyLookup = true, ...issueOptions } = options;
    const tokenParts = this.splitOpaqueToken(refreshToken);

    if (tokenParts) {
      if (!this.isOpaqueTokenId(tokenParts.id)) {
        throw new Error('Invalid refresh token');
      }

      const directResult = await db.query(
        `
          SELECT rt.*, c.client_id AS public_client_id
          FROM oauth_refresh_tokens rt
          JOIN oauth_clients c ON rt.client_id = c.id
          WHERE rt.id = $1
            AND c.client_id = $2
            AND rt.expires_at > NOW()
          LIMIT 1
        `,
        [tokenParts.id, clientId]
      );

      const directMatch = directResult.rows[0];
      // Without rotation a revoked token is simply invalid (checked before
      // the hash comparison, as before).
      if (!directMatch || (directMatch.revoked_at && !issueOptions.rotate)) {
        throw new Error('Invalid refresh token');
      }

      const isValidDirectToken = await this.verifyToken(tokenParts.secret, directMatch.token_hash);
      if (!isValidDirectToken) {
        throw new Error('Invalid refresh token');
      }

      if (directMatch.revoked_at) {
        await this.revokeRefreshFamily(directMatch);
        throw new Error('Refresh token reuse detected');
      }

      return this.issueFromRefreshRow(directMatch, issueOptions);
    }

    if (!legacyLookup) {
      throw new Error('Invalid refresh token');
    }

    const query = `
      SELECT rt.*, c.client_id AS public_client_id
      FROM oauth_refresh_tokens rt
      JOIN oauth_clients c ON rt.client_id = c.id
      WHERE c.client_id = $1
        AND rt.revoked_at IS NULL
        AND rt.expires_at > NOW()
    `;

    const result = await db.query(query, [clientId]);

    for (const row of result.rows) {
      const isValid = await this.verifyToken(refreshToken, row.token_hash);
      if (isValid) {
        return this.issueFromRefreshRow(row, issueOptions);
      }
    }

    throw new Error('Invalid refresh token');
  }

  /**
   * Revoke token
   */
  async revokeToken(token, clientId, { legacyLookup = true } = {}) {
    const tokenParts = this.splitOpaqueToken(token);

    if (tokenParts) {
      if (!this.isOpaqueTokenId(tokenParts.id)) {
        return false;
      }

      const accessResult = await db.query(
        `
          SELECT at.id, at.token_hash
          FROM oauth_access_tokens at
          JOIN oauth_clients c ON at.client_id = c.id
          WHERE at.id = $1
            AND c.client_id = $2
            AND at.revoked_at IS NULL
          LIMIT 1
        `,
        [tokenParts.id, clientId]
      );

      const accessToken = accessResult.rows[0];
      if (accessToken && await this.verifyToken(tokenParts.secret, accessToken.token_hash)) {
        await db.query(
          'UPDATE oauth_access_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
          [accessToken.id]
        );
        await db.query(
          'UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE access_token_id = $1 AND revoked_at IS NULL',
          [accessToken.id]
        );
        return true;
      }

      const refreshResult = await db.query(
        `
          SELECT rt.id, rt.token_hash, rt.access_token_id
          FROM oauth_refresh_tokens rt
          JOIN oauth_clients c ON rt.client_id = c.id
          WHERE rt.id = $1
            AND c.client_id = $2
            AND rt.revoked_at IS NULL
          LIMIT 1
        `,
        [tokenParts.id, clientId]
      );

      const refreshToken = refreshResult.rows[0];
      if (refreshToken && await this.verifyToken(tokenParts.secret, refreshToken.token_hash)) {
        await db.query(
          'UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
          [refreshToken.id]
        );
        if (refreshToken.access_token_id) {
          await db.query(
            'UPDATE oauth_access_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
            [refreshToken.access_token_id]
          );
        }
        return true;
      }

      return false;
    }

    // Public clients never hold legacy tokens; see refreshAccessToken.
    if (!legacyLookup) {
      return false;
    }

    // Legacy token fallback: scan only the requesting client's active tokens.
    const legacyAccessResult = await db.query(
      `
        SELECT at.id, at.token_hash
        FROM oauth_access_tokens at
        JOIN oauth_clients c ON at.client_id = c.id
        WHERE c.client_id = $1
          AND at.revoked_at IS NULL
      `,
      [clientId]
    );

    for (const row of legacyAccessResult.rows) {
      if (await this.verifyToken(token, row.token_hash)) {
        await db.query(
          'UPDATE oauth_access_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
          [row.id]
        );
        await db.query(
          'UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE access_token_id = $1 AND revoked_at IS NULL',
          [row.id]
        );
        return true;
      }
    }

    const legacyRefreshResult = await db.query(
      `
        SELECT rt.id, rt.token_hash, rt.access_token_id
        FROM oauth_refresh_tokens rt
        JOIN oauth_clients c ON rt.client_id = c.id
        WHERE c.client_id = $1
          AND rt.revoked_at IS NULL
      `,
      [clientId]
    );

    for (const row of legacyRefreshResult.rows) {
      if (await this.verifyToken(token, row.token_hash)) {
        await db.query(
          'UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
          [row.id]
        );
        if (row.access_token_id) {
          await db.query(
            'UPDATE oauth_access_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
            [row.access_token_id]
          );
        }
        return true;
      }
    }

    return false;
  }

  /**
   * Get or create user consent
   */
  async getUserConsent(userId, clientId) {
    const query = `
      SELECT uc.*, c.name as client_name
      FROM oauth_user_consents uc
      JOIN oauth_clients c ON uc.client_id = c.id
      WHERE uc.user_id = $1 AND c.client_id = $2
    `;

    const result = await db.query(query, [userId, clientId]);
    return result.rows[0] || null;
  }

  /**
   * Create or update user consent
   */
  async createUserConsent(userId, clientId, scopes) {
    const clientQuery = 'SELECT id FROM oauth_clients WHERE client_id = $1';
    const clientResult = await db.query(clientQuery, [clientId]);

    if (clientResult.rows.length === 0) {
      throw new Error('Client not found');
    }

    const clientUuid = clientResult.rows[0].id;

    const query = `
      INSERT INTO oauth_user_consents (user_id, client_id, scopes)
      VALUES ($1, $2, $3)
      ON CONFLICT (user_id, client_id)
      DO UPDATE SET scopes = $3, updated_at = NOW()
      RETURNING *
    `;

    const result = await db.query(query, [userId, clientUuid, scopes]);
    return result.rows[0];
  }

  /**
   * Revoke user consent
   */
  async revokeUserConsent(userId, clientId) {
    const query = `
      DELETE FROM oauth_user_consents
      WHERE user_id = $1 AND client_id = (
        SELECT id FROM oauth_clients WHERE client_id = $2
      )
    `;

    const result = await db.query(query, [userId, clientId]);
    return result.rowCount > 0;
  }

  /**
   * Get user's authorized clients
   */
  async getUserAuthorizedClients(userId) {
    const query = `
      SELECT c.*, uc.scopes, uc.updated_at as authorized_at
      FROM oauth_user_consents uc
      JOIN oauth_clients c ON uc.client_id = c.id
      WHERE uc.user_id = $1
      ORDER BY uc.updated_at DESC
    `;

    const result = await db.query(query, [userId]);
    return result.rows;
  }

  /**
   * List all clients (admin only)
   */
  async listClients(createdBy = null) {
    let query = 'SELECT * FROM oauth_clients';
    const values = [];

    if (createdBy) {
      query += ' WHERE created_by = $1';
      values.push(createdBy);
    }

    query += ' ORDER BY created_at DESC';

    const result = await db.query(query, values);
    return result.rows;
  }

  /**
   * Delete client
   */
  async deleteClient(clientId) {
    const query = `
      DELETE FROM oauth_clients
      WHERE client_id = $1
      RETURNING *
    `;

    const result = await db.query(query, [clientId]);
    return result.rows[0] || null;
  }

  /**
   * Parse expiry time string to Date
   */
  parseExpiry(expiry) {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) {
      throw new Error('Invalid expiry format');
    }

    const [, value, unit] = match;
    const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    const milliseconds = parseInt(value) * multipliers[unit];

    return new Date(Date.now() + milliseconds);
  }

  /**
   * Clean up expired tokens and codes
   */
  async cleanupExpired() {
    await db.query('DELETE FROM oauth_authorization_codes WHERE expires_at < NOW()');
    // Expired refresh tokens first, revoked or not: rotation leaves a revoked
    // row behind on every refresh (kept until expiry for reuse detection).
    await db.query('DELETE FROM oauth_refresh_tokens WHERE expires_at < NOW()');
    // oauth_refresh_tokens.access_token_id cascades on delete, so an expired
    // access token is kept while a refresh token still points at it;
    // deleting it would delete a live 30-day refresh token with it.
    await db.query(
      `DELETE FROM oauth_access_tokens at
       WHERE at.expires_at < NOW()
         AND at.revoked_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens rt WHERE rt.access_token_id = at.id)`
    );
  }
}

module.exports = new OAuth2Service();
