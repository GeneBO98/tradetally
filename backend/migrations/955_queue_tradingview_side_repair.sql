-- TradingView shorts were imported as longs that close before they open. The
-- job separates the two sides with the P&L engine and checks that the total
-- stays the same.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'tradingview_side_repair', jsonb_build_object('userId', user_id), 2, user_id, 'pending', NOW()
FROM (
  SELECT DISTINCT t.user_id
  FROM trades t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END) leg
  WHERE t.broker = 'tradingview' AND t.side = 'long'
    AND COALESCE(leg->>'exitTime', leg->>'exit_time') < COALESCE(leg->>'entryTime', leg->>'entry_time')
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q
  WHERE q.type = 'tradingview_side_repair' AND q.user_id = affected.user_id AND q.status = 'pending'
);
