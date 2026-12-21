-- Revenge checks now compare risk with risk and never count sizing down as
-- sizing up, so stored events from the earlier rule are analyzed again.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'revenge_analysis', jsonb_build_object('userId', user_id), 5, user_id, 'pending', NOW()
FROM (
  SELECT DISTINCT user_id FROM revenge_trading_events
  WHERE calculation_version IS DISTINCT FROM '2026-12-comparable-size-v5'
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q
  WHERE q.type = 'revenge_analysis' AND q.user_id = affected.user_id AND q.status = 'pending'
);
