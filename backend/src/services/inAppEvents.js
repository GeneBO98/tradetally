const db = require('../config/database');
const notifications = require('./notificationService');

// Keep titles consistent in the bell and the full inbox.
const labels = {
  trade_review: 'Trades to check', trades_updated: 'Trades updated',
  sync_failed: 'Broker sync interrupted', sync_recovered: 'Broker sync restored',
  import_review: 'Import needs review', import_partial: 'Partial import',
  import_done: 'Import completed', symbols_pending: 'Unresolved symbols',
  payment_failed: 'Payment failed',
  feature_available: 'Product update', report_ready: 'Weekly report ready',
  journal_prompt: 'Journal reminder', pattern_detected: 'Behavioral insight',
  trade_milestone: 'Trading milestone'
};

async function send(user, kind, key, message, extra = {}) {
  if (!user || !key || !labels[kind]) return;
  const data = { title: labels[kind], message, ...extra };
  try {
    const result = await db.query(`
      WITH claimed AS (
        INSERT INTO in_app_events(user_id, kind, event_key) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING notification_id
      )
      INSERT INTO notifications(id,user_id,type,data)
      SELECT notification_id,$1,$2,$4 FROM claimed RETURNING id
    `, [user, kind, String(key), data]);
    if (result.rows.length) await notifications.sendSSENotification(user, { type: 'in_app_update', data });
  } catch (err) {
    console.warn('[IN-APP] Could not save', kind, err.message);
  }
}

async function resolve(user, kind, key) {
  try {
    const result = await db.query(`
      WITH closed AS (
        UPDATE in_app_events SET resolved_at = now()
        WHERE user_id=$1 AND kind=$2 AND event_key=$3 AND resolved_at IS NULL
        RETURNING notification_id
      ), marked AS (
        UPDATE notifications SET read=true, data=data || '{"resolved":true}'::jsonb
        WHERE id IN (SELECT notification_id FROM closed)
      ) SELECT notification_id FROM closed
    `, [user, kind, String(key)]);
    return result.rows.length > 0;
  } catch (err) {
    console.warn('[IN-APP] Could not resolve', kind, err.message);
    return false;
  }
}

async function importResult(user, importId, { imported, failed, review }) {
  const extra = { importId };
  if (review) {
    await send(user, 'import_review', importId,
      `${imported} imported. ${review} need review.${failed ? ' ' + failed + ' failed.' : ''} Open the import to review your trades.`, extra);
  } else if (imported && failed) {
    await send(user, 'import_partial', importId, `${imported} imported, ${failed} failed. Review the affected trades before retrying.`, extra);
  }
}

module.exports = { send, resolve, importResult, labels };
