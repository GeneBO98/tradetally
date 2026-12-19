-- Only the original nightly 944 cleared data. The trades.updated_at trigger
-- and migrations.applied_at both use the same transaction timestamp.
-- Queue a best-effort estimate for those still missing both values. Exact
-- manual inputs can only be recovered from a backup.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT DISTINCT 'mae_recalc', jsonb_build_object('userId', t.user_id),
       4, t.user_id, 'pending', NOW()
FROM migrations m
JOIN trades t ON t.updated_at = m.applied_at
WHERE m.filename = '944_clear_coarse_yahoo_mae_mfe.sql'
  AND m.checksum = '25d66eb5b88dd9338a780dc1a30cabb46e5dd3c52a9fc48b896050259e1e3c32'
  AND t.instrument_type = 'stock'
  AND (t.broker = 'Sample' AND 'sample' = ANY(t.tags)) IS NOT TRUE
  AND t.exit_time > t.entry_time AND t.exit_time < t.entry_time + INTERVAL '1 hour'
  AND t.entry_time < t.updated_at - INTERVAL '60 days'
  AND t.entry_price > 0 AND t.exit_price > 0 AND t.pnl IS NOT NULL
  AND t.mae IS NULL AND t.mfe IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM job_queue j
    WHERE j.type = 'mae_recalc' AND j.user_id = t.user_id AND j.status = 'pending'
      AND j.data->>'importId' IS NULL
      AND j.data->>'cursorId' IS NULL
  );
