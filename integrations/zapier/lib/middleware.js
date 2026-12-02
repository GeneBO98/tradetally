'use strict';

// Request/response middleware shared by every operation.
//
// TradeTally's public API (/api/v1) accepts an API key in the X-API-Key header
// (see backend/src/middleware/apiKeyAuth.js). Errors come back as
// { error: { code, message, details }, requestId }.

// API key failures that mean the stored key is no longer usable. Zapier turns
// ExpiredAuthError into "reconnect your account" for the user.
const DEAD_KEY_CODES = new Set([
  'INVALID_API_KEY',
  'API_KEY_INACTIVE',
  'API_KEY_EXPIRED',
  'API_KEY_OWNER_INACTIVE'
]);

const includeApiKey = (request, z, bundle) => {
  request.headers = request.headers || {};
  if (bundle.authData && bundle.authData.api_key) {
    request.headers['X-API-Key'] = bundle.authData.api_key;
  }
  request.headers.Accept = request.headers.Accept || 'application/json';
  return request;
};

function readError(response) {
  const body = response.data && typeof response.data === 'object' ? response.data : null;
  const error = body && body.error;
  if (error && typeof error === 'object') {
    return { code: error.code || null, message: error.message || null, details: error.details };
  }
  if (typeof error === 'string') {
    return { code: body.code || null, message: body.message || error, details: undefined };
  }
  return { code: null, message: null, details: undefined };
}

// Throws the Zapier error for a failed response (status >= 400). Requests
// made with skipThrowForStatus (to treat a 404 as "not found") call this
// directly instead of response.throwForStatus(), so a dead key still becomes
// ExpiredAuthError and tier/scope errors keep their friendly messages.
const throwResponseError = (response, z) => {
  if (response.status < 400) return;

  const { code, message, details } = readError(response);
  const status = response.status;

  if (status === 401) {
    if (code && DEAD_KEY_CODES.has(code)) {
      throw new z.errors.ExpiredAuthError(
        `TradeTally rejected the API key (${message || code}). Create a new key on your TradeTally Profile page (API keys section) and reconnect.`
      );
    }
    throw new z.errors.Error(
      message
        ? `TradeTally did not accept this request: ${message}`
        : 'TradeTally did not accept this request (401).',
      code || 'Unauthorized',
      status
    );
  }

  if (status === 403 && (code === 'PRO_TIER_REQUIRED' || code === 'TIER_LIMIT_EXCEEDED')) {
    throw new z.errors.Error(
      message || 'This needs a TradeTally Pro subscription.',
      code,
      status
    );
  }

  if (status === 403 && code === 'INSUFFICIENT_SCOPE') {
    const scope = details && details.requiredScope ? ` (${details.requiredScope})` : '';
    throw new z.errors.Error(
      `This API key is missing a permission${scope}. Create a key with read and write permission and reconnect.`,
      code,
      status
    );
  }

  const fallback = `TradeTally returned HTTP ${status}`;
  throw new z.errors.Error(message ? `${message}` : fallback, code || `HTTP_${status}`, status);
};

const handleErrors = (response, z) => {
  if (response.status >= 400 && !response.skipThrowForStatus) {
    throwResponseError(response, z);
  }
  return response;
};

module.exports = {
  befores: [includeApiKey],
  afters: [handleErrors],
  includeApiKey,
  handleErrors,
  throwResponseError
};
