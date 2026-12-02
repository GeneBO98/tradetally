/**
 * Google Sheets / Drive REST client for export sync (plain axios, no googleapis).
 *
 * Docs (verified Dec 2026):
 * - OAuth web server flow, token, refresh, revoke:
 *   https://developers.google.com/identity/protocols/oauth2/web-server
 * - Scope choice: drive.file is non-sensitive and covers files the app
 *   creates; spreadsheets.create and values.* accept it:
 *   https://developers.google.com/workspace/sheets/api/scopes
 *   https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/create
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/batchUpdate
 *   https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append
 * - Quotas: 60 read + 60 write requests per minute per user, 2 MB payload
 *   recommended, exponential backoff on 429:
 *   https://developers.google.com/workspace/sheets/api/limits
 * - Trash detection: Drive files.get with fields=trashed
 *   https://developers.google.com/workspace/drive/api/guides/delete
 */

const axios = require('axios');
const { getProviderCredentials } = require('./config');
const { ExportSyncError, requestWithRetry, httpStatus } = require('./http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_FILES_BASE = 'https://www.googleapis.com/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const REQUEST_TIMEOUT_MS = 30000;

function credentials() {
  return getProviderCredentials('google_sheets');
}

function getAuthorizationUrl(state) {
  const { clientId, redirectUri } = credentials();
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPE);
  // offline + consent so Google always issues a refresh token, including on
  // a reconnect after the user removed the app.
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return url.toString();
}

function normalizeTokenResponse(data, fallbackRefreshToken = null) {
  if (!data || !data.access_token) {
    throw new ExportSyncError('invalid_response', 'Google did not return an access token');
  }
  const expiresIn = Number(data.expires_in) || 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || fallbackRefreshToken,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
    scopes: typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : []
  };
}

function isInvalidGrant(error) {
  return httpStatus(error) === 400 && error?.response?.data?.error === 'invalid_grant';
}

async function exchangeCode(code) {
  const { clientId, clientSecret, redirectUri } = credentials();
  const response = await axios.post(
    TOKEN_URL,
    new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: REQUEST_TIMEOUT_MS }
  );
  const tokens = normalizeTokenResponse(response.data);
  // Granular consent lets users untick scopes; without drive.file nothing works.
  if (!tokens.scopes.includes(SCOPE)) {
    throw new ExportSyncError('scope_denied', 'Google Drive file access was not granted');
  }
  if (!tokens.refreshToken) {
    throw new ExportSyncError('invalid_response', 'Google did not return a refresh token');
  }
  return tokens;
}

async function refreshAccessToken(refreshToken) {
  const { clientId, clientSecret } = credentials();
  try {
    const response = await requestWithRetry(() => axios.post(
      TOKEN_URL,
      new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: REQUEST_TIMEOUT_MS }
    ), { idempotent: true, maxRetries: 2 });
    return normalizeTokenResponse(response.data, refreshToken);
  } catch (error) {
    if (isInvalidGrant(error) || httpStatus(error) === 401) {
      throw new ExportSyncError('reauth_required', 'Google access was revoked or expired. Reconnect Google Sheets.');
    }
    throw error;
  }
}

/** Revoking the refresh token also invalidates its access tokens. */
async function revokeToken(token) {
  if (!token) return;
  await axios.post(
    REVOKE_URL,
    new URLSearchParams({ token }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: REQUEST_TIMEOUT_MS }
  );
}

function authHeaders(accessToken) {
  return { Authorization: `Bearer ${accessToken}` };
}

function sheetsRequest(accessToken, { method, url, params, data, idempotent, sleep }) {
  return requestWithRetry(
    () => axios({ method, url, params, data, headers: authHeaders(accessToken), timeout: REQUEST_TIMEOUT_MS }),
    { idempotent, sleep }
  ).then(response => response.data);
}

function quoteSheetTitle(title) {
  return `'${String(title).replace(/'/g, "''")}'`;
}

/**
 * Create a spreadsheet with a frozen, bold header row.
 * @returns {{ spreadsheetId, sheetId, url }}
 */
async function createSpreadsheet(accessToken, { title, sheetTitle, headers, options = {} }) {
  const body = {
    properties: { title },
    sheets: [{
      properties: {
        title: sheetTitle,
        gridProperties: { frozenRowCount: 1, columnCount: headers.length }
      },
      data: [{
        startRow: 0,
        startColumn: 0,
        rowData: [{
          values: headers.map(header => ({
            userEnteredValue: { stringValue: header },
            userEnteredFormat: { textFormat: { bold: true } }
          }))
        }]
      }]
    }]
  };
  const data = await sheetsRequest(accessToken, { method: 'post', url: SHEETS_BASE, data: body, idempotent: false, ...options });
  const sheet = data?.sheets?.[0]?.properties;
  if (!data?.spreadsheetId || sheet?.sheetId === undefined) {
    throw new ExportSyncError('invalid_response', 'Google did not return the new spreadsheet');
  }
  return {
    spreadsheetId: data.spreadsheetId,
    sheetId: sheet.sheetId,
    url: data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${data.spreadsheetId}/edit`
  };
}

async function getSheets(accessToken, spreadsheetId, options = {}) {
  const data = await sheetsRequest(accessToken, {
    method: 'get',
    url: `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}`,
    params: { fields: 'spreadsheetUrl,sheets.properties(sheetId,title)' },
    idempotent: true,
    ...options
  });
  return {
    url: data?.spreadsheetUrl || null,
    sheets: (data?.sheets || []).map(sheet => sheet.properties)
  };
}

async function getDriveFileTrashed(accessToken, fileId, options = {}) {
  const data = await sheetsRequest(accessToken, {
    method: 'get',
    url: `${DRIVE_FILES_BASE}/${encodeURIComponent(fileId)}`,
    params: { fields: 'id,trashed' },
    idempotent: true,
    ...options
  });
  return Boolean(data?.trashed);
}

async function getValues(accessToken, spreadsheetId, range, options = {}) {
  const data = await sheetsRequest(accessToken, {
    method: 'get',
    url: `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
    params: { majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE' },
    idempotent: true,
    ...options
  });
  return data?.values || [];
}

// RAW keeps user text (notes, tags, symbols) from being parsed as formulas.
async function batchUpdateValues(accessToken, spreadsheetId, ranges, options = {}) {
  return sheetsRequest(accessToken, {
    method: 'post',
    url: `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
    data: { valueInputOption: 'RAW', data: ranges },
    // Writing the same values to the same ranges again is harmless.
    idempotent: true,
    ...options
  });
}

async function appendValues(accessToken, spreadsheetId, range, values, options = {}) {
  return sheetsRequest(accessToken, {
    method: 'post',
    url: `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append`,
    params: { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    data: { majorDimension: 'ROWS', values },
    // Appending twice would duplicate rows: never retry on 5xx.
    idempotent: false,
    ...options
  });
}

async function batchUpdate(accessToken, spreadsheetId, requests, options = {}) {
  return sheetsRequest(accessToken, {
    method: 'post',
    url: `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    data: { requests },
    idempotent: false,
    ...options
  });
}

module.exports = {
  SCOPE,
  AUTH_URL,
  TOKEN_URL,
  REVOKE_URL,
  getAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  revokeToken,
  createSpreadsheet,
  getSheets,
  getDriveFileTrashed,
  getValues,
  batchUpdateValues,
  appendValues,
  batchUpdate,
  quoteSheetTitle
};
