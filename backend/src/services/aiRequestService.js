const { randomUUID } = require('crypto');
const db = require('../config/database');

const HEARTBEAT_MS = 20 * 1000;
const STALE_AFTER = '90 seconds';
const KEEP_FOR = '24 hours';
const UNAVAILABLE = 'AI analysis is temporarily unavailable. Please try again shortly.';
const INTERRUPTED = 'This was interrupted before it finished. Please try again.';

// Messages written for the user. Anything else may carry provider details and
// is replaced before it is stored.
const PUBLIC_ERRORS = /Insufficient credits|require a Pro subscription|Trade ID is required|Trade not found|Session not found|Session (?:has|is) |Maximum follow-up/;
const PUBLIC_CODES = ['AI_FOLLOWUP_NOT_TRADING_RELATED', 'AI_IMAGE_INPUT_REJECTED'];

function publicMessage(error) {
  return PUBLIC_CODES.includes(error.code) || PUBLIC_ERRORS.test(error.message) ? error.message : UNAVAILABLE;
}

function conflict(message) {
  return Object.assign(new Error(message), { code: 'AI_REQUEST_CONFLICT', status: 409 });
}

const SELECT = `
  SELECT r.request_id, r.kind, r.session_id, r.message, r.result, r.created_at,
         CASE WHEN r.status = 'running' AND r.heartbeat_at < NOW() - INTERVAL '${STALE_AFTER}' THEN 'failed' ELSE r.status END AS status,
         CASE WHEN r.status = 'running' AND r.heartbeat_at < NOW() - INTERVAL '${STALE_AFTER}' THEN '${INTERRUPTED}' ELSE r.error END AS error,
         COALESCE(r.trade_id, s.trade_summary->>'trade_id') AS trade_id,
         CASE
           WHEN r.kind = 'chat' OR s.trade_summary->>'analysis_type' = 'chat' THEN 'chat'
           WHEN r.trade_id IS NOT NULL OR s.trade_summary->>'analysis_type' = 'single_trade' THEN 'single_trade'
           ELSE 'performance'
         END AS session_type
  FROM ai_requests r
  LEFT JOIN ai_sessions s ON s.id = r.session_id`;

/**
 * Keeps a record of AI work while it runs, so a client that left the page can
 * return to it: still running, answered, or failed.
 */
class AIRequestService {
  /**
   * Run `work` with a record of it. The outcome is kept only when the client
   * sent a request_id, since without one it cannot ask for it later.
   */
  static async run(userId, { request_id, kind, session_id = null, trade_id = null, message = null }, work) {
    const id = await this.start(userId, { request_id: request_id || randomUUID(), kind, session_id, trade_id, message });

    const heartbeat = setInterval(() => {
      db.query('UPDATE ai_requests SET heartbeat_at = NOW() WHERE id = $1', [id])
        .catch(error => console.warn('[AI_REQUEST] Heartbeat failed:', error.message));
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
      const result = await work();
      const { trade_query = null, suggested_memory_note = null } = result;
      await this.finish(id, !!request_id, {
        status: 'done',
        session_id: result.session_id || session_id,
        result: { trade_query, suggested_memory_note }
      });
      return result;
    } catch (error) {
      await this.finish(id, !!request_id, { status: 'failed', session_id, error: publicMessage(error) });
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  static async start(userId, { request_id, kind, session_id, trade_id, message }) {
    await db.query(
      `DELETE FROM ai_requests
       WHERE user_id = $1 AND status <> 'running' AND created_at < NOW() - INTERVAL '${KEEP_FOR}'`,
      [userId]
    );
    // Work the server lost must not keep its conversation blocked.
    await db.query(
      `UPDATE ai_requests SET status = 'failed', error = $2
       WHERE user_id = $1 AND status = 'running' AND heartbeat_at < NOW() - INTERVAL '${STALE_AFTER}'`,
      [userId, INTERRUPTED]
    );

    let inserted;
    try {
      inserted = await db.query(
        `INSERT INTO ai_requests (user_id, request_id, kind, session_id, trade_id, message)
         SELECT $1::uuid, $2, $3, $4::uuid, $5, $6
         WHERE $4::uuid IS NULL OR EXISTS (SELECT 1 FROM ai_sessions WHERE id = $4::uuid AND user_id = $1::uuid)
         RETURNING id`,
        [userId, request_id, kind, session_id, trade_id, message]
      );
    } catch (error) {
      if (error.code !== '23505') throw error;
      throw conflict(error.constraint === 'idx_ai_requests_session_running'
        ? 'The last question in this conversation is still being answered.'
        : 'This request is already being worked on.');
    }
    if (!inserted.rows.length) throw new Error('Session not found or access denied');
    return inserted.rows[0].id;
  }

  /** Never throws: the answer itself is already stored, or already failed. */
  static async finish(id, keep, { status, session_id = null, error = null, result = null }) {
    try {
      if (!keep) {
        await db.query('DELETE FROM ai_requests WHERE id = $1', [id]);
        return;
      }
      await db.query(
        'UPDATE ai_requests SET status = $2, session_id = $3, error = $4, result = $5 WHERE id = $1',
        [id, status, session_id, error, result && JSON.stringify(result)]
      );
    } catch (updateError) {
      console.error('[AI_REQUEST] Could not record the outcome:', updateError.message);
    }
  }

  /** Everything the user has not seen the outcome of yet, newest first. */
  static async list(userId) {
    const result = await db.query(
      `${SELECT}
       WHERE r.user_id = $1 AND (r.status = 'running' OR r.created_at > NOW() - INTERVAL '${KEEP_FOR}')
       ORDER BY r.created_at DESC
       LIMIT 20`,
      [userId]
    );
    return result.rows;
  }

  static async get(userId, requestId) {
    const result = await db.query(`${SELECT} WHERE r.user_id = $1 AND r.request_id = $2`, [userId, requestId]);
    return result.rows[0] || null;
  }

  /** Forget an outcome once the user has seen it. Running work is kept. */
  static async acknowledge(userId, requestId) {
    await db.query(
      `DELETE FROM ai_requests
       WHERE user_id = $1 AND request_id = $2
         AND (status <> 'running' OR heartbeat_at < NOW() - INTERVAL '${STALE_AFTER}')`,
      [userId, requestId]
    );
  }
}

module.exports = AIRequestService;
module.exports.HEARTBEAT_MS = HEARTBEAT_MS;
