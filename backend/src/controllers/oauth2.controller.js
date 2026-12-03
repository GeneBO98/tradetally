const oauth2Service = require('../services/oauth2.service');
const User = require('../models/User');
const fs = require('fs');
const path = require('path');
const { READ_SCOPES } = require('../utils/apiScopes');
const { getPublicBaseUrl } = require('../utils/publicBaseUrl');
const { hostLabel, isLoopbackUri } = require('../utils/oauthRedirectUri');
const {
  ClientRegistrationError,
  isClientIdMetadataUrl,
  registerDynamicClient,
  resolveMetadataDocumentClient
} = require('../services/oauthClientRegistration.service');
const {
  MCP_SCOPES,
  canonicalizeResource,
  getMcpResourceUrl,
  isMcpEnabled,
  isMcpResource
} = require('../services/mcp/mcpConfig');

const OIDC_DEFAULT_SCOPES = ['openid', 'profile', 'email'];
// Asks to keep a refresh token. ChatGPT only keeps (and uses) refresh tokens
// when it was granted; without it users sign in again when the hour-long
// access token expires. TradeTally issues refresh tokens either way.
const OFFLINE_ACCESS_SCOPE = 'offline_access';

function normalizePem(value = '') {
  return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
}

function readPemFromEnvOrFile(envVar, pathVar, defaultRelativePath) {
  const inlineValue = process.env[envVar];
  if (inlineValue && inlineValue.trim()) {
    return normalizePem(inlineValue.trim());
  }

  const filePath = process.env[pathVar] || path.join(__dirname, defaultRelativePath);
  return fs.readFileSync(filePath, 'utf8');
}

function getOAuthPrivateKey() {
  try {
    return readPemFromEnvOrFile(
      'OAUTH_PRIVATE_KEY',
      'OAUTH_PRIVATE_KEY_PATH',
      '../keys/oauth-private.pem'
    );
  } catch (error) {
    throw new Error(
      `OAuth private key not configured. Set OAUTH_PRIVATE_KEY or OAUTH_PRIVATE_KEY_PATH. (${error.message})`
    );
  }
}

function getOAuthPublicKey() {
  try {
    return readPemFromEnvOrFile(
      'OAUTH_PUBLIC_KEY',
      'OAUTH_PUBLIC_KEY_PATH',
      '../keys/oauth-public.pem'
    );
  } catch {
    // Fall back to deriving the public key from the configured private key.
    const crypto = require('crypto');
    const privateKey = getOAuthPrivateKey();
    return crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  }
}

function validatePkce(codeChallenge, codeChallengeMethod) {
  return oauth2Service.isValidCodeChallenge(codeChallenge, codeChallengeMethod);
}

/** Self-registered (DCR) and metadata-document clients. */
function isSelfRegistered(client) {
  return Boolean(client?.registration_type) && client.registration_type !== 'admin';
}

/**
 * Look up a client. A client_id that is an https URL is a Client ID Metadata
 * Document; it is fetched (or refreshed) only when `allowFetch` is set, i.e.
 * for an authenticated user, so anonymous requests cannot make us fetch URLs.
 */
async function resolveClient(clientId, { allowFetch = false } = {}) {
  if (typeof clientId !== 'string' || !clientId) return null;
  if (isClientIdMetadataUrl(clientId)) {
    if (!isMcpEnabled()) return null;
    if (!allowFetch) return oauth2Service.getClient(clientId);
    return resolveMetadataDocumentClient(clientId);
  }
  return oauth2Service.getClient(clientId);
}

/**
 * Scopes for an authorization request. Administrator-registered clients get
 * exactly what they ask for (or the OIDC defaults) and an unknown scope is
 * an error, as before. Self-registered clients may hold read scopes only;
 * anything else they ask for is dropped (RFC 6749 section 3.3 lets the
 * server narrow the request), and an empty request means the MCP scopes.
 * offline_access is kept when asked for, on top of the read scopes.
 */
function resolveRequestedScopes(client, scope) {
  const requested = Array.isArray(scope)
    ? scope.filter(item => typeof item === 'string')
    : (typeof scope === 'string' ? scope.split(' ').filter(Boolean) : []);

  if (isSelfRegistered(client)) {
    const allowed = client.allowed_scopes || [];
    const granted = [...new Set(requested.filter(item => allowed.includes(item)))];
    const scopes = granted.length ? granted : MCP_SCOPES.filter(item => allowed.includes(item));
    if (requested.includes(OFFLINE_ACCESS_SCOPE)) scopes.push(OFFLINE_ACCESS_SCOPE);
    return { scopes, valid: true };
  }

  const scopes = requested.length ? requested : OIDC_DEFAULT_SCOPES;
  return { scopes, valid: oauth2Service.validateScopes(client, scopes) };
}

/**
 * RFC 8707 resource for an authorization request. The MCP endpoint is the
 * only protected resource that accepts OAuth tokens, so a named resource
 * must be it. Tokens without a named resource are still bound to it when
 * they carry data scopes or come from a self-registered client.
 */
function resolveResource(req, client, rawResource, scopes) {
  if (rawResource !== undefined && rawResource !== null && rawResource !== '') {
    if (typeof rawResource !== 'string') {
      return { error: 'invalid_target', description: 'Exactly one resource may be requested' };
    }
    if (!isMcpEnabled() || !isMcpResource(req, rawResource)) {
      return { error: 'invalid_target', description: 'Unknown resource' };
    }
    return { resource: canonicalizeResource(getMcpResourceUrl(req)) };
  }

  if (isMcpEnabled() && (isSelfRegistered(client) || scopes.some(scope => READ_SCOPES.includes(scope)))) {
    return { resource: canonicalizeResource(getMcpResourceUrl(req)) };
  }
  return { resource: null };
}

/** Redirect back to the client, with the RFC 9207 `iss` parameter. */
function buildClientRedirect(req, redirectUri, params) {
  const redirectUrl = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      redirectUrl.searchParams.append(key, value);
    }
  }
  redirectUrl.searchParams.append('iss', getPublicBaseUrl(req));
  return redirectUrl.toString();
}

/**
 * The SPA calls the authorize endpoints through /api/oauth with XHR. A 302
 * there makes the browser fetch the client's callback in the background
 * instead of navigating, so the SPA always gets the URL as JSON and
 * navigates itself. Direct browser hits on /oauth/... keep the redirect.
 */
function sendClientRedirect(req, res, url) {
  if (req.baseUrl === '/api/oauth') {
    return res.json({ redirect_url: url });
  }
  const acceptHeader = req.headers.accept || '';
  if (acceptHeader.includes('text/html') || acceptHeader.includes('*/*')) {
    return res.redirect(url);
  }
  return res.json({ redirect_url: url });
}

/**
 * Unauthenticated authorization request. The SPA (XHR on /api/oauth) gets a
 * 401: its API client then sends the user to sign in and back to the consent
 * page. A 302 there would be followed in the background and hand the SPA the
 * login page's HTML, with a return URL pointing at this JSON endpoint.
 */
function sendLoginRequired(req, res) {
  if (req.baseUrl === '/api/oauth') {
    return res.status(401).json({ error: 'login_required', error_description: 'Sign in to continue' });
  }
  return res.redirect(`/login?return_url=${encodeURIComponent(req.originalUrl)}`);
}

function sendClientResolutionError(res, error) {
  if (error instanceof ClientRegistrationError) {
    return res.status(400).json({ error: 'invalid_client', error_description: error.description });
  }
  throw error;
}

function describeClientForConsent(client, redirectUri) {
  const selfRegistered = isSelfRegistered(client);
  return {
    name: client.name,
    description: client.description,
    // Self-registered clients choose their own logo; never load it.
    logo_url: selfRegistered ? null : client.logo_url,
    website_url: client.website_url,
    self_registered: selfRegistered,
    // MCP spec: the redirect URI hostname must be shown, with a warning when
    // it is a loopback address any local program could listen on.
    redirect_host: hostLabel(redirectUri),
    loopback_redirect: isLoopbackUri(redirectUri),
    client_id_host: isClientIdMetadataUrl(client.client_id) ? hostLabel(client.client_id) : null
  };
}

/**
 * GET /oauth/authorize
 * Authorization endpoint - displays consent screen or redirects with code
 */
const authorize = async (req, res) => {
  try {
    const {
      response_type,
      client_id,
      redirect_uri,
      scope,
      state,
      code_challenge,
      code_challenge_method,
      resource
    } = req.query;

    // Validate required parameters
    if (!response_type || response_type !== 'code') {
      return res.status(400).json({ error: 'invalid_request', error_description: 'response_type must be "code"' });
    }

    if (!client_id || !redirect_uri) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Missing required parameters' });
    }

    // Get client
    let client;
    try {
      client = await resolveClient(client_id, { allowFetch: Boolean(req.user) });
    } catch (error) {
      return sendClientResolutionError(res, error);
    }
    if (!client) {
      // A metadata-document client that has never been seen is fetched once
      // the user has signed in.
      if (!req.user && isMcpEnabled() && isClientIdMetadataUrl(client_id)) {
        return sendLoginRequired(req, res);
      }
      console.error('[OAuth] Client not found');
      return res.status(400).json({ error: 'invalid_client', error_description: 'Client not found' });
    }

    if (!oauth2Service.validateRedirectUri(client, redirect_uri)) {
      console.error('[OAuth] Redirect URI validation failed');
      return res.status(400).json({ error: 'invalid_request', error_description: 'Invalid redirect_uri' });
    }

    if (!validatePkce(code_challenge, code_challenge_method)) {
      return res.status(400).json({
        error: 'invalid_request',
        error_description: 'PKCE with code_challenge_method S256 is required'
      });
    }

    // Parse and validate scopes
    const { scopes: requestedScopes, valid } = resolveRequestedScopes(client, scope);
    if (!valid) {
      return res.status(400).json({ error: 'invalid_scope', error_description: 'Invalid scope requested' });
    }

    const resolvedResource = resolveResource(req, client, resource, requestedScopes);
    if (resolvedResource.error) {
      return res.status(400).json({ error: resolvedResource.error, error_description: resolvedResource.description });
    }

    // Check if user is authenticated
    if (!req.user) {
      return sendLoginRequired(req, res);
    }

    // Consent is skipped only for trusted clients, or when an earlier consent
    // covers every requested scope. A self-registered client redirecting to
    // a loopback address always asks: any local program can claim that URI.
    const existingConsent = await oauth2Service.getUserConsent(req.user.id, client_id);
    const consentCovers = Boolean(existingConsent) &&
      requestedScopes.every(item => (existingConsent.scopes || []).includes(item));
    const loopbackSelfRegistered = isSelfRegistered(client) && isLoopbackUri(redirect_uri);
    const needsConsent = !client.is_trusted && (!consentCovers || loopbackSelfRegistered);

    if (needsConsent) {
      // Return data for consent screen (SPA only)
      return res.json({
        needs_consent: true,
        client: describeClientForConsent(client, redirect_uri),
        scopes: requestedScopes,
        resource: resolvedResource.resource,
        state,
        redirect_uri
      });
    }

    // Generate authorization code
    const code = await oauth2Service.createAuthorizationCode({
      clientId: client.id,
      userId: req.user.id,
      redirectUri: redirect_uri,
      scopes: requestedScopes,
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
      nonce: req.query.nonce,  // Store nonce for OIDC
      resource: resolvedResource.resource
    });

    return sendClientRedirect(req, res, buildClientRedirect(req, redirect_uri, { code, state }));
  } catch (error) {
    console.error('Authorization error:', error);
    res.status(500).json({ error: 'server_error', error_description: 'Authorization request failed' });
  }
};

/**
 * POST /oauth/authorize
 * User approves or denies authorization
 */
const authorizeApprove = async (req, res) => {
  try {
    const {
      client_id,
      redirect_uri,
      scope,
      state,
      code_challenge,
      code_challenge_method,
      resource,
      approved
    } = req.body;

    if (!req.user) {
      return res.status(401).json({ error: 'unauthorized', error_description: 'User not authenticated' });
    }

    // Validate client and redirect_uri before any redirect to prevent open redirect
    let client;
    try {
      client = await resolveClient(client_id, { allowFetch: true });
    } catch (error) {
      return sendClientResolutionError(res, error);
    }
    if (!client) {
      return res.status(400).json({ error: 'invalid_client' });
    }

    if (!oauth2Service.validateRedirectUri(client, redirect_uri)) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Invalid redirect_uri' });
    }

    // User denied
    if (!approved) {
      return sendClientRedirect(req, res, buildClientRedirect(req, redirect_uri, {
        error: 'access_denied',
        error_description: 'User denied authorization',
        state
      }));
    }

    if (!validatePkce(code_challenge, code_challenge_method)) {
      return res.status(400).json({
        error: 'invalid_request',
        error_description: 'PKCE with code_challenge_method S256 is required'
      });
    }

    // Same scope rules as the GET: the consent must not grant more than the
    // client may hold.
    const { scopes, valid } = resolveRequestedScopes(client, scope);
    if (!valid) {
      return res.status(400).json({ error: 'invalid_scope', error_description: 'Invalid scope requested' });
    }

    const resolvedResource = resolveResource(req, client, resource, scopes);
    if (resolvedResource.error) {
      return res.status(400).json({ error: resolvedResource.error, error_description: resolvedResource.description });
    }

    // Save user consent
    await oauth2Service.createUserConsent(req.user.id, client_id, scopes);

    // Generate authorization code
    const code = await oauth2Service.createAuthorizationCode({
      clientId: client.id,
      userId: req.user.id,
      redirectUri: redirect_uri,
      scopes,
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
      resource: resolvedResource.resource
    });

    return sendClientRedirect(req, res, buildClientRedirect(req, redirect_uri, { code, state }));
  } catch (error) {
    console.error('Authorization approval error:', error);
    res.status(500).json({ error: 'server_error', error_description: 'Authorization request failed' });
  }
};

function readClientCredentials(req) {
  let clientId = req.body?.client_id;
  let clientSecret = req.body?.client_secret;

  // HTTP Basic Authentication (client_secret_basic)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Basic ')) {
    const credentials = Buffer.from(authHeader.substring(6), 'base64').toString('utf-8');
    const separator = credentials.indexOf(':');
    const basicClientId = separator >= 0 ? credentials.slice(0, separator) : credentials;
    const basicClientSecret = separator >= 0 ? credentials.slice(separator + 1) : '';
    clientId = basicClientId || clientId;
    clientSecret = basicClientSecret || clientSecret;
  }

  return {
    clientId: typeof clientId === 'string' ? clientId : null,
    clientSecret: typeof clientSecret === 'string' && clientSecret ? clientSecret : null
  };
}

/**
 * Confidential clients authenticate with their secret. Public clients
 * (token_endpoint_auth_method "none") send only client_id; PKCE binds the
 * code to them.
 */
async function authenticateTokenClient(clientId, clientSecret) {
  if (!clientId) return null;
  if (clientSecret) {
    return oauth2Service.verifyClientCredentials(clientId, clientSecret);
  }
  const client = await oauth2Service.getClient(clientId);
  return oauth2Service.isPublicClient(client) ? client : null;
}

/**
 * POST /oauth/token
 * Token endpoint - exchanges code for access token
 */
const token = async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');

    const { clientId: client_id, clientSecret: client_secret } = readClientCredentials(req);

    const {
      grant_type,
      code,
      redirect_uri,
      refresh_token,
      code_verifier,
      resource: resourceParam
    } = req.body;

    // Validate grant_type
    if (!grant_type || !['authorization_code', 'refresh_token'].includes(grant_type)) {
      return res.status(400).json({ error: 'unsupported_grant_type' });
    }

    // Verify client credentials
    const client = await authenticateTokenClient(client_id, client_secret);
    if (!client) {
      return res.status(401).json({ error: 'invalid_client' });
    }

    let resource = null;
    if (resourceParam !== undefined && resourceParam !== null && resourceParam !== '') {
      resource = typeof resourceParam === 'string' ? canonicalizeResource(resourceParam) : null;
      if (!resource) {
        return res.status(400).json({ error: 'invalid_target' });
      }
    }

    if (grant_type === 'authorization_code') {
      // Validate required parameters
      if (!code || !redirect_uri) {
        return res.status(400).json({ error: 'invalid_request' });
      }

      const authCode = await oauth2Service.verifyAuthorizationCode(
        code,
        client_id,
        redirect_uri,
        code_verifier,
        resource
      );

      const accessToken = await oauth2Service.createAccessToken({
        clientId: client.id,
        userId: authCode.user_id,
        scopes: authCode.scopes,
        resource: authCode.resource || null
      });

      const refreshToken = await oauth2Service.createRefreshToken({
        accessTokenId: accessToken.token_id,
        clientId: client.id,
        userId: authCode.user_id,
        scopes: authCode.scopes,
        resource: authCode.resource || null
      });

      const tokenResponse = {
        access_token: accessToken.access_token,
        token_type: accessToken.token_type,
        expires_in: accessToken.expires_in,
        refresh_token: refreshToken,
        scope: accessToken.scope
      };

      // OpenID Connect: an ID token only when the openid scope was granted.
      if ((authCode.scopes || []).includes('openid')) {
        try {
          tokenResponse.id_token = await buildIdToken(req, authCode, client_id);
        } catch (error) {
          console.error('[OAuth] Could not sign ID token:', error.message);
        }
      }

      return res.json(tokenResponse);
    } else if (grant_type === 'refresh_token') {
      // Validate required parameters
      if (!refresh_token) {
        return res.status(400).json({ error: 'invalid_request' });
      }

      // Public clients get a new refresh token on every refresh and the old
      // one stops working (OAuth 2.1 section 4.3.1).
      // Public clients authenticate with client_id alone, so they get no
      // legacy token scan (one bcrypt per stored token, open to anyone).
      const isPublic = oauth2Service.isPublicClient(client);
      const newAccessToken = await oauth2Service.refreshAccessToken(refresh_token, client_id, {
        rotate: isPublic,
        legacyLookup: !isPublic,
        resource
      });

      const refreshResponse = {
        access_token: newAccessToken.access_token,
        token_type: newAccessToken.token_type,
        expires_in: newAccessToken.expires_in,
        scope: newAccessToken.scope
      };
      if (newAccessToken.refresh_token) {
        refreshResponse.refresh_token = newAccessToken.refresh_token;
      }
      return res.json(refreshResponse);
    }
  } catch (error) {
    console.error('Token error:', error.message);
    if (error.oauthError === 'invalid_target') {
      return res.status(400).json({ error: 'invalid_target' });
    }
    return res.status(400).json({ error: 'invalid_grant' });
  }
};

async function buildIdToken(req, authCode, clientId) {
  const jwt = require('jsonwebtoken');
  const user = await User.findById(authCode.user_id);

  const idTokenPayload = {
    iss: getPublicBaseUrl(req),
    sub: user.id,
    aud: clientId,
    exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour
    iat: Math.floor(Date.now() / 1000),
    email: user.email,
    email_verified: user.is_verified || false,
    name: user.full_name || user.username,
    preferred_username: user.username
  };

  // Add nonce if it was in the authorization request (required for OIDC)
  if (authCode.nonce) {
    idTokenPayload.nonce = authCode.nonce;
  }

  // Sign ID token with RS256 using RSA private key
  return jwt.sign(idTokenPayload, getOAuthPrivateKey(), { algorithm: 'RS256' });
}

/**
 * POST /oauth/register
 * Dynamic Client Registration (RFC 7591) for MCP clients. Public clients
 * only; see oauthClientRegistration.service.js.
 */
const register = async (req, res) => {
  if (!isMcpEnabled()) {
    return res.status(404).json({ error: 'not_found' });
  }
  try {
    const registration = await registerDynamicClient(req.body);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json(registration);
  } catch (error) {
    if (error instanceof ClientRegistrationError) {
      return res.status(400).json({ error: error.error, error_description: error.description });
    }
    console.error('[OAuth] Client registration error:', error.message);
    return res.status(500).json({ error: 'server_error' });
  }
};

/**
 * GET /oauth/userinfo
 * User info endpoint - returns user profile data
 */
const userinfo = async (req, res) => {
  try {
    // Extract token from Authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'invalid_token' });
    }

    const token = authHeader.substring(7);

    // Verify access token
    const tokenData = await oauth2Service.verifyAccessToken(token);
    if (!tokenData) {
      return res.status(401).json({ error: 'invalid_token' });
    }

    // UserInfo is an OpenID Connect endpoint. A token without any identity
    // scope (e.g. a read-only MCP token) gets nothing here, not even the
    // custom claims below.
    const tokenScopes = Array.isArray(tokenData.scopes) ? tokenData.scopes : [];
    if (!OIDC_DEFAULT_SCOPES.some(item => tokenScopes.includes(item))) {
      res.set('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="openid"');
      return res.status(403).json({ error: 'insufficient_scope' });
    }

    // Get user data
    const user = await User.findById(tokenData.user_id);
    if (!user) {
      return res.status(404).json({ error: 'user_not_found' });
    }

    // Build response based on scopes
    const response = {};
    const scopes = tokenData.scopes || [];

    if (scopes.includes('openid') || scopes.includes('profile')) {
      response.sub = user.id;
      response.preferred_username = user.username;
    }

    if (scopes.includes('profile')) {
      response.name = user.full_name || user.username;
      response.username = user.username;
      response.updated_at = user.updated_at;
    }

    if (scopes.includes('email')) {
      response.email = user.email;
      response.email_verified = user.is_verified;
    }

    // Additional custom claims
    response.role = user.role;
    response.tier = user.tier;
    response.avatar_url = user.avatar_url || `https://ui-avatars.com/api/?name=${encodeURIComponent(user.username)}&size=200`;

    res.json(response);
  } catch (error) {
    console.error('Userinfo error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};

/**
 * POST /oauth/revoke
 * Revoke token endpoint (RFC 7009). Public clients identify themselves with
 * client_id only.
 */
const revoke = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ error: 'invalid_request' });
    }

    const { clientId, clientSecret } = readClientCredentials(req);
    if (!clientId) {
      return res.status(401).json({ error: 'invalid_client' });
    }

    const client = await authenticateTokenClient(clientId, clientSecret);
    if (!client) {
      return res.status(401).json({ error: 'invalid_client' });
    }

    await oauth2Service.revokeToken(token, client.client_id, {
      legacyLookup: !oauth2Service.isPublicClient(client)
    });

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Revoke error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};

/**
 * GET /api/oauth/clients
 * List OAuth2 clients (admin or owned)
 */
const listClients = async (req, res) => {
  try {
    const isAdmin = ['admin', 'owner'].includes(req.user.role);
    const createdBy = isAdmin ? null : req.user.id;

    const clients = await oauth2Service.listClients(createdBy);

    // Self-registered MCP clients (DCR / metadata documents) are not managed
    // here; there can be thousands of them.
    const adminClients = clients.filter(client => !client.registration_type || client.registration_type === 'admin');

    // Remove sensitive data
    const sanitizedClients = adminClients.map(client => ({
      id: client.id,
      client_id: client.client_id,
      name: client.name,
      description: client.description,
      redirect_uris: client.redirect_uris,
      allowed_scopes: client.allowed_scopes,
      logo_url: client.logo_url,
      website_url: client.website_url,
      is_trusted: client.is_trusted,
      created_at: client.created_at,
      updated_at: client.updated_at
    }));

    res.json({ clients: sanitizedClients });
  } catch (error) {
    console.error('List clients error:', error);
    res.status(500).json({ error: 'Failed to list OAuth clients' });
  }
};

/**
 * POST /api/oauth/clients
 * Register new OAuth2 client
 */
const registerClient = async (req, res) => {
  try {
    const { name, description, redirectUris, allowedScopes, logoUrl, websiteUrl, isTrusted } = req.body;

    // Validate required fields
    if (!name || !redirectUris || !Array.isArray(redirectUris) || redirectUris.length === 0) {
      return res.status(400).json({ error: 'Missing required fields: name and redirectUris' });
    }

    // Only admins can create trusted clients
    if (isTrusted && !['admin', 'owner'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Only administrators can create trusted clients' });
    }

    const client = await oauth2Service.registerClient({
      name,
      description,
      redirectUris,
      allowedScopes,
      logoUrl,
      websiteUrl,
      isTrusted: isTrusted && ['admin', 'owner'].includes(req.user.role)
    }, req.user.id);

    res.status(201).json({
      client: {
        client_id: client.client_id,
        client_secret: client.client_secret, // Only returned on creation
        name: client.name,
        description: client.description,
        redirect_uris: client.redirect_uris,
        allowed_scopes: client.allowed_scopes,
        created_at: client.created_at
      },
      message: 'OAuth2 client registered successfully. Save the client_secret - it will not be shown again.'
    });
  } catch (error) {
    console.error('Register client error:', error);
    res.status(500).json({ error: 'Failed to register OAuth client' });
  }
};

/**
 * DELETE /api/oauth/clients/:clientId
 * Delete OAuth2 client
 */
const deleteClient = async (req, res) => {
  try {
    const { clientId } = req.params;

    const deletedClient = await oauth2Service.deleteClient(clientId);

    if (!deletedClient) {
      return res.status(404).json({ error: 'Client not found or access denied' });
    }

    res.json({ message: 'OAuth client deleted successfully' });
  } catch (error) {
    console.error('Delete client error:', error);
    res.status(500).json({ error: 'Failed to delete OAuth client' });
  }
};

/**
 * GET /api/oauth/authorized-clients
 * Get user's authorized OAuth clients
 */
const getAuthorizedClients = async (req, res) => {
  try {
    const clients = await oauth2Service.getUserAuthorizedClients(req.user.id);

    res.json({ clients });
  } catch (error) {
    console.error('Get authorized clients error:', error);
    res.status(500).json({ error: 'Failed to get authorized clients' });
  }
};

/**
 * DELETE /api/oauth/authorized-clients/:clientId
 * Revoke authorization for a client
 */
const revokeAuthorization = async (req, res) => {
  try {
    const { clientId } = req.params;

    const revoked = await oauth2Service.revokeUserConsent(req.user.id, clientId);

    if (!revoked) {
      return res.status(404).json({ error: 'Authorization not found' });
    }

    res.json({ message: 'Authorization revoked successfully' });
  } catch (error) {
    console.error('Revoke authorization error:', error);
    res.status(500).json({ error: 'Failed to revoke authorization' });
  }
};

/**
 * Authorization server metadata shared by RFC 8414
 * (/.well-known/oauth-authorization-server) and OpenID Connect Discovery
 * (/.well-known/openid-configuration). MCP clients read either; Claude picks
 * a Client ID Metadata Document only when both
 * client_id_metadata_document_supported and "none" are advertised.
 */
function buildAuthorizationServerMetadata(req, { oidc = false } = {}) {
  const baseUrl = getPublicBaseUrl(req);
  const mcpEnabled = isMcpEnabled();

  const metadata = {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: mcpEnabled
      ? ['none', 'client_secret_post', 'client_secret_basic']
      : ['client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: mcpEnabled
      ? ['none', 'client_secret_post', 'client_secret_basic']
      : ['client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...OIDC_DEFAULT_SCOPES, OFFLINE_ACCESS_SCOPE, ...READ_SCOPES],
    authorization_response_iss_parameter_supported: true
  };

  if (mcpEnabled) {
    // nginx forwards /api/* to the backend but not /oauth/register.
    metadata.registration_endpoint = `${baseUrl}/api/oauth/register`;
    metadata.client_id_metadata_document_supported = true;
  }

  if (oidc) {
    Object.assign(metadata, {
      userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
      jwks_uri: `${baseUrl}/.well-known/jwks.json`,
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      claims_supported: [
        'sub',
        'name',
        'preferred_username',
        'email',
        'email_verified',
        'updated_at',
        'username',
        'role',
        'tier',
        'avatar_url'
      ]
    });
  }

  return metadata;
}

/**
 * GET /.well-known/openid-configuration
 * OpenID Connect Discovery endpoint
 */
const openidConfiguration = async (req, res) => {
  try {
    res.json(buildAuthorizationServerMetadata(req, { oidc: true }));
  } catch (error) {
    console.error('OpenID configuration error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};

/**
 * GET /.well-known/oauth-authorization-server
 * OAuth 2.0 Authorization Server Metadata (RFC 8414)
 */
const authorizationServerMetadata = async (req, res) => {
  try {
    res.json(buildAuthorizationServerMetadata(req, { oidc: false }));
  } catch (error) {
    console.error('Authorization server metadata error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};

/**
 * GET /.well-known/jwks.json
 * JWKS endpoint - returns public keys for JWT verification
 */
const jwks = async (req, res) => {
  try {
    const crypto = require('crypto');

    const publicKeyPem = getOAuthPublicKey();

    // Convert PEM to JWK format
    const publicKey = crypto.createPublicKey(publicKeyPem);
    const jwk = publicKey.export({ format: 'jwk' });

    // Add required JWK fields
    jwk.use = 'sig';
    jwk.alg = 'RS256';
    jwk.kid = 'oauth-rsa-key-1';

    res.json({
      keys: [jwk]
    });
  } catch (error) {
    console.error('JWKS error:', error);
    res.status(500).json({ error: 'server_error' });
  }
};




module.exports = {
  authorize,
  authorizeApprove,
  token,
  userinfo,
  revoke,
  listClients,
  registerClient,
  deleteClient,
  getAuthorizedClients,
  revokeAuthorization,
  openidConfiguration,
  authorizationServerMetadata,
  register,
  jwks
};
