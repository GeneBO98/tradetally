const db = require('../config/database');

const HEARTBEAT_MS = 20 * 1000;
const STALE = "status = 'running' AND heartbeat_at < NOW() - INTERVAL '90 seconds'";
const KEEP_FOR = '24 hours';
const INTERRUPTED = {
  error: 'This was interrupted before it finished. Please try again.',
  message: 'This was interrupted before it finished. Please try again.',
  code: 'INTERRUPTED'
};

/**
 * Keeps the outcome of work that outlives the request that started it, so a
 * page can be left and find the work running, finished or failed on return.
 */
class BackgroundTaskService {
  /**
   * Claim the work. Returns the new run_id, or null when the same work is
   * already running for this user.
   */
  static async start(userId, { kind, subject = '', input = null }) {
    await db.query(
      `DELETE FROM background_tasks
       WHERE created_at < NOW() - INTERVAL '${KEEP_FOR}' AND (status <> 'running' OR (${STALE}))`
    );
    const { rows } = await db.query(
      `INSERT INTO background_tasks AS t (user_id, kind, subject, input)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, kind, subject) DO UPDATE SET
         run_id = gen_random_uuid(), status = 'running', input = EXCLUDED.input,
         response_status = NULL, response_body = NULL, created_at = NOW(), heartbeat_at = NOW()
       WHERE t.status <> 'running' OR t.heartbeat_at < NOW() - INTERVAL '90 seconds'
       RETURNING run_id`,
      [userId, kind, subject, input]
    );
    return rows[0]?.run_id || null;
  }

  /**
   * Do the work and record how it ended. `work` resolves to the
   * { status, body } the page would have received. Never throws: nobody is
   * waiting on the request any more.
   */
  static async work(runId, work) {
    const heartbeat = setInterval(() => {
      db.query('UPDATE background_tasks SET heartbeat_at = NOW() WHERE run_id = $1', [runId])
        .catch(error => console.warn('[BACKGROUND_TASK] Heartbeat failed:', error.message));
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
      const { status, body } = await work();
      await db.query(
        `UPDATE background_tasks SET status = $2, response_status = $3, response_body = $4, heartbeat_at = NOW()
         WHERE run_id = $1`,
        [runId, status < 400 ? 'done' : 'failed', status, JSON.stringify(body ?? null)]
      );
    } catch (error) {
      // The heartbeat stops here, so the page is told it was interrupted.
      console.error('[BACKGROUND_TASK] Could not record the outcome:', error.message);
    } finally {
      clearInterval(heartbeat);
    }
  }

  static async get(userId, kind, subject = '') {
    const { rows } = await db.query(
      `SELECT run_id, kind, subject, input, response_status, response_body, created_at,
              CASE WHEN ${STALE} THEN 'interrupted' ELSE status END AS status
       FROM background_tasks
       WHERE user_id = $1 AND kind = $2 AND subject = $3
         AND (status = 'running' OR created_at > NOW() - INTERVAL '${KEEP_FOR}')`,
      [userId, kind, subject]
    );
    const task = rows[0];
    if (!task) return null;
    if (task.status !== 'interrupted') return task;
    return { ...task, status: 'failed', response_status: 503, response_body: INTERRUPTED };
  }

  /** The user is done with this outcome. Work still running is kept. */
  static async clear(userId, runId) {
    await db.query(
      `DELETE FROM background_tasks
       WHERE user_id = $1 AND run_id::text = $2 AND (status <> 'running' OR (${STALE}))`,
      [userId, runId]
    );
  }
}

module.exports = BackgroundTaskService;
module.exports.HEARTBEAT_MS = HEARTBEAT_MS;
