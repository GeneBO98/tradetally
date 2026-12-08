/**
 * Anonymous error telemetry (opt-in, off by default).
 *
 * When an admin turns this on, TradeTally counts unexpected server errors by
 * a structural fingerprint (error class, error code, route template, and the
 * file:line of the top TradeTally stack frames) and sends one small report per
 * day. Error messages, URLs with real values, request bodies, user data, file
 * paths outside the app, hostnames and IP addresses are never collected.
 *
 * Every field that leaves the server is listed in TELEMETRY.md at the repo
 * root. The admin UI (Settings > System) shows the exact pending payload,
 * built by the same buildPayload() call the sender uses.
 *
 * Kill switches: TELEMETRY_DISABLED=true or DO_NOT_TRACK=1 force it off
 * regardless of the admin setting. While disabled, nothing is recorded.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const db = require('../config/database');
const logger = require('../utils/logger');

const SCHEMA_VERSION = 1;
const DEFAULT_ENDPOINT = 'https://telemetry.tradetally.io/v1/report';

const SEND_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;
const SEND_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const PERSIST_INTERVAL_MS = 60 * 1000;
const ENABLED_REFRESH_MS = 5 * 60 * 1000;
const INSTALL_ID_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;

const MAX_FINGERPRINTS = 200;
const MAX_FRAMES = 5;
const MAX_COUNT = 1000000;

const SETTING_KEYS = {
  enabled: 'error_telemetry_enabled',
  installId: 'error_telemetry_install_id',
  installIdCreatedAt: 'error_telemetry_install_id_created_at',
  pending: 'error_telemetry_pending',
  lastSentAt: 'error_telemetry_last_sent_at',
  lastPayload: 'error_telemetry_last_payload'
};

// backend/ directory. Stack frames are only kept when they point inside it,
// and are reported relative to it (e.g. "src/services/foo.js:12").
const BACKEND_ROOT = path.resolve(__dirname, '../..');

const ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;
const FUNCTION_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.<>[\] ]{0,79}$/;
const RELATIVE_FILE_RE = /^src\/[A-Za-z0-9_\-./]+\.js$/;
const ROUTE_PARAM_RE = /^:[A-Za-z_][A-Za-z0-9_]{0,39}\??$/;
const ROUTE_LITERAL_RE = /^[a-z][a-z0-9_-]{0,39}$/i;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

function allowlisted(value, pattern) {
  if (value === null || value === undefined) return null;
  const str = String(value);
  return pattern.test(str) ? str : null;
}

/**
 * Reduce an error stack to at most MAX_FRAMES frames inside the TradeTally
 * backend, formatted "src/path/file.js:line functionName". Frames from
 * node_modules, Node internals, or anywhere outside the backend are dropped,
 * and the first stack line (which holds the error message) is never read.
 */
function extractFrames(stack, backendRoot = BACKEND_ROOT, skipFiles = null) {
  if (typeof stack !== 'string') return [];
  const frames = [];
  const lines = stack.split('\n');
  for (const line of lines) {
    if (frames.length >= MAX_FRAMES) break;
    const match = line.match(/^\s+at (?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/);
    if (!match) continue;
    let [, fnName, file, lineNo] = match;
    if (file.startsWith('file://')) file = file.slice('file://'.length);
    if (!path.isAbsolute(file)) continue;
    const relative = path.relative(backendRoot, file).split(path.sep).join('/');
    if (relative.startsWith('..') || relative.includes('node_modules')) continue;
    if (!RELATIVE_FILE_RE.test(relative)) continue;
    if (skipFiles && skipFiles.has(relative)) continue;
    const fn = allowlisted(fnName ? fnName.replace(/^async /, '') : null, FUNCTION_NAME_RE);
    frames.push(fn ? `${relative}:${lineNo} ${fn}` : `${relative}:${lineNo}`);
  }
  return frames;
}

/**
 * Mount prefix of the router that handled the request (e.g. "/api/trades").
 * Express resets req.baseUrl to "" once an error leaves a mounted router, so
 * by the time the app-level error handler runs it has to be rebuilt: the
 * route template has N segments, so the prefix is the request path minus its
 * last N segments. No router in this app is mounted on a parameterised path
 * (enforced by a test), so the prefix is always a code-defined literal; the
 * scrub in routeTemplate() is a second line of defence.
 */
function mountPrefix(req, template) {
  if (typeof req.baseUrl === 'string' && req.baseUrl) return req.baseUrl;
  if (/[*{(]/.test(template)) return '/:prefix';
  const url = typeof req.originalUrl === 'string' ? req.originalUrl : (typeof req.url === 'string' ? req.url : '');
  const pathSegments = url.split('?')[0].split('/').filter(Boolean);
  const templateSegments = template.split('/').filter(Boolean);
  if (templateSegments.length > pathSegments.length) return '';
  const prefix = pathSegments.slice(0, pathSegments.length - templateSegments.length);
  return prefix.length ? `/${prefix.join('/')}` : '';
}

/**
 * Express route template for a request, e.g. "/api/trades/:id".
 * The route part comes from the matched route definition. Any segment that
 * is not a route parameter or a short plain word (ids, uuids, tokens,
 * encoded values) is replaced with ":value".
 */
function routeTemplate(req) {
  if (!req || !req.route || typeof req.route.path !== 'string') return 'unmatched';
  const full = `${mountPrefix(req, req.route.path)}${req.route.path}`;
  const segments = full.split('/').map((segment) => {
    if (segment === '' || segment === '*') return segment;
    if (ROUTE_PARAM_RE.test(segment)) return segment;
    const digits = (segment.match(/\d/g) || []).length;
    if (ROUTE_LITERAL_RE.test(segment) && digits <= 2) return segment;
    return ':value';
  });
  const result = segments.join('/') || '/';
  return result.length > 160 ? 'unmatched' : result;
}

function fingerprintHash(fields) {
  const canonical = JSON.stringify([
    fields.kind,
    fields.error_name,
    fields.error_code,
    fields.http_method,
    fields.route,
    fields.status,
    fields.frames
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

// Files whose frames describe the telemetry plumbing, not the error location.
const PLUMBING_FILES = new Set([
  'src/utils/logger.js',
  'src/services/errorTelemetry.js',
  'src/posthog-telemetry.js'
]);

/**
 * Build the anonymous fingerprint for one error occurrence.
 * kind: 'http_500' (unhandled error that produced a 500 response) or
 *       'logged_error' (logger.error called with an Error object).
 * callSiteStack: for logged errors, a stack captured where logger.error was
 *       called. Used when the error itself has no TradeTally frames (for
 *       example a database error thrown inside node_modules).
 */
function buildFingerprint({ kind, error, req = null, status = null, callSiteStack = null }) {
  const isHttp = kind === 'http_500';
  const method = isHttp && req && typeof req.method === 'string' ? req.method.toUpperCase() : null;
  const fields = {
    kind: isHttp ? 'http_500' : 'logged_error',
    error_name: allowlisted(error && error.name, ERROR_NAME_RE) || 'Error',
    error_code: allowlisted(error && error.code, ERROR_CODE_RE),
    http_method: method && HTTP_METHODS.has(method) ? method : null,
    route: isHttp ? routeTemplate(req) : null,
    status: isHttp && Number.isInteger(status) && status >= 500 && status <= 599 ? status : null,
    frames: extractFrames(error && error.stack)
  };
  if (fields.frames.length === 0 && callSiteStack) {
    fields.frames = extractFrames(callSiteStack, BACKEND_ROOT, PLUMBING_FILES);
  }
  fields.fingerprint = fingerprintHash(fields);
  return fields;
}

function utcDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function detectInstallType() {
  try {
    if (fs.existsSync('/.dockerenv')) return 'docker';
  } catch (_) {
    // ignore
  }
  return 'native';
}

/**
 * Assemble the report body. Used by both the daily sender and the admin
 * preview so the preview is exactly what would be transmitted.
 */
function assemblePayload({ installId, appVersion, installType, nodeMajor, postgresMajor, platform, arch, periodStart, periodEnd, errors }) {
  return {
    schema_version: SCHEMA_VERSION,
    install_id: installId,
    app_version: appVersion,
    install_type: installType,
    node_major: nodeMajor,
    postgres_major: postgresMajor,
    platform,
    arch,
    period_start: periodStart,
    period_end: periodEnd,
    errors: Object.values(errors || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, MAX_FINGERPRINTS)
      .map((entry) => ({
        fingerprint: entry.fingerprint,
        kind: entry.kind,
        error_name: entry.error_name,
        error_code: entry.error_code,
        http_method: entry.http_method,
        route: entry.route,
        status: entry.status,
        frames: entry.frames,
        count: Math.min(entry.count, MAX_COUNT)
      }))
  };
}

function mergeErrors(target, source) {
  for (const [fp, entry] of Object.entries(source)) {
    if (target[fp]) {
      target[fp].count = Math.min(target[fp].count + entry.count, MAX_COUNT);
    } else if (Object.keys(target).length < MAX_FINGERPRINTS) {
      target[fp] = { ...entry };
    }
  }
  return target;
}

function isTruthyEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function lockedByEnv() {
  if (isTruthyEnv(process.env.TELEMETRY_DISABLED)) return 'TELEMETRY_DISABLED';
  if (isTruthyEnv(process.env.DO_NOT_TRACK)) return 'DO_NOT_TRACK';
  return null;
}

function getEndpoint() {
  const configured = (process.env.TELEMETRY_ENDPOINT || '').trim();
  return configured || DEFAULT_ENDPOINT;
}

// ---------------------------------------------------------------------------
// Stateful service
// ---------------------------------------------------------------------------

class ErrorTelemetryService {
  constructor() {
    this.started = false;
    this.active = false; // enabled in DB and not locked by env
    this.buffer = {}; // fingerprint -> entry, not yet persisted
    this.timers = [];
    this.lastFailedAttemptAt = 0;
    this.sending = false;
    this.postgresMajor = null;
    this.onLoggedError = this.onLoggedError.bind(this);
  }

  // --- settings helpers ----------------------------------------------------

  async getSettings(client = db) {
    const result = await client.query(
      'SELECT setting_key, setting_value FROM admin_settings WHERE setting_key = ANY($1)',
      [Object.values(SETTING_KEYS)]
    );
    const settings = {};
    for (const row of result.rows) settings[row.setting_key] = row.setting_value;
    return settings;
  }

  async setSetting(client, key, value) {
    await client.query(
      `INSERT INTO admin_settings (setting_key, setting_value)
       VALUES ($1, $2)
       ON CONFLICT (setting_key)
       DO UPDATE SET setting_value = $2, updated_at = CURRENT_TIMESTAMP`,
      [key, value]
    );
  }

  parsePending(raw) {
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && parsed.errors && typeof parsed.errors === 'object') {
        return { period_start: parsed.period_start || utcDate(), errors: parsed.errors };
      }
    } catch (_) {
      // fall through to empty
    }
    return { period_start: utcDate(), errors: {} };
  }

  // --- lifecycle -----------------------------------------------------------

  /**
   * Called from startServer after migrations. No-op on a read-only standby.
   * Sending is skipped when background jobs are disabled; recording still
   * happens so a primary instance sharing the database can send the counts.
   */
  async start({ standbyMode = false, backgroundJobsDisabled = false } = {}) {
    if (this.started || standbyMode) return;
    this.started = true;

    await this.refreshEnabled();
    logger.addErrorListener(this.onLoggedError);

    const locked = lockedByEnv();
    if (locked) {
      logger.info(`[TELEMETRY] Anonymous error reporting is off (forced by ${locked})`, 'telemetry');
    } else {
      logger.info(`[TELEMETRY] Anonymous error reporting is ${this.active ? 'ON' : 'off'} (Settings > System)`, 'telemetry');
    }

    if (process.env.NODE_ENV === 'test') return;

    this.addTimer(() => this.persistBuffer(), PERSIST_INTERVAL_MS);
    this.addTimer(() => this.refreshEnabled(), ENABLED_REFRESH_MS);
    if (!backgroundJobsDisabled) {
      this.addTimer(() => this.maybeSend(), SEND_CHECK_INTERVAL_MS);
    }
  }

  addTimer(fn, interval) {
    const timer = setInterval(() => {
      Promise.resolve()
        .then(fn)
        .catch(() => {});
    }, interval);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.push(timer);
  }

  async stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    logger.removeErrorListener(this.onLoggedError);
    try {
      await this.persistBuffer();
    } catch (_) {
      // best effort on shutdown
    }
    this.started = false;
  }

  async refreshEnabled() {
    if (lockedByEnv()) {
      this.active = false;
      this.buffer = {};
      return;
    }
    try {
      const settings = await this.getSettings();
      this.active = settings[SETTING_KEYS.enabled] === 'true';
      if (!this.active) this.buffer = {};
    } catch (_) {
      // Keep the previous state if the database is briefly unavailable
    }
  }

  // --- recording -----------------------------------------------------------

  record(fields) {
    if (!this.active) return;
    const existing = this.buffer[fields.fingerprint];
    if (existing) {
      existing.count = Math.min(existing.count + 1, MAX_COUNT);
    } else if (Object.keys(this.buffer).length < MAX_FINGERPRINTS) {
      this.buffer[fields.fingerprint] = { ...fields, count: 1 };
    }
  }

  /** Called by errorHandler for errors that produce a 5xx response. */
  recordHttpError(error, req, status = 500) {
    if (!this.active) return;
    // Client errors (malformed JSON, payload too large) are not server faults
    const clientStatus = error && (error.status || error.statusCode);
    if (Number.isInteger(clientStatus) && clientStatus >= 400 && clientStatus < 500) return;
    try {
      this.record(buildFingerprint({ kind: 'http_500', error, req, status }));
    } catch (_) {
      // never let telemetry affect request handling
    }
  }

  onLoggedError(error) {
    if (!this.active) return;
    try {
      const callSiteStack = new Error().stack;
      this.record(buildFingerprint({ kind: 'logged_error', error, callSiteStack }));
    } catch (_) {
      // never let telemetry affect logging
    }
  }

  /** Merge in-memory counts into the persisted pending report. */
  async persistBuffer() {
    if (Object.keys(this.buffer).length === 0) return;
    const buffered = this.buffer;
    this.buffer = {};

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO admin_settings (setting_key, setting_value) VALUES ($1, NULL)
         ON CONFLICT (setting_key) DO NOTHING`,
        [SETTING_KEYS.pending]
      );
      const rows = await client.query(
        `SELECT setting_key, setting_value FROM admin_settings
         WHERE setting_key = ANY($1) FOR UPDATE`,
        [[SETTING_KEYS.pending, SETTING_KEYS.enabled]]
      );
      const values = Object.fromEntries(rows.rows.map((r) => [r.setting_key, r.setting_value]));
      // Another instance may have turned reporting off since our last refresh.
      if (values[SETTING_KEYS.enabled] !== 'true' || lockedByEnv()) {
        await client.query('ROLLBACK');
        this.active = false;
        return;
      }
      const pending = this.parsePending(values[SETTING_KEYS.pending]);
      mergeErrors(pending.errors, buffered);
      await this.setSetting(client, SETTING_KEYS.pending, JSON.stringify(pending));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      logger.warn(`[TELEMETRY] Could not save error counts: ${error.code || error.name}`, 'telemetry');
    } finally {
      client.release();
    }
  }

  // --- payload -------------------------------------------------------------

  async getPostgresMajor() {
    if (this.postgresMajor !== null) return this.postgresMajor;
    try {
      const result = await db.query('SHOW server_version_num');
      const num = parseInt(result.rows[0].server_version_num, 10);
      this.postgresMajor = Number.isFinite(num) ? Math.floor(num / 10000) : null;
    } catch (_) {
      this.postgresMajor = null;
    }
    return this.postgresMajor;
  }

  getAppVersion() {
    try {
      return require('./versionService').getCurrentVersion();
    } catch (_) {
      return 'unknown';
    }
  }

  async buildPayload(settings) {
    const pending = this.parsePending(settings[SETTING_KEYS.pending]);
    return assemblePayload({
      installId: settings[SETTING_KEYS.installId] || null,
      appVersion: this.getAppVersion(),
      installType: detectInstallType(),
      nodeMajor: parseInt(process.versions.node.split('.')[0], 10),
      postgresMajor: await this.getPostgresMajor(),
      platform: process.platform,
      arch: process.arch,
      periodStart: pending.period_start,
      periodEnd: utcDate(),
      errors: pending.errors
    });
  }

  // --- sending -------------------------------------------------------------

  async rotateInstallIdIfNeeded(settings) {
    const createdAt = Date.parse(settings[SETTING_KEYS.installIdCreatedAt] || '');
    if (settings[SETTING_KEYS.installId] && Number.isFinite(createdAt) && Date.now() - createdAt < INSTALL_ID_MAX_AGE_MS) {
      return settings;
    }
    const installId = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.setSetting(db, SETTING_KEYS.installId, installId);
    await this.setSetting(db, SETTING_KEYS.installIdCreatedAt, now);
    return { ...settings, [SETTING_KEYS.installId]: installId, [SETTING_KEYS.installIdCreatedAt]: now };
  }

  async maybeSend({ force = false } = {}) {
    if (this.sending || lockedByEnv()) return { sent: false, reason: 'locked' };
    this.sending = true;
    try {
      let settings = await this.getSettings();
      if (settings[SETTING_KEYS.enabled] !== 'true') return { sent: false, reason: 'disabled' };

      // First report goes out one full day after opting in, then daily.
      const lastSent = Date.parse(settings[SETTING_KEYS.lastSentAt] || '') || 0;
      const optedInAt = Date.parse(settings[SETTING_KEYS.installIdCreatedAt] || '') || 0;
      if (!force) {
        if (Date.now() - Math.max(lastSent, optedInAt) < SEND_INTERVAL_MS) return { sent: false, reason: 'not_due' };
        if (Date.now() - this.lastFailedAttemptAt < RETRY_AFTER_FAILURE_MS) return { sent: false, reason: 'backoff' };
      }

      await this.persistBuffer();
      settings = await this.rotateInstallIdIfNeeded(await this.getSettings());
      const payload = await this.buildPayload(settings);

      try {
        await axios.post(getEndpoint(), payload, {
          timeout: REQUEST_TIMEOUT_MS,
          headers: { 'Content-Type': 'application/json', 'User-Agent': `TradeTally-Telemetry/${SCHEMA_VERSION}` },
          maxRedirects: 0
        });
      } catch (error) {
        this.lastFailedAttemptAt = Date.now();
        const status = error.response ? error.response.status : (error.code || 'network');
        logger.warn(`[TELEMETRY] Report not delivered (${status}); will retry later`, 'telemetry');
        return { sent: false, reason: 'failed' };
      }

      await this.markSent(payload);
      this.lastFailedAttemptAt = 0;
      logger.info(`[TELEMETRY] Sent anonymous error report (${payload.errors.length} fingerprints)`, 'telemetry');
      return { sent: true };
    } finally {
      this.sending = false;
    }
  }

  /** Subtract what was sent from pending (counts recorded meanwhile survive). */
  async markSent(payload) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query(
        'SELECT setting_value FROM admin_settings WHERE setting_key = $1 FOR UPDATE',
        [SETTING_KEYS.pending]
      );
      const pending = this.parsePending(rows.rows[0] && rows.rows[0].setting_value);
      for (const sent of payload.errors) {
        const entry = pending.errors[sent.fingerprint];
        if (!entry) continue;
        entry.count -= sent.count;
        if (entry.count <= 0) delete pending.errors[sent.fingerprint];
      }
      pending.period_start = payload.period_end;
      await this.setSetting(client, SETTING_KEYS.pending, JSON.stringify(pending));
      await this.setSetting(client, SETTING_KEYS.lastSentAt, new Date().toISOString());
      await this.setSetting(client, SETTING_KEYS.lastPayload, JSON.stringify(payload));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  // --- admin API -----------------------------------------------------------

  async getStatus() {
    await this.persistBuffer();
    const settings = await this.getSettings();
    const locked = lockedByEnv();
    const enabled = !locked && settings[SETTING_KEYS.enabled] === 'true';
    let lastPayload = null;
    try {
      lastPayload = settings[SETTING_KEYS.lastPayload] ? JSON.parse(settings[SETTING_KEYS.lastPayload]) : null;
    } catch (_) {
      lastPayload = null;
    }
    return {
      enabled,
      locked_by_env: locked,
      endpoint: getEndpoint(),
      install_id: enabled ? settings[SETTING_KEYS.installId] || null : null,
      last_sent_at: settings[SETTING_KEYS.lastSentAt] || null,
      last_payload: lastPayload,
      pending_payload: enabled ? await this.buildPayload(settings) : null
    };
  }

  async setEnabled(enabled) {
    if (enabled && lockedByEnv()) {
      const error = new Error('Telemetry is disabled by environment variable');
      error.code = 'TELEMETRY_LOCKED';
      throw error;
    }
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      if (enabled) {
        await this.setSetting(client, SETTING_KEYS.enabled, 'true');
        await this.setSetting(client, SETTING_KEYS.installId, crypto.randomUUID());
        await this.setSetting(client, SETTING_KEYS.installIdCreatedAt, new Date().toISOString());
        await this.setSetting(client, SETTING_KEYS.pending, JSON.stringify({ period_start: utcDate(), errors: {} }));
      } else {
        // Opting out removes the install id and any unsent counts. The last
        // sent report is kept so the admin can still see what was shared.
        await this.setSetting(client, SETTING_KEYS.enabled, 'false');
        await client.query(
          'DELETE FROM admin_settings WHERE setting_key = ANY($1)',
          [[SETTING_KEYS.installId, SETTING_KEYS.installIdCreatedAt, SETTING_KEYS.pending]]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    this.buffer = {};
    this.active = Boolean(enabled);
    return this.getStatus();
  }
}

const service = new ErrorTelemetryService();

module.exports = service;
module.exports.ErrorTelemetryService = ErrorTelemetryService;
module.exports._internals = {
  SCHEMA_VERSION,
  DEFAULT_ENDPOINT,
  MAX_FINGERPRINTS,
  MAX_FRAMES,
  BACKEND_ROOT,
  extractFrames,
  mountPrefix,
  routeTemplate,
  buildFingerprint,
  assemblePayload,
  mergeErrors,
  lockedByEnv
};
