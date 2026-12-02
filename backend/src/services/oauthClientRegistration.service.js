/**
 * Self-service OAuth client registration for MCP clients.
 *
 * Two mechanisms, both producing public clients (no secret, PKCE S256 only)
 * that may request read scopes only:
 *
 * 1. Client ID Metadata Documents (preferred). The client_id is an https URL
 *    that serves a JSON document describing the client. We fetch it through
 *    the SSRF-safe outbound fetcher, validate it and cache it as a row in
 *    oauth_clients so consents and tokens can reference it.
 *    - MCP spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration
 *    - draft: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-00
 *    - Claude: https://claude.com/docs/connectors/building/authentication
 *    - ChatGPT: https://developers.openai.com/plugins/build/auth
 *
 * 2. Dynamic Client Registration (RFC 7591), deprecated in MCP 2026-07-28 but
 *    still the fallback for clients without CIMD.
 *    - https://datatracker.ietf.org/doc/html/rfc7591
 */
const crypto = require('crypto');
const db = require('../config/database');
const { READ_SCOPES } = require('../utils/apiScopes');
const { fetchWithValidatedRedirects } = require('../utils/urlSecurity');
const { isAllowedPublicClientRedirectUri, MAX_REDIRECT_URI_LENGTH } = require('../utils/oauthRedirectUri');

// Scopes a self-registered client may hold. Read-only.
const PUBLIC_CLIENT_SCOPES = Object.freeze([...READ_SCOPES]);

const MAX_CLIENT_ID_URL_LENGTH = 255; // oauth_clients.client_id is VARCHAR(255)
const MAX_METADATA_BYTES = 10 * 1024;
const METADATA_FETCH_TIMEOUT_MS = 5000;
const MIN_METADATA_TTL_MS = 5 * 60 * 1000;
const DEFAULT_METADATA_TTL_MS = 60 * 60 * 1000;
const MAX_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 100;
const STALE_DYNAMIC_CLIENT_DAYS = 30;

class ClientRegistrationError extends Error {
  constructor(error, description) {
    super(description);
    this.name = 'ClientRegistrationError';
    this.error = error;
    this.description = description;
  }
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return null;
  // Strip control characters and collapse whitespace; this text is shown on
  // the consent screen.
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxLength) : null;
}

function cleanHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI_LENGTH) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * A client_id is a metadata document URL when it is an https URL with a
 * path component (CIMD draft section 3).
 */
function isClientIdMetadataUrl(clientId) {
  if (typeof clientId !== 'string' || !clientId.startsWith('https://')) return false;
  if (clientId.length > MAX_CLIENT_ID_URL_LENGTH) return false;
  let url;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || clientId.includes('#')) return false;
  if (!url.pathname || url.pathname === '/') return false;
  // No dot segments: the URL must be used exactly as given.
  if (/(^|\/)\.\.?(\/|$)/.test(url.pathname)) return false;
  // WHATWG normalizes some forms (default port, case); require the given
  // string to already be in that form so the client_id comparison is exact.
  return url.toString() === clientId;
}

function validateRedirectUris(uris) {
  if (!Array.isArray(uris) || uris.length === 0) {
    throw new ClientRegistrationError('invalid_redirect_uri', 'redirect_uris must be a non-empty array');
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    throw new ClientRegistrationError('invalid_redirect_uri', `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed`);
  }
  const unique = [...new Set(uris)];
  for (const uri of unique) {
    if (!isAllowedPublicClientRedirectUri(uri)) {
      throw new ClientRegistrationError(
        'invalid_redirect_uri',
        'Each redirect URI must be https, or http on localhost / 127.0.0.1, without a fragment'
      );
    }
  }
  return unique;
}

/**
 * The client must be able to act as a public client with the authorization
 * code grant. ChatGPT's document names private_key_jwt as its preferred
 * method and lists "none" in token_endpoint_auth_methods_supported, so both
 * fields are consulted.
 */
function supportsPublicClientAuth(doc) {
  const methods = new Set();
  if (typeof doc.token_endpoint_auth_method === 'string') methods.add(doc.token_endpoint_auth_method);
  if (Array.isArray(doc.token_endpoint_auth_methods_supported)) {
    doc.token_endpoint_auth_methods_supported.forEach(method => methods.add(method));
  }
  // RFC 7591 default is client_secret_basic, but a metadata document has no
  // secret, so an absent method means a public client.
  return methods.size === 0 || methods.has('none');
}

function metadataTtlMs(cacheControl) {
  const match = /max-age=(\d+)/i.exec(String(cacheControl || ''));
  if (/no-store|no-cache/i.test(String(cacheControl || ''))) return MIN_METADATA_TTL_MS;
  const ttl = match ? Number(match[1]) * 1000 : DEFAULT_METADATA_TTL_MS;
  return Math.min(MAX_METADATA_TTL_MS, Math.max(MIN_METADATA_TTL_MS, ttl));
}

async function readLimitedJson(response) {
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_METADATA_BYTES) {
    throw new ClientRegistrationError('invalid_client', 'Client metadata document is too large');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ClientRegistrationError('invalid_client', 'Client metadata document is not valid JSON');
  }
}

/**
 * Fetch and validate a Client ID Metadata Document.
 * @returns {Promise<{doc: object, ttlMs: number}>}
 */
async function fetchClientMetadataDocument(clientId, { fetchImpl = null } = {}) {
  const fetch = fetchImpl || require('node-fetch');
  let response;
  try {
    response = await fetchWithValidatedRedirects(clientId, fetch, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeout: METADATA_FETCH_TIMEOUT_MS,
      size: MAX_METADATA_BYTES,
      compress: true
    }, {
      protocols: ['https:'],
      maxRedirects: 0
    });
  } catch (error) {
    if (error instanceof ClientRegistrationError) throw error;
    console.warn('[OAUTH] Client metadata document fetch failed:', error.code || error.name);
    throw new ClientRegistrationError('invalid_client', 'Client metadata document could not be fetched');
  }

  if (!response || response.status !== 200) {
    throw new ClientRegistrationError('invalid_client', 'Client metadata document could not be fetched');
  }

  let doc;
  try {
    doc = await readLimitedJson(response);
  } catch (error) {
    if (error instanceof ClientRegistrationError) throw error;
    throw new ClientRegistrationError('invalid_client', 'Client metadata document could not be read');
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ClientRegistrationError('invalid_client', 'Client metadata document must be a JSON object');
  }
  if (doc.client_id !== clientId) {
    throw new ClientRegistrationError('invalid_client', 'client_id in the metadata document does not match its URL');
  }
  if (!cleanText(doc.client_name, MAX_CLIENT_NAME_LENGTH)) {
    throw new ClientRegistrationError('invalid_client', 'Client metadata document must include client_name');
  }
  if (!supportsPublicClientAuth(doc)) {
    throw new ClientRegistrationError('invalid_client', 'Only public clients (token_endpoint_auth_method "none") are supported');
  }
  if (Array.isArray(doc.response_types) && !doc.response_types.includes('code')) {
    throw new ClientRegistrationError('invalid_client', 'The client must use response_type "code"');
  }
  if (Array.isArray(doc.grant_types) && !doc.grant_types.includes('authorization_code')) {
    throw new ClientRegistrationError('invalid_client', 'The client must use the authorization_code grant');
  }
  // Throws for unsafe redirect URIs.
  try {
    doc.redirect_uris = validateRedirectUris(doc.redirect_uris);
  } catch (error) {
    throw new ClientRegistrationError('invalid_client', `Client metadata document: ${error.description}`);
  }

  return { doc, ttlMs: metadataTtlMs(response.headers?.get?.('cache-control')) };
}

/**
 * Resolve a metadata-document client to an oauth_clients row, fetching the
 * document when it is not cached or the cache expired. Never call this for
 * an unauthenticated request: it makes an outbound fetch.
 */
async function resolveMetadataDocumentClient(clientId, options = {}) {
  if (!isClientIdMetadataUrl(clientId)) return null;

  const existing = await db.query('SELECT * FROM oauth_clients WHERE client_id = $1', [clientId]);
  const row = existing.rows[0] || null;
  if (row && row.registration_type !== 'metadata_document') {
    // An administrator registered this exact client_id; keep that client.
    return row;
  }
  if (row && row.metadata_expires_at && new Date(row.metadata_expires_at) > new Date()) {
    return row;
  }

  const { doc, ttlMs } = await fetchClientMetadataDocument(clientId, options);
  const expiresAt = new Date(Date.now() + ttlMs);
  const name = cleanText(doc.client_name, MAX_CLIENT_NAME_LENGTH);
  const websiteUrl = cleanHttpsUrl(doc.client_uri);

  // logo_uri is deliberately not stored: the consent page would load a
  // third-party image chosen by the client.
  const result = await db.query(
    `INSERT INTO oauth_clients (
       client_id, client_secret_hash, name, description, redirect_uris, allowed_scopes,
       logo_url, website_url, is_trusted, created_by,
       token_endpoint_auth_method, registration_type, metadata_expires_at
     )
     VALUES ($1, NULL, $2, NULL, $3, $4, NULL, $5, false, NULL, 'none', 'metadata_document', $6)
     ON CONFLICT (client_id) DO UPDATE SET
       name = EXCLUDED.name,
       redirect_uris = EXCLUDED.redirect_uris,
       allowed_scopes = EXCLUDED.allowed_scopes,
       website_url = EXCLUDED.website_url,
       metadata_expires_at = EXCLUDED.metadata_expires_at
     WHERE oauth_clients.registration_type = 'metadata_document'
     RETURNING *`,
    [clientId, name, doc.redirect_uris, PUBLIC_CLIENT_SCOPES, websiteUrl, expiresAt]
  );

  if (result.rows[0]) return result.rows[0];
  // Lost a race with an admin registration of the same id.
  const reread = await db.query('SELECT * FROM oauth_clients WHERE client_id = $1', [clientId]);
  return reread.rows[0] || null;
}

/**
 * RFC 7591 registration. Always produces a public client: a requested
 * secret-based token_endpoint_auth_method is replaced with "none" in the
 * response, which RFC 7591 section 3.2.1 allows (the client must use the
 * returned metadata).
 */
async function registerDynamicClient(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ClientRegistrationError('invalid_client_metadata', 'Registration request must be a JSON object');
  }

  const redirectUris = validateRedirectUris(body.redirect_uris);

  const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length
    ? body.grant_types
    : ['authorization_code', 'refresh_token'];
  if (!grantTypes.includes('authorization_code')) {
    throw new ClientRegistrationError('invalid_client_metadata', 'grant_types must include authorization_code');
  }
  const supportedGrants = grantTypes.filter(grant => ['authorization_code', 'refresh_token'].includes(grant));

  const responseTypes = Array.isArray(body.response_types) && body.response_types.length ? body.response_types : ['code'];
  if (!responseTypes.includes('code')) {
    throw new ClientRegistrationError('invalid_client_metadata', 'response_types must include code');
  }

  const requestedScopes = typeof body.scope === 'string'
    ? body.scope.split(/\s+/).filter(Boolean)
    : [];
  const scopes = requestedScopes.filter(scope => PUBLIC_CLIENT_SCOPES.includes(scope));
  const allowedScopes = [...PUBLIC_CLIENT_SCOPES];

  const name = cleanText(body.client_name, MAX_CLIENT_NAME_LENGTH) || 'MCP client';
  const websiteUrl = cleanHttpsUrl(body.client_uri);
  const clientId = `mcp_${crypto.randomBytes(16).toString('hex')}`;

  const result = await db.query(
    `INSERT INTO oauth_clients (
       client_id, client_secret_hash, name, description, redirect_uris, allowed_scopes,
       logo_url, website_url, is_trusted, created_by,
       token_endpoint_auth_method, registration_type
     )
     VALUES ($1, NULL, $2, NULL, $3, $4, NULL, $5, false, NULL, 'none', 'dynamic')
     RETURNING client_id, name, redirect_uris, website_url, created_at`,
    [clientId, name, redirectUris, allowedScopes, websiteUrl]
  );
  const row = result.rows[0];

  const response = {
    client_id: row.client_id,
    client_id_issued_at: Math.floor(new Date(row.created_at || Date.now()).getTime() / 1000),
    client_name: row.name,
    redirect_uris: row.redirect_uris,
    grant_types: supportedGrants,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: (scopes.length ? scopes : allowedScopes).join(' ')
  };
  if (row.website_url) response.client_uri = row.website_url;
  if (typeof body.application_type === 'string' && ['web', 'native'].includes(body.application_type)) {
    response.application_type = body.application_type;
  }
  return response;
}

/**
 * Delete self-registered clients unused for `days`: no live refresh token,
 * access token or pending authorization code. Claude registers a new client
 * on every fresh DCR connection, so these accumulate. A metadata-document
 * client counts as used when its document was last fetched (that happens on
 * every authorization request after the cache expires), not when first seen.
 */
async function cleanupStaleSelfRegisteredClients(days = STALE_DYNAMIC_CLIENT_DAYS) {
  const result = await db.query(
    `DELETE FROM oauth_clients c
     WHERE c.registration_type IN ('dynamic', 'metadata_document')
       AND GREATEST(c.created_at, COALESCE(c.metadata_expires_at, c.created_at)) < NOW() - ($1 * INTERVAL '1 day')
       -- A dynamic client is one connection; its consent is useless once its
       -- tokens are gone. Shared metadata-document clients keep consents.
       AND (c.registration_type = 'dynamic' OR NOT EXISTS (SELECT 1 FROM oauth_user_consents uc WHERE uc.client_id = c.id))
       AND NOT EXISTS (
         SELECT 1 FROM oauth_refresh_tokens rt
         WHERE rt.client_id = c.id AND rt.revoked_at IS NULL AND rt.expires_at > NOW()
       )
       AND NOT EXISTS (
         SELECT 1 FROM oauth_access_tokens at
         WHERE at.client_id = c.id AND at.revoked_at IS NULL AND at.expires_at > NOW()
       )
       AND NOT EXISTS (
         SELECT 1 FROM oauth_authorization_codes ac
         WHERE ac.client_id = c.id AND ac.used_at IS NULL AND ac.expires_at > NOW()
       )`,
    [days]
  );
  return result.rowCount || 0;
}

module.exports = {
  ClientRegistrationError,
  PUBLIC_CLIENT_SCOPES,
  cleanupStaleSelfRegisteredClients,
  fetchClientMetadataDocument,
  isClientIdMetadataUrl,
  registerDynamicClient,
  resolveMetadataDocumentClient,
  validateRedirectUris
};
