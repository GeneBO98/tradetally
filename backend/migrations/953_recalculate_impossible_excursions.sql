-- A closed trade's MFE cannot be below the profit it took, nor its MAE below
-- the loss. Stock values that break this came from candles that missed the
-- exit. Futures values were also measured on whole days, or on a different
-- contract month, so every calculated one is redone; NinjaTrader exports
-- supply their own. The job names its trades so post-exit values are redone too.
WITH moves AS (
  SELECT id, (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity AS gross
  FROM trades
  WHERE COALESCE(instrument_type, 'stock') = 'stock' AND exit_time IS NOT NULL
    AND (broker = 'Sample' AND 'sample' = ANY(tags)) IS NOT TRUE
), cleared AS (
  UPDATE trades t
  SET mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL, updated_at = NOW()
  WHERE (t.id IN (SELECT m.id FROM moves m JOIN trades s ON s.id = m.id
      WHERE m.gross > s.mfe * 1.01 + 0.01 OR -m.gross > s.mae * 1.01 + 0.01)
    OR (t.instrument_type IN ('future', 'futures') AND t.broker IS DISTINCT FROM 'ninjatrader'
      AND t.exit_time IS NOT NULL
      AND (t.mae IS NOT NULL OR t.mfe IS NOT NULL OR t.post_exit_mae IS NOT NULL OR t.post_exit_mfe IS NOT NULL)))
  RETURNING t.id, t.user_id
)
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'mae_recalc', jsonb_build_object('userId', user_id, 'tradeIds', jsonb_agg(id), 'includePostExit', true),
       4, user_id, 'pending', NOW()
FROM cleared GROUP BY user_id;

DELETE FROM analytics_cache;
