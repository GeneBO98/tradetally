const express = require('express');
const router = express.Router();
const { authenticate, optionalAuth, requireAdmin } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const oauth2Controller = require('../controllers/oauth2.controller');
const { createRateLimiter } = require('../utils/rateLimit');
const { getClientIp } = require('../utils/clientIp');
const { isClientIdMetadataUrl } = require('../services/oauthClientRegistration.service');

// Dynamic Client Registration is unauthenticated. Limit per IP; Claude and
// ChatGPT prefer Client ID Metadata Documents, so DCR traffic is light.
const registrationLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.OAUTH_REGISTRATION_RATE_LIMIT_MAX, 10) || 30,
  message: 'Too many client registrations, please try again later.'
});

// An authorization request whose client_id is a Client ID Metadata Document
// URL makes us fetch that URL (once a user is signed in). Limit those per
// user so one account cannot turn the endpoint into an outbound fetcher.
// Other clients (the Discourse sign-in) are not counted.
const metadataClientLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.OAUTH_METADATA_CLIENT_RATE_LIMIT_MAX, 10) || 30,
  message: 'Too many authorization requests, please try again later.',
  skip: req => !isClientIdMetadataUrl(req.method === 'GET' ? req.query?.client_id : req.body?.client_id),
  keyGenerator: req => (req.user?.id ? `oauth-cimd-user:${req.user.id}` : `oauth-cimd-ip:${getClientIp(req)}`)
});

// Public OAuth2 endpoints (standard OAuth2 spec)
// These endpoints follow OAuth2 RFC 6749 specification

/**
 * GET /oauth/authorize
 * Authorization endpoint - initiates OAuth2 flow
 * Query params: response_type, client_id, redirect_uri, scope, state, code_challenge, code_challenge_method
 */
router.get('/authorize', optionalAuth, metadataClientLimiter, oauth2Controller.authorize);

/**
 * POST /oauth/authorize
 * User consent endpoint - approves or denies authorization
 * Body: client_id, redirect_uri, scope, state, code_challenge, code_challenge_method, approved
 */
router.post('/authorize', requireCsrf, authenticate, metadataClientLimiter, oauth2Controller.authorizeApprove);

/**
 * POST /oauth/token
 * Token endpoint - exchanges code for access token
 * Body: grant_type, code, redirect_uri, client_id, client_secret, code_verifier (for authorization_code)
 * Body: grant_type, refresh_token, client_id, client_secret (for refresh_token)
 */
router.post('/token', oauth2Controller.token);

/**
 * POST /oauth/register (advertised as /api/oauth/register)
 * Dynamic Client Registration (RFC 7591) for MCP clients. Public clients
 * with read scopes only.
 */
router.post('/register', registrationLimiter, oauth2Controller.register);

/**
 * GET /oauth/userinfo
 * UserInfo endpoint - returns user profile data
 * Requires: Bearer access token in Authorization header
 */
router.get('/userinfo', oauth2Controller.userinfo);

/**
 * GET /.well-known/openid-configuration
 * OpenID Connect Discovery endpoint
 * Returns OAuth2/OIDC metadata
 */
router.get('/.well-known/openid-configuration', oauth2Controller.openidConfiguration);

/**
 * POST /oauth/revoke
 * Token revocation endpoint
 * Body: token
 */
router.post('/revoke', oauth2Controller.revoke);

// Protected API endpoints for OAuth client management
// Application registration and management are restricted to administrators.

/**
 * GET /api/oauth/clients
 * List OAuth2 clients
 * Requires: Administrator
 */
router.get('/api/clients', requireAdmin, oauth2Controller.listClients);

/**
 * POST /api/oauth/clients
 * Register a new OAuth2 client
 * Requires: Administrator
 * Body: name, description, redirectUris, allowedScopes, logoUrl, websiteUrl, isTrusted
 */
router.post('/api/clients', requireAdmin, oauth2Controller.registerClient);

/**
 * DELETE /api/oauth/clients/:clientId
 * Delete an OAuth2 client
 * Requires: Administrator
 */
router.delete('/api/clients/:clientId', requireAdmin, oauth2Controller.deleteClient);

/**
 * GET /api/oauth/authorized-clients
 * Get list of OAuth clients the user has authorized
 * Requires: Authentication
 */
router.get('/api/authorized-clients', authenticate, oauth2Controller.getAuthorizedClients);

/**
 * DELETE /api/oauth/authorized-clients/:clientId
 * Revoke authorization for an OAuth client
 * Requires: Authentication
 */
router.delete('/api/authorized-clients/:clientId', authenticate, oauth2Controller.revokeAuthorization);

module.exports = router;
