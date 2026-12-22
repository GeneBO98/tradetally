-- Overlapping syncs, late closing fills and unreadable file rows left some
-- positions stored twice or in pieces. The repair merges and removes rows, so
-- it keeps a copy of each original here first.
CREATE TABLE IF NOT EXISTS trade_repair_log (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_id uuid NOT NULL,
  kept_trade_id uuid,
  reason text NOT NULL,
  original jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trade_repair_log_user ON trade_repair_log(user_id, created_at DESC);

-- One job per account that has trades. The job finds what it can fix, then
-- flags what only the owner can. Priority 4 lets everyday jobs go first.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'position_repair', jsonb_build_object('userId', id), 4, id, 'pending', NOW()
FROM users u
WHERE EXISTS (SELECT 1 FROM trades t WHERE t.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM job_queue q
    WHERE q.type = 'position_repair' AND q.user_id = u.id AND q.status = 'pending');

DELETE FROM analytics_cache;
