-- Only repair complete, engine-stamped buy/sell histories with reconciled
-- quantities and realized P&L. Do not infer missing user edits or broker fills.
-- Parse timestamps defensively so one malformed legacy row cannot block startup.
CREATE OR REPLACE FUNCTION pg_temp.journal_fill_time(value text)
RETURNS timestamptz LANGUAGE plpgsql AS $body$
BEGIN
  IF value ~ '^(19|20)[0-9]{2}-[0-9]{2}-[0-9]{2}T.*(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RETURN value::timestamptz;
  END IF;
  RETURN NULL;
EXCEPTION WHEN data_exception THEN
  RETURN NULL;
END
$body$;

CREATE TEMP TABLE journal_repaired_exits ON COMMIT DROP AS
WITH fills AS (
  SELECT t.id, e->>'action' = CASE WHEN t.side = 'long' THEN 'buy' ELSE 'sell' END AS opening,
    e->>'action' AS action, e ? 'realized_pnl' AS stamped,
    CASE WHEN jsonb_typeof(e->'quantity') = 'number' THEN (e->>'quantity')::numeric END AS qty,
    CASE WHEN jsonb_typeof(e->'price') = 'number' THEN (e->>'price')::numeric END AS price,
    CASE WHEN jsonb_typeof(e->'realized_pnl') = 'number' THEN (e->>'realized_pnl')::numeric END AS realized,
    pg_temp.journal_fill_time(e->>'datetime') AS filled_at
  FROM trades t
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END
  ) AS fills(e)
  WHERE t.side IN ('long','short') AND t.quantity > 0 AND t.entry_price > 0
    AND ((t.exit_price IS NULL AND t.pnl IS NOT NULL) OR t.exit_price IS NOT NULL OR t.exit_time IS NOT NULL)
), totals AS (
  SELECT id, SUM(qty) FILTER (WHERE opening) AS opened,
    COALESCE(SUM(qty) FILTER (WHERE NOT opening), 0) AS closed,
    SUM(price * qty) FILTER (WHERE NOT opening) AS proceeds,
    MAX(filled_at) FILTER (WHERE NOT opening) AS last_exit,
    SUM(realized) AS net
  FROM fills
  GROUP BY id
  HAVING BOOL_AND(COALESCE(stamped AND action IN ('buy','sell') AND qty > 0 AND price >= 0
    AND filled_at IS NOT NULL AND opening = (realized IS NULL), false))
    AND COALESCE(MAX(filled_at) FILTER (WHERE opening) <= MIN(filled_at) FILTER (WHERE NOT opening), true)
), candidates AS (
  SELECT t.id, CASE WHEN f.opened = f.closed THEN f.proceeds / NULLIF(f.closed,0) END AS price,
    CASE WHEN f.opened = f.closed THEN f.last_exit END AS closed_at
  FROM trades t JOIN totals f ON f.id = t.id
  WHERE t.quantity = f.opened AND ROUND(f.net, 6) IS NOT DISTINCT FROM t.pnl
    AND ((f.closed = f.opened AND t.exit_price IS NULL AND t.exit_time IS NULL
          AND ROUND(f.proceeds / NULLIF(f.closed, 0), 6) < 1000000000)
      OR (f.closed < f.opened AND (t.exit_price IS NOT NULL OR t.exit_time IS NOT NULL)))
), repaired AS (
  UPDATE trades t SET exit_price = c.price, exit_time = c.closed_at,
    r_value = NULL, mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
    quality_grade = NULL, quality_score = NULL, quality_metrics = NULL, updated_at = NOW()
  FROM candidates c WHERE t.id = c.id
  RETURNING t.id, t.user_id
)
SELECT id, user_id FROM repaired;

INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT DISTINCT jobs.kind, jsonb_build_object('userId', r.user_id), 4, r.user_id, 'pending', NOW()
FROM journal_repaired_exits r CROSS JOIN (VALUES ('mae_recalc'), ('quality_backfill')) AS jobs(kind)
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q WHERE q.type = jobs.kind AND q.user_id = r.user_id AND q.status = 'pending'
);

-- Restore missing net R only for well-defined positive risk. Unknown futures
-- multipliers and positions with trailed stops remain unavailable.
WITH risks AS (
  SELECT id, pnl, quantity *
    CASE WHEN side = 'long' THEN entry_price - stop_loss
         WHEN side = 'short' THEN stop_loss - entry_price END *
    CASE WHEN instrument_type = 'option' THEN COALESCE(NULLIF(contract_size, 0), 100)
         WHEN instrument_type = 'future' THEN point_value ELSE 1 END AS risk
  FROM trades
  WHERE r_value IS NULL AND exit_price IS NOT NULL AND pnl IS NOT NULL
    AND ((instrument_type = 'option' AND exit_price = 0) OR id IN (SELECT id FROM journal_repaired_exits))
    AND stop_loss > 0 AND entry_price > 0 AND quantity > 0
)
UPDATE trades t SET r_value = ROUND(r.pnl / NULLIF(r.risk, 0), 2)
FROM risks r WHERE t.id = r.id AND r.risk > 0 AND ABS(r.pnl / NULLIF(r.risk, 0)) < 99999999;

DELETE FROM analytics_cache;
