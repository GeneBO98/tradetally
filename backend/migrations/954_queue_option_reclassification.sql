-- Spelled-out option contracts were imported as shares, which leaves the
-- contract multiplier out of their P&L. The job reads each symbol with the
-- same parser new imports use, so no contract format is repeated here.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'option_reclassification', jsonb_build_object('userId', user_id), 2, user_id, 'pending', NOW()
FROM (
  SELECT DISTINCT user_id FROM trades
  WHERE COALESCE(instrument_type, 'stock') = 'stock'
    AND (symbol ~* '\d{6}[CP]\d' OR symbol ~* '\s.*\d.*(C|P|CALL|PUT)$')
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q
  WHERE q.type = 'option_reclassification' AND q.user_id = affected.user_id AND q.status = 'pending'
);
