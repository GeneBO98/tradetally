// Strict validation for incoming error reports. Mirrors the allowlists in
// backend/src/services/errorTelemetry.js and the field list in TELEMETRY.md.
// Anything unexpected (unknown keys, wrong types, free text) rejects the
// whole report rather than being stored.

export const MAX_BODY_BYTES = 128 * 1024;
const MAX_ERRORS = 200;
const MAX_FRAMES = 5;

const REPORT_KEYS = [
  'schema_version', 'install_id', 'app_version', 'install_type', 'node_major',
  'postgres_major', 'platform', 'arch', 'period_start', 'period_end', 'errors'
];
const ERROR_KEYS = [
  'fingerprint', 'kind', 'error_name', 'error_code', 'http_method', 'route',
  'status', 'frames', 'count'
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_RE = /^(?:\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?|unknown)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
const ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;
const ROUTE_RE = /^(?:unmatched|\/[A-Za-z0-9_:\-/?*]{0,159})$/;
const FRAME_RE = /^src\/[A-Za-z0-9_\-./]+\.js:\d{1,6}(?: [A-Za-z_$][A-Za-z0-9_$.<>[\] ]{0,79})?$/;

const INSTALL_TYPES = new Set(['docker', 'native']);
const PLATFORMS = new Set(['linux', 'darwin', 'win32', 'freebsd', 'openbsd', 'sunos', 'aix', 'android']);
const ARCHES = new Set(['x64', 'arm64', 'arm', 'ia32', 'ppc64', 's390x', 'riscv64', 'loong64', 'mips', 'mipsel']);
const KINDS = new Set(['http_500', 'logged_error']);
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function exactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const matches = (v, re) => typeof v === 'string' && re.test(v);
const nullOr = (v, check) => v === null || check(v);

function validDate(v) {
  if (!matches(v, DATE_RE)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function validateError(e) {
  if (!exactKeys(e, ERROR_KEYS)) return 'error entry has unexpected or missing keys';
  if (!matches(e.fingerprint, FINGERPRINT_RE)) return 'bad fingerprint';
  if (!KINDS.has(e.kind)) return 'bad kind';
  if (!matches(e.error_name, ERROR_NAME_RE)) return 'bad error_name';
  if (!nullOr(e.error_code, (v) => matches(v, ERROR_CODE_RE))) return 'bad error_code';
  if (!nullOr(e.http_method, (v) => METHODS.has(v))) return 'bad http_method';
  if (!nullOr(e.route, (v) => matches(v, ROUTE_RE))) return 'bad route';
  if (!nullOr(e.status, (v) => isInt(v, 500, 599))) return 'bad status';
  if (!Array.isArray(e.frames) || e.frames.length > MAX_FRAMES || !e.frames.every((f) => matches(f, FRAME_RE))) {
    return 'bad frames';
  }
  if (!isInt(e.count, 1, 1000000)) return 'bad count';
  if (e.kind === 'logged_error' && (e.http_method !== null || e.route !== null || e.status !== null)) {
    return 'request fields not allowed on logged_error';
  }
  return null;
}

/** Returns { ok: true, report } or { ok: false, reason }. */
export function validateReport(report) {
  if (!exactKeys(report, REPORT_KEYS)) return { ok: false, reason: 'report has unexpected or missing keys' };
  if (report.schema_version !== 1) return { ok: false, reason: 'unsupported schema_version' };
  if (!matches(report.install_id, UUID_RE)) return { ok: false, reason: 'bad install_id' };
  if (!matches(report.app_version, VERSION_RE)) return { ok: false, reason: 'bad app_version' };
  if (!INSTALL_TYPES.has(report.install_type)) return { ok: false, reason: 'bad install_type' };
  if (!isInt(report.node_major, 10, 99)) return { ok: false, reason: 'bad node_major' };
  if (!nullOr(report.postgres_major, (v) => isInt(v, 9, 99))) return { ok: false, reason: 'bad postgres_major' };
  if (!PLATFORMS.has(report.platform)) return { ok: false, reason: 'bad platform' };
  if (!ARCHES.has(report.arch)) return { ok: false, reason: 'bad arch' };
  if (!validDate(report.period_start) || !validDate(report.period_end)) return { ok: false, reason: 'bad period' };
  if (report.period_start > report.period_end) return { ok: false, reason: 'period_start after period_end' };
  if (!Array.isArray(report.errors) || report.errors.length > MAX_ERRORS) return { ok: false, reason: 'bad errors' };

  const seen = new Set();
  for (const entry of report.errors) {
    const reason = validateError(entry);
    if (reason) return { ok: false, reason };
    if (seen.has(entry.fingerprint)) return { ok: false, reason: 'duplicate fingerprint' };
    seen.add(entry.fingerprint);
  }
  return { ok: true, report };
}
