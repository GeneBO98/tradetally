const db = require('../config/database');
const cache = require('../utils/cache');

// The payload itself identifies this generation. Never let a slow model put an
// invalidated summary back, overwrite a newer response, or extend the TTL.
const pending = new WeakMap();

function start(userId, key, payload, rewrite) {
  const task = Promise.resolve().then(async () => {
    // A no-op or failed rewrite also completes the shared pending state.
    let summaries = payload.summaries;
    try {
      summaries = await rewrite(payload.summaries);
    } catch {
      console.warn('[AI] Keeping calculated insights after an enrichment failure');
    }
    if (cache.get(key) !== payload) return;
    const updated = { ...payload, summaries, summary: summaries[0] || null };
    const result = await db.query(
      `UPDATE analytics_cache SET data = $3::jsonb
       WHERE user_id = $1 AND cache_key = $2 AND expires_at > CURRENT_TIMESTAMP
         AND data->>'analysisDate' = $4`,
      [userId, key, JSON.stringify(updated), payload.analysisDate]
    );
    // Mutate only this generation, retaining the original memory cache expiry.
    if (cache.get(key) !== payload) return;
    if (result.rowCount === 1) Object.assign(payload, updated);
    else cache.del(key);
  }).catch(() => {
    console.warn('[AI] Could not publish the completed insight summary');
  }).finally(() => pending.delete(payload));
  pending.set(payload, task);
}

module.exports = { start, pendingFor: payload => pending.get(payload) };
