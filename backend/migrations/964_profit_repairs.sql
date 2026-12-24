-- Some closed trades carry a profit that their own fills do not support:
-- futures and options saved as shares, shorts with the prices swapped, options
-- dated or valued wrong at expiration, and sales saved without the purchase.
-- The position repair job now corrects what the stored data proves, keeps a
-- copy of each original in trade_repair_log, recalculates what depends on it,
-- and asks the owner about the rest.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'position_repair', jsonb_build_object('userId', id), 4, id, 'pending', NOW()
FROM users u
WHERE EXISTS (SELECT 1 FROM trades t WHERE t.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM job_queue q
    WHERE q.type = 'position_repair' AND q.user_id = u.id AND q.status = 'pending');

DELETE FROM analytics_cache;
