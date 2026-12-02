/**
 * Notion REST client for export sync (public integration OAuth).
 *
 * Docs (verified Dec 2026):
 * - OAuth (authorize, token exchange with HTTP Basic, refresh with
 *   grant_type=refresh_token returning a new refresh token):
 *   https://developers.notion.com/docs/authorization
 *   https://developers.notion.com/reference/refresh-a-token
 * - Revoke: POST /v1/oauth/revoke { token } with HTTP Basic
 *   https://developers.notion.com/reference/revoke-token
 * - Versioning: https://developers.notion.com/reference/versioning
 *   We pin 2026-03-11: data sources model (2025-09-03) plus `in_trash`
 *   instead of `archived`. 2026-12-01 additionally trims query results to
 *   the title unless filter_properties is passed; we always pass it, so
 *   moving to 2026-12-01 later needs no code change.
 *   https://developers.notion.com/docs/upgrade-guide-2025-09-03
 *   https://developers.notion.com/docs/upgrade-guide-2026-03-11
 * - Create database (initial_data_source.properties, returns data_sources):
 *   https://developers.notion.com/reference/database-create
 * - Query a data source (POST /v1/data_sources/{id}/query, compound filters
 *   max 100 items, trashed pages excluded):
 *   https://developers.notion.com/reference/query-a-data-source
 * - Limits: ~3 req/s average per connection, 429 with Retry-After seconds,
 *   rich text 2000 chars, multi-select 100 options per request:
 *   https://developers.notion.com/reference/request-limits
 */

const axios = require('axios');
const { getProviderCredentials } = require('./config');
const { ExportSyncError, requestWithRetry, createRateLimitedQueue, httpStatus, defaultSleep } = require('./http');

const API_BASE = 'https://api.notion.com/v1';
const AUTHORIZE_URL = `${API_BASE}/oauth/authorize`;
const TOKEN_URL = `${API_BASE}/oauth/token`;
const REVOKE_URL = `${API_BASE}/oauth/revoke`;
const NOTION_VERSION = '2026-03-11';
const MIN_REQUEST_INTERVAL_MS = 350;
const REQUEST_TIMEOUT_MS = 30000;

function credentials() {
  return getProviderCredentials('notion');
}

function basicAuthHeader() {
  const { clientId, clientSecret } = credentials();
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

function oauthHeaders() {
  return {
    Authorization: basicAuthHeader(),
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Notion-Version': NOTION_VERSION
  };
}

function getAuthorizationUrl(state) {
  const { clientId, redirectUri } = credentials();
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('owner', 'user');
  url.searchParams.set('state', state);
  return url.toString();
}

function normalizeTokenResponse(data, fallbackRefreshToken = null) {
  if (!data || !data.access_token) {
    throw new ExportSyncError('invalid_response', 'Notion did not return an access token');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || fallbackRefreshToken,
    // Notion's token response carries no expiry; we refresh on 401 instead.
    expiresAt: null,
    workspaceId: data.workspace_id || null,
    workspaceName: data.workspace_name || null,
    duplicatedTemplateId: data.duplicated_template_id || null
  };
}

async function exchangeCode(code) {
  const { redirectUri } = credentials();
  const response = await axios.post(
    TOKEN_URL,
    { grant_type: 'authorization_code', code, redirect_uri: redirectUri },
    { headers: oauthHeaders(), timeout: REQUEST_TIMEOUT_MS }
  );
  return normalizeTokenResponse(response.data);
}

async function refreshAccessToken(refreshToken) {
  if (!refreshToken) {
    throw new ExportSyncError('reauth_required', 'Notion access expired. Reconnect Notion.');
  }
  try {
    const response = await axios.post(
      TOKEN_URL,
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      { headers: oauthHeaders(), timeout: REQUEST_TIMEOUT_MS }
    );
    return normalizeTokenResponse(response.data, refreshToken);
  } catch (error) {
    const status = httpStatus(error);
    if (status === 400 || status === 401) {
      throw new ExportSyncError('reauth_required', 'Notion access was revoked or expired. Reconnect Notion.');
    }
    throw error;
  }
}

async function revokeToken(token) {
  if (!token) return;
  await axios.post(REVOKE_URL, { token }, { headers: oauthHeaders(), timeout: REQUEST_TIMEOUT_MS });
}

/**
 * Per-run API wrapper: every request goes through one serial queue spaced
 * MIN_REQUEST_INTERVAL_MS apart (~3 req/s) and retries 429/529 after the
 * Retry-After delay. 5xx is retried only for GET/DELETE, as Notion advises.
 */
function createApi({ sleep = defaultSleep, minIntervalMs = MIN_REQUEST_INTERVAL_MS } = {}) {
  const schedule = createRateLimitedQueue({ minIntervalMs, sleep });

  function request(accessToken, { method, path, data, params }) {
    const idempotent = method === 'get' || method === 'delete';
    return requestWithRetry(
      () => schedule(() => axios({
        method,
        url: `${API_BASE}${path}`,
        data,
        params,
        paramsSerializer: { indexes: null },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json'
        },
        timeout: REQUEST_TIMEOUT_MS
      })),
      { idempotent, sleep }
    ).then(response => response.data);
  }

  return {
    searchPages(accessToken, { startCursor } = {}) {
      return request(accessToken, {
        method: 'post',
        path: '/search',
        data: {
          filter: { property: 'object', value: 'page' },
          page_size: 100,
          ...(startCursor ? { start_cursor: startCursor } : {})
        }
      });
    },
    createDatabase(accessToken, body) {
      return request(accessToken, { method: 'post', path: '/databases', data: body });
    },
    getDatabase(accessToken, databaseId) {
      return request(accessToken, { method: 'get', path: `/databases/${encodeURIComponent(databaseId)}` });
    },
    queryDataSource(accessToken, dataSourceId, body, filterProperties = []) {
      return request(accessToken, {
        method: 'post',
        path: `/data_sources/${encodeURIComponent(dataSourceId)}/query`,
        data: body,
        params: filterProperties.length ? { filter_properties: filterProperties } : undefined
      });
    },
    createPage(accessToken, body) {
      return request(accessToken, { method: 'post', path: '/pages', data: body });
    },
    updatePage(accessToken, pageId, body) {
      return request(accessToken, { method: 'patch', path: `/pages/${encodeURIComponent(pageId)}`, data: body });
    }
  };
}

module.exports = {
  API_BASE,
  AUTHORIZE_URL,
  TOKEN_URL,
  REVOKE_URL,
  NOTION_VERSION,
  MIN_REQUEST_INTERVAL_MS,
  getAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  revokeToken,
  createApi
};
