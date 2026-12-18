-- Enqueue MAE/MFE recalculation for users whose closed trades are missing
-- persisted MAE/MFE (e.g. imports that stalled behind un-enrichable head rows
-- or predate the Yahoo Finance stock candle fallback).
--
-- Idempotent: skips users who already have a pending mae_recalc job.
-- Non-Pro users on hosted instances are fast-skipped by processMAERecalc.

INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT
  'mae_recalc',
  jsonb_build_object('userId', affected.user_id),
  4,
  affected.user_id,
  'pending',
  NOW()
FROM (
  SELECT DISTINCT t.user_id
  FROM trades t
  WHERE (t.broker = 'Sample' AND 'sample' = ANY(t.tags)) IS NOT TRUE
    AND t.entry_time IS NOT NULL
    AND t.exit_time IS NOT NULL
    AND t.exit_time > t.entry_time
    AND t.entry_price > 0
    AND t.exit_price > 0
    AND t.pnl IS NOT NULL
    AND t.mae IS NULL
    AND t.mfe IS NULL
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue jq
  WHERE jq.type = 'mae_recalc'
    AND jq.user_id = affected.user_id
    AND jq.status = 'pending'
);
