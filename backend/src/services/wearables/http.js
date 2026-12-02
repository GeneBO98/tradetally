/**
 * Shared HTTP helpers for wearable provider clients: OAuth token requests,
 * bearer GETs with a single 429 retry, and error types the sync service uses
 * to tell "user must reconnect" apart from transient failures.
 *
 * Errors never carry tokens or response bodies with personal data.
 */
const axios = require('axios');

const USER_AGENT = 'TradeTally-Wearables/1.0';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRY_WAIT_MS = 60000;

class WearableAuthError extends Error {
  // The stored grant is no longer usable (revoked, expired refresh token).
  constructor(message = 'Wearable authorization is no longer valid') {
    super(message);
    this.name = 'WearableAuthError';
    this.code = 'reauth_required';
  }
}

class WearableApiError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'WearableApiError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelayMs(headers = {}) {
  const retryAfter = Number(headers['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return retryAfter * 1000;
  // WHOOP: X-RateLimit-Reset is seconds until the window resets.
  const reset = Number(headers['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset >= 0) {
    // Oura sends an epoch timestamp in the same header name.
    if (reset > 1e9) return Math.max(0, reset * 1000 - Date.now());
    return reset * 1000;
  }
  return 5000;
}

/**
 * POST an x-www-form-urlencoded OAuth token request.
 * Maps 400/401 responses to WearableAuthError (invalid_grant and friends).
 */
async function postTokenRequest(url, params, { providerName }) {
  try {
    const response = await axios.post(url, new URLSearchParams(params).toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': USER_AGENT
      },
      timeout: REQUEST_TIMEOUT_MS
    });
    const data = response.data || {};
    if (!data.access_token) {
      throw new WearableApiError(`${providerName} token response did not include an access token`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      expiresIn: Number(data.expires_in) || null,
      scope: typeof data.scope === 'string' ? data.scope : null
    };
  } catch (error) {
    if (error instanceof WearableApiError) throw error;
    const status = error.response?.status;
    if (status === 400 || status === 401) {
      const code = error.response?.data?.error;
      throw new WearableAuthError(`${providerName} rejected the token request${code ? ` (${String(code).slice(0, 40)})` : ''}`);
    }
    throw new WearableApiError(`${providerName} token request failed${status ? ` (HTTP ${status})` : ''}`, status || null);
  }
}

/**
 * GET with a bearer token. Retries once after a 429 when the provider asks
 * for a wait of at most a minute.
 */
async function bearerGet(url, accessToken, params, { providerName, attempt = 0 } = {}) {
  try {
    const response = await axios.get(url, {
      params,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'User-Agent': USER_AGENT
      },
      timeout: REQUEST_TIMEOUT_MS
    });
    return response.data;
  } catch (error) {
    const status = error.response?.status;
    if (status === 429 && attempt === 0) {
      const waitMs = retryDelayMs(error.response?.headers || {});
      if (waitMs <= MAX_RETRY_WAIT_MS) {
        await sleep(waitMs);
        return bearerGet(url, accessToken, params, { providerName, attempt: 1 });
      }
    }
    throw new WearableApiError(
      `${providerName} request failed${status ? ` (HTTP ${status})` : ''}`,
      status || null
    );
  }
}

/**
 * Run an optional collection fetch. A grant can cover fewer scopes than were
 * requested (the user may decline some), so a 401/403 on a non-essential
 * collection, after the forced token refresh, yields no records instead of
 * failing the whole sync.
 */
async function optionalCollection(fetchPromise, onDenied) {
  try {
    return await fetchPromise;
  } catch (error) {
    if (error instanceof WearableApiError && (error.status === 401 || error.status === 403)) {
      if (onDenied) onDenied();
      return [];
    }
    throw error;
  }
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, places = 2) {
  if (value === null || value === undefined) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

// Drop null/undefined keys so stored metadata stays compact.
function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined));
}

module.exports = {
  USER_AGENT,
  WearableAuthError,
  WearableApiError,
  postTokenRequest,
  bearerGet,
  optionalCollection,
  retryDelayMs,
  addDays,
  toNumber,
  round,
  compact,
  _sleep: sleep
};
