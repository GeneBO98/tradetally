// TradeTally anonymous error report ingest (Cloudflare Worker + D1).
//
//   POST /v1/report  - accept one daily report from an install (see TELEMETRY.md)
//   GET  /v1/stats   - public aggregate view of the last 30 days
//
// Privacy: the connecting IP address and request headers are never read or
// stored. Only the validated report fields and the UTC receive date are kept.

import { MAX_BODY_BYTES, validateReport } from './validate.js';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const RETENTION_DAYS = 180;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

async function readBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) return { error: 'payload too large', status: 413 };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { error: 'payload too large', status: 413 };
  try {
    return { body: JSON.parse(text) };
  } catch (_) {
    return { error: 'invalid json', status: 400 };
  }
}

async function handleReport(request, env) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) {
    return json({ error: 'expected application/json' }, 415);
  }
  const { body, error, status } = await readBody(request);
  if (error) return json({ error }, status);

  const result = validateReport(body);
  if (!result.ok) return json({ error: result.reason }, 422);
  const report = result.report;

  const receivedDate = new Date().toISOString().slice(0, 10);
  const errorTotal = report.errors.reduce((sum, e) => sum + e.count, 0);

  // A retried report for the same install and day replaces the earlier copy.
  const statements = [
    env.DB.prepare('DELETE FROM error_counts WHERE install_id = ? AND report_date = ?')
      .bind(report.install_id, report.period_end),
    env.DB.prepare(
      `INSERT OR REPLACE INTO reports
         (install_id, report_date, period_start, received_date, app_version, install_type,
          node_major, postgres_major, platform, arch, error_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      report.install_id, report.period_end, report.period_start, receivedDate, report.app_version,
      report.install_type, report.node_major, report.postgres_major, report.platform, report.arch, errorTotal
    ),
    ...report.errors.map((e) =>
      env.DB.prepare(
        `INSERT INTO error_counts
           (install_id, report_date, fingerprint, app_version, kind, error_name, error_code,
            http_method, route, status, frames, count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        report.install_id, report.period_end, e.fingerprint, report.app_version, e.kind, e.error_name,
        e.error_code, e.http_method, e.route, e.status, JSON.stringify(e.frames), e.count
      )
    )
  ];
  await env.DB.batch(statements);
  return new Response(null, { status: 204 });
}

async function handleStats(env) {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [installs, versions, topErrors] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS installs, COUNT(*) AS reports FROM reports WHERE report_date >= ?').bind(since),
    env.DB.prepare(
      `SELECT app_version, install_type, COUNT(DISTINCT install_id) AS installs
         FROM reports WHERE report_date >= ?
        GROUP BY app_version, install_type ORDER BY installs DESC LIMIT 50`
    ).bind(since),
    env.DB.prepare(
      `SELECT fingerprint, kind, error_name, error_code, http_method, route, status, frames,
              MAX(app_version) AS latest_version,
              COUNT(DISTINCT install_id) AS installs, SUM(count) AS occurrences
         FROM error_counts WHERE report_date >= ?
        GROUP BY fingerprint ORDER BY installs DESC, occurrences DESC LIMIT 50`
    ).bind(since)
  ]);
  return json(
    {
      since,
      installs_reporting: installs.results[0]?.installs || 0,
      reports: installs.results[0]?.reports || 0,
      versions: versions.results,
      top_errors: topErrors.results.map((row) => ({ ...row, frames: JSON.parse(row.frames || '[]') }))
    },
    200,
    { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/v1/report') {
        if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, { Allow: 'POST' });
        return await handleReport(request, env);
      }
      if (url.pathname === '/v1/stats' && request.method === 'GET') {
        return await handleStats(env);
      }
      return json({ error: 'not found' }, 404);
    } catch (_) {
      return json({ error: 'internal error' }, 500);
    }
  },

  // Daily cleanup so raw rows are not kept forever.
  async scheduled(_event, env) {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM error_counts WHERE report_date < ?').bind(cutoff),
      env.DB.prepare('DELETE FROM reports WHERE report_date < ?').bind(cutoff)
    ]);
  }
};
