const db = require('../config/database');

/**
 * One import at a time per user. Two imports that run together each read the
 * stored trades before the other has written, so neither sees the overlap and
 * the same file uploaded twice is stored twice. Holds a pooled connection, so
 * it works across processes. Returns the release function.
 */
async function lockImports(userId, { wait = 9 * 60 * 1000, retry = 1000 } = {}) {
  const key = `trade-import:${userId}`;
  const client = await db.connect();
  const until = Date.now() + wait;
  try {
    for (;;) {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [key]);
      if (rows[0].acquired) break;
      if (Date.now() >= until) throw new Error('Another import is still running. Try again when it has finished.');
      await new Promise(resolve => setTimeout(resolve, retry));
    }
  } catch (error) {
    client.release();
    throw error;
  }
  return async () => {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      client.release();
    } catch (error) {
      // Closing the connection drops the lock.
      client.release(error);
    }
  };
}

module.exports = { lockImports };
