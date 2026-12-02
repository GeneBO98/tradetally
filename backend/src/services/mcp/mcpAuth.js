/**
 * Bearer authentication for the MCP endpoint.
 *
 * Accepts exactly two credential shapes, from the Authorization header only
 * (cookies are ignored so a browser session can never drive the endpoint):
 *   - API keys (tt_live_... / tt_test_...), with their scopes
 *   - OAuth access tokens issued by this server (<uuid>.<64 hex>) whose
 *     RFC 8707 resource is this MCP endpoint
 *
 * Session JWTs and any other token shape are rejected without a database
 * lookup. MCP authorization spec:
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
 */
const oauth2Service = require('../oauth2.service');
const TierService = require('../tierService');
const { findActiveUserForAuth } = require('../../middleware/auth');
const { resolveApiKeyIdentity } = require('../../middleware/apiKeyAuth');
const { resolveEffectiveScopes } = require('../../utils/apiScopes');
const { canonicalizeResource, getMcpResourceUrl } = require('./mcpConfig');

const API_KEY_PATTERN = /^tt_(live|test)_[A-Za-z0-9_-]{8,200}$/;
const OAUTH_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{64}$/i;

function extractBearer(req) {
  const header = req.get('authorization');
  if (typeof header === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return match ? match[1] : null;
  }
  // Clients configured with a static header (Cursor, Claude request headers)
  // may use X-API-Key instead.
  const apiKey = req.get('x-api-key');
  return typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
}

function unauthenticated(description, error = 'invalid_token') {
  return { ok: false, status: 401, error, description };
}

async function isPro(userId) {
  // 'pro' when billing is disabled (self-hosted), same as API keys.
  return (await TierService.getUserTier(userId)) === 'pro';
}

async function authenticateApiKey(rawKey) {
  const identity = await resolveApiKeyIdentity(rawKey);
  if (identity.error === 'API_KEY_TIER_REQUIRED') {
    // Valid key, owner no longer on Pro. Let the client connect and list
    // tools; every tool call explains the plan requirement. A 401 here would
    // only loop the client through sign-in.
    return {
      ok: true,
      identity: {
        user: null,
        method: 'api_key',
        scopes: [],
        tierBlocked: true,
        currentTier: identity.currentTier || 'free',
        // Rate limit per key, not per (shared) provider egress IP.
        credentialId: identity.apiKeyId
      }
    };
  }
  if (identity.error) {
    return unauthenticated('Invalid or expired API key');
  }
  return {
    ok: true,
    identity: {
      user: identity.user,
      method: 'api_key',
      scopes: identity.apiKey.effectiveScopes || resolveEffectiveScopes(identity.apiKey),
      tierBlocked: false,
      credentialId: identity.apiKey.id
    }
  };
}

async function authenticateOAuthToken(req, token) {
  const tokenData = await oauth2Service.verifyAccessToken(token);
  if (!tokenData) {
    return unauthenticated('Invalid or expired access token');
  }

  // Audience check: only tokens issued for this MCP endpoint.
  const expected = canonicalizeResource(getMcpResourceUrl(req));
  if (!tokenData.resource || canonicalizeResource(tokenData.resource) !== expected) {
    return unauthenticated('Access token was not issued for this resource');
  }

  const user = await findActiveUserForAuth(tokenData.user_id);
  if (!user || !user.is_active) {
    return unauthenticated('Access token owner is inactive');
  }

  const pro = await isPro(user.id);
  return {
    ok: true,
    identity: {
      user: pro ? user : null,
      method: 'oauth',
      scopes: Array.isArray(tokenData.scopes) ? tokenData.scopes : [],
      tierBlocked: !pro,
      currentTier: pro ? 'pro' : 'free',
      credentialId: tokenData.id
    }
  };
}

/**
 * @returns {Promise<{ok: true, identity: object} | {ok: false, status: number, error: string, description: string}>}
 */
async function authenticateMcpRequest(req) {
  const token = extractBearer(req);
  if (!token) {
    return { ok: false, status: 401, error: null, description: 'Authentication required' };
  }

  try {
    if (API_KEY_PATTERN.test(token)) {
      return await authenticateApiKey(token);
    }
    if (OAUTH_TOKEN_PATTERN.test(token)) {
      return await authenticateOAuthToken(req, token);
    }
    return unauthenticated('Unsupported access token');
  } catch (error) {
    // An infrastructure failure is not an authentication failure; a 401
    // would push the client into re-authorizing.
    console.error('[MCP] Authentication unavailable:', error.message);
    return { ok: false, status: 503, error: 'temporarily_unavailable', description: 'Authentication temporarily unavailable' };
  }
}

module.exports = {
  API_KEY_PATTERN,
  OAUTH_TOKEN_PATTERN,
  authenticateMcpRequest,
  extractBearer
};
