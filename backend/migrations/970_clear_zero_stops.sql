-- Some imports stored "no stop" as 0, so the whole entry price of a long counted
-- as risk. A short option can have a target of zero; nothing else can.
UPDATE trades SET stop_loss = NULL, r_value = NULL, updated_at = NOW() WHERE stop_loss <= 0;
UPDATE trades SET take_profit = NULL, updated_at = NOW()
WHERE take_profit <= 0 AND NOT (instrument_type = 'option' AND side = 'short');

-- Some closed trades have a real stop and no R.
-- As in 260, the job works it out with the same rules as new trades.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'r_value_backfill', jsonb_build_object('userId', user_id), 4, user_id, 'pending', NOW()
FROM (SELECT DISTINCT user_id FROM trades
  WHERE r_value IS NULL AND entry_price > 0 AND stop_loss > 0 AND quantity > 0
    AND (exit_price > 0 OR (exit_price = 0 AND instrument_type = 'option'))
    AND ((side = 'long' AND stop_loss < entry_price) OR (side = 'short' AND stop_loss > entry_price))) affected
WHERE NOT EXISTS (SELECT 1 FROM job_queue q
  WHERE q.type = 'r_value_backfill' AND q.user_id = affected.user_id AND q.status = 'pending');

DELETE FROM analytics_cache;
