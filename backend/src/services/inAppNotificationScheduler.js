const db = require('../config/database');
const events = require('./inAppEvents');
const TierService = require('./tierService');
const { openSql } = require('./tradeReview');

// Read committed outcomes, including work done by other processes. A durable
// claim in inAppEvents makes overlapping scans and multiple workers safe.
const queries = {
  import_done: `
    SELECT user_id,id AS key,trades_imported AS total FROM import_logs
    WHERE status='completed' AND trades_imported>0 AND coalesce(trades_failed,0)=0
      AND result_seen_at IS NULL AND completed_at-created_at >= interval '1 minute'
      AND completed_at BETWEEN greatest(now()-interval '1 day',
        (SELECT installed_at FROM in_app_rollout WHERE id=1)) AND now()-interval '30 seconds'
      AND coalesce(error_details->>'manual_review_count','0')='0'`,
  report_ready: `
    SELECT r.user_id, r.period_start::text AS key FROM edge_reports r
    JOIN user_settings s ON s.user_id=r.user_id AND s.edge_report_enabled
    WHERE r.created_at > now()-interval '1 day'`,
  journal_prompt: `
    WITH recent AS (
      SELECT t.user_id, (t.exit_time AT TIME ZONE coalesce(z.name,'UTC'))::date AS day,
        now() AT TIME ZONE coalesce(z.name,'UTC') AS local_now
      FROM trades t JOIN users u ON u.id=t.user_id
      LEFT JOIN pg_timezone_names z ON z.name=u.timezone
      WHERE t.exit_time BETWEEN now()-interval '1 day' AND now()
        AND NOT coalesce('sample'=ANY(t.tags),false)
    )
    SELECT user_id, day::text AS key, count(*) AS total FROM recent r
    WHERE day=local_now::date AND local_now::time >= time '18:00'
      AND NOT EXISTS (SELECT 1 FROM diary_entries d WHERE d.user_id=r.user_id AND d.entry_date=r.day AND d.entry_type='diary')
    GROUP BY user_id,day`,
  trade_milestone: `
    WITH counts AS (
      SELECT user_id, count(*) AS total,
        count(*) FILTER (WHERE created_at <= now()-interval '1 day') AS prior
      FROM trades WHERE user_id IN (SELECT user_id FROM trades WHERE created_at > now()-interval '1 day')
        AND NOT coalesce('sample'=ANY(tags),false)
      GROUP BY user_id
    ) SELECT user_id, max(goal) AS key FROM counts CROSS JOIN unnest(ARRAY[100,500,1000]) goal
      WHERE prior < goal AND total >= goal GROUP BY user_id`,
  pattern_detected: `
    SELECT DISTINCT ON (p.user_id) p.user_id, p.id AS key FROM behavioral_patterns p
    JOIN users u ON u.id=p.user_id AND u.notify_trade_reminders
    WHERE p.created_at > now()-interval '1 day' AND p.detected_at > now()-interval '7 days'
      AND p.severity IN ('medium','high')
      AND EXISTS (SELECT 1 FROM behavioral_patterns prev WHERE prev.user_id=p.user_id
        AND prev.pattern_type=p.pattern_type AND prev.detected_at < p.detected_at
        AND prev.detected_at > p.detected_at-interval '30 days')
      AND NOT EXISTS (SELECT 1 FROM in_app_events e WHERE e.user_id=p.user_id
        AND e.kind='pattern_detected' AND e.created_at > now()-interval '7 days')
    ORDER BY p.user_id,p.created_at DESC`,
  feature_available: `
    SELECT u.id AS user_id, p.release_key AS key, p.message, p.area
    FROM users u JOIN in_app_product_updates p ON now() BETWEEN p.starts_at AND p.ends_at
    WHERE u.notify_product_updates AND u.last_login_at > now()-interval '7 days'
      AND CASE p.area
        WHEN 'imports' THEN EXISTS (SELECT 1 FROM import_logs i WHERE i.user_id=u.id AND i.created_at > now()-interval '30 days')
        WHEN 'broker_sync' THEN EXISTS (SELECT 1 FROM broker_connections c WHERE c.user_id=u.id AND c.connection_status='active')
        WHEN 'diary' THEN EXISTS (SELECT 1 FROM diary_entries d WHERE d.user_id=u.id AND d.created_at > now()-interval '30 days')
        WHEN 'metrics' THEN EXISTS (SELECT 1 FROM trades t WHERE t.user_id=u.id AND NOT coalesce('sample'=ANY(t.tags),false))
      END`
};

const messages = {
  import_done: row => `Your background import finished with ${row.total} trades saved. Open the results.`,
  report_ready: () => 'Your weekly Edge Report is ready. Review your trading patterns.',
  journal_prompt: row => `You closed ${row.total} ${Number(row.total) === 1 ? 'trade' : 'trades'} on ${row.key}. What would you repeat or change? Add a journal entry.`,
  trade_milestone: row => `You’ve logged ${row.key} trades. Explore your performance in Metrics.`,
  pattern_detected: () => 'A behavior has shown up more than once in the last month. Review your behavioral analytics.',
  feature_available: row => row.message
};

async function scan(kind) {
  const optional = ['journal_prompt','trade_milestone','pattern_detected','report_ready'].includes(kind);
  const result = await db.query(`
    SELECT candidate.* FROM (${queries[kind]}) candidate
    JOIN users recipient ON recipient.id=candidate.user_id AND recipient.is_active
    WHERE ${optional ? 'recipient.notify_engagement AND' : ''}
      NOT EXISTS (SELECT 1 FROM in_app_events e WHERE e.user_id=candidate.user_id
        AND e.kind=$1 AND e.event_key=candidate.key::text)
  `, [kind]);
  for (const row of result.rows) {
    if (['pattern_detected','report_ready'].includes(kind) && !await TierService.isProUser(row.user_id)) continue;
    const extra = kind === 'journal_prompt' ? { date: row.key }
      : kind === 'import_done' ? { importId: row.key }
      : kind === 'feature_available' ? { area: row.area } : {};
    await events.send(row.user_id, kind, row.key, messages[kind](row), extra);
  }
}

async function syncHealth() {
  // Scheduled attempts since the last clean result form one incident. A
  // successful manual sync can close it. Confirmation polling is independent.
  const { rows } = await db.query(`
    SELECT c.id,c.user_id,c.broker_type,c.connection_status,ok.completed_at AS healthy,
      failures.first_id, failures.total, incident.event_key
    FROM broker_connections c
    LEFT JOIN LATERAL (
      SELECT completed_at FROM broker_sync_logs l WHERE l.connection_id=c.id
        AND l.status='completed' AND coalesce(l.trades_failed,0)=0
        AND l.sync_type <> 'ibkr_confirmation' AND completed_at IS NOT NULL
        AND coalesce(l.sync_details->>'outcome','success')='success'
      ORDER BY completed_at DESC LIMIT 1
    ) ok ON true
    LEFT JOIN LATERAL (
      SELECT (array_agg(l.id ORDER BY completed_at,id))[1] AS first_id,count(*) AS total
      FROM broker_sync_logs l WHERE l.connection_id=c.id AND l.sync_type='scheduled'
        AND l.status='failed' AND l.completed_at > coalesce(ok.completed_at,'-infinity')
    ) failures ON true
    LEFT JOIN in_app_events incident ON incident.user_id=c.user_id AND incident.kind='sync_failed'
      AND incident.resolved_at IS NULL AND split_part(incident.event_key,':',1)=c.id::text
    WHERE incident.event_key IS NOT NULL OR (c.auto_sync_enabled AND failures.total>=2)
  `);
  for (const row of rows) {
    const key = row.id + ':' + row.first_id;
    if (row.event_key && row.event_key !== key && row.healthy) {
      await events.resolve(row.user_id, 'sync_failed', row.event_key);
      await events.send(row.user_id, 'sync_recovered', row.event_key, `Your ${row.broker_type} sync succeeded again. Review the latest sync.`);
    }
    if (row.total >= 2 && !row.event_key && !['expired','revoked'].includes(row.connection_status)) {
      await events.send(row.user_id, 'sync_failed', key, `Two automatic ${row.broker_type} syncs failed. Your journal may be missing trades. Check Broker Sync.`);
    }
  }
}

async function closeResolved() {
  const { rows } = await db.query(`
    SELECT e.* FROM in_app_events e WHERE resolved_at IS NULL AND (
      (kind='trade_review' AND NOT EXISTS (SELECT 1 FROM trades t WHERE t.user_id=e.user_id AND ${openSql('t')})) OR
      (kind='journal_prompt' AND EXISTS (SELECT 1 FROM diary_entries d
        WHERE d.user_id=e.user_id AND d.entry_date::text=e.event_key AND d.entry_type='diary'))
      OR (kind='symbols_pending' AND NOT EXISTS (
        SELECT 1 FROM trades t WHERE t.user_id=e.user_id AND t.symbol ~ '^[0-9A-Z]{9}$'
          AND NOT EXISTS (SELECT 1 FROM cusip_mappings m WHERE m.cusip=t.symbol AND (m.user_id=e.user_id OR m.user_id IS NULL))))
    )`);
  for (const row of rows) await events.resolve(row.user_id, row.kind, row.event_key);
}

// The inbox shows the last 30 days. Someone who has been away longer has not
// seen what changed in their trades or needs a check, so keep an unread one current.
async function renewUnread() {
  await db.query(`UPDATE notifications n SET created_at=now() FROM in_app_events e
    WHERE e.notification_id=n.id AND e.kind IN ('trade_review','trades_updated') AND e.resolved_at IS NULL
      AND NOT n.read AND n.created_at < now()-interval '25 days'`);
}

let running = false;
async function run() {
  if (running) return;
  running = true;
  try {
    for (const task of [syncHealth, closeResolved, renewUnread, ...Object.keys(queries).map(kind => () => scan(kind))]) {
      try { await task(); } catch (err) { console.warn('[IN-APP] Scan failed:', err.message); }
    }
  } finally { running = false; }
}

function start() {
  run();
  setInterval(run, 5 * 60 * 1000).unref();
}

module.exports = { start, run, scan, syncHealth, closeResolved, renewUnread, queries };
