-- Micro Bitcoin (MBT) is a tenth of a bitcoin, so one index point is worth
-- $0.10. It was stored as $50. Trades whose P&L was calculated at $50 are
-- recalculated; the rest already hold the right P&L and only need the value.
WITH wrong AS (
  SELECT id, (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity AS points,
         COALESCE(commission, 0) + COALESCE(fees, 0) AS costs, pnl
  FROM trades
  WHERE instrument_type IN ('future', 'futures') AND point_value = 50
    AND (UPPER(underlying_asset) = 'MBT' OR symbol ~* '^([A-Z_]+:)?/?MBT([FGHJKMNQUVXZ]\d{1,4}|\d*!)?$')
), corrected AS (
  UPDATE trades t
  SET point_value = 0.1,
      pnl = CASE WHEN old.at_fifty THEN w.points * 0.1 - w.costs ELSE t.pnl END,
      pnl_percent = CASE WHEN old.at_fifty AND t.entry_price > 0 AND t.quantity > 0
        THEN (w.points * 0.1 - w.costs) / (t.entry_price * t.quantity * 0.1) * 100 ELSE t.pnl_percent END,
      executions = CASE WHEN old.at_fifty AND jsonb_typeof(t.executions) = 'array' THEN COALESCE((
          SELECT jsonb_agg(CASE WHEN jsonb_typeof(e) = 'object'
            THEN e - 'realized_pnl' - 'gross_realized_pnl' - 'exit_date' ELSE e END ORDER BY n)
          FROM jsonb_array_elements(t.executions) WITH ORDINALITY AS fills(e, n)
        ), t.executions) ELSE t.executions END,
      r_value = NULL, mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
      updated_at = NOW()
  FROM wrong w
  CROSS JOIN LATERAL (SELECT COALESCE(ABS(w.points) > 0
    AND ABS(w.pnl - (w.points * 50 - w.costs)) < GREATEST(0.05, ABS(w.points) * 0.05), FALSE) AS at_fifty) old
  WHERE t.id = w.id
  RETURNING t.user_id, t.id
)
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT job.type, job.data, 4, a.user_id, 'pending', NOW()
FROM (SELECT user_id, jsonb_agg(id) AS ids FROM corrected GROUP BY user_id) a
CROSS JOIN LATERAL (VALUES
  ('r_value_backfill', jsonb_build_object('userId', a.user_id)),
  ('mae_recalc', jsonb_build_object('userId', a.user_id, 'tradeIds', a.ids, 'includePostExit', true))
) AS job(type, data)
WHERE job.type = 'mae_recalc' OR NOT EXISTS (SELECT 1 FROM job_queue q
  WHERE q.type = job.type AND q.user_id = a.user_id AND q.status = 'pending');

DELETE FROM analytics_cache;
