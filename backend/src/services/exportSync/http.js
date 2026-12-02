/**
 * Shared HTTP helpers for export sync clients: typed errors, retry with
 * Retry-After / exponential backoff, and a serial rate-limited queue.
 *
 * Retry policy follows the providers' guidance:
 * - Google Sheets: 429 -> exponential backoff with up to 1s jitter, capped
 *   at 64s (https://developers.google.com/workspace/sheets/api/limits).
 * - Notion: 429/529 -> wait Retry-After seconds, then backoff; 5xx only for
 *   idempotent requests (https://developers.notion.com/reference/request-limits).
 */

class ExportSyncError extends Error {
  /**
   * @param {string} code reauth_required | target_missing | layout_changed |
   *   needs_setup | not_configured | invalid_response | http_error
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExportSyncError';
    this.code = code;
    this.status = details.status || null;
    this.providerCode = details.providerCode || null;
  }
}

const MAX_BACKOFF_MS = 64 * 1000;

function defaultSleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function parseRetryAfterMs(headers = {}) {
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (raw === undefined || raw === null || raw === '') return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), MAX_BACKOFF_MS);
  return null;
}

function isRetryable(error, idempotent) {
  const status = error?.response?.status;
  if (!status) {
    // Network errors: only safe to repeat idempotent calls.
    return idempotent && Boolean(error?.code);
  }
  if (status === 429) {
    // Notion: a blocked request never succeeds on retry.
    return error.response?.data?.code !== 'public_api_request_blocked';
  }
  if (status === 529) return true;
  if (idempotent && [500, 502, 503, 504].includes(status)) return true;
  return false;
}

/**
 * Run `fn` (returns an axios promise) with retries.
 * @param {Function} fn
 * @param {{ idempotent?: boolean, maxRetries?: number, sleep?: Function, baseDelayMs?: number }} options
 */
async function requestWithRetry(fn, options = {}) {
  const {
    idempotent = false,
    maxRetries = 4,
    sleep = defaultSleep,
    baseDelayMs = 1000,
    random = Math.random
  } = options;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || !isRetryable(error, idempotent)) throw error;
      const retryAfter = parseRetryAfterMs(error?.response?.headers);
      const backoff = Math.min(baseDelayMs * 2 ** attempt + Math.floor(random() * 1000), MAX_BACKOFF_MS);
      await sleep(retryAfter !== null ? Math.max(retryAfter, attempt > 0 ? backoff : 0) : backoff);
      attempt += 1;
    }
  }
}

/**
 * Serial queue that starts at most one task per `minIntervalMs`.
 * Notion allows ~3 requests/second on average per connection, so the Notion
 * client spaces requests 350ms apart.
 */
function createRateLimitedQueue({ minIntervalMs, sleep = defaultSleep, now = Date.now }) {
  let chain = Promise.resolve();
  let lastStart = -Infinity;

  return function schedule(task) {
    const run = chain.then(async () => {
      const wait = lastStart + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();
      return task();
    });
    // Keep the chain alive after a failed task.
    chain = run.catch(() => {});
    return run;
  };
}

function httpStatus(error) {
  return error?.response?.status || error?.status || null;
}

/** Short, token-free description of an upstream failure for logs and UI. */
function describeError(error) {
  if (error instanceof ExportSyncError) return error.message;
  const status = httpStatus(error);
  const data = error?.response?.data;
  const providerMessage = typeof data?.error?.message === 'string'
    ? data.error.message
    : (typeof data?.message === 'string' ? data.message : null);
  const text = providerMessage || error?.message || 'Unknown error';
  return (status ? `HTTP ${status}: ${text}` : text).slice(0, 300);
}

module.exports = {
  ExportSyncError,
  requestWithRetry,
  createRateLimitedQueue,
  parseRetryAfterMs,
  isRetryable,
  httpStatus,
  describeError,
  defaultSleep
};
