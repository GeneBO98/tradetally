-- Keep the newest snapshot for each daily upsert key. The migration runner
-- holds this lock through index creation so a writer cannot reintroduce a duplicate.
LOCK TABLE personality_peer_comparison IN SHARE ROW EXCLUSIVE MODE;

WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (
    PARTITION BY user_id, personality_type, comparison_date
    ORDER BY created_at DESC NULLS LAST, id DESC
  ) AS snapshot_rank
  FROM personality_peer_comparison
)
DELETE FROM personality_peer_comparison AS snapshot
USING ranked
WHERE snapshot.id = ranked.id AND ranked.snapshot_rank > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_personality_peer_daily
  ON personality_peer_comparison (user_id, personality_type, comparison_date);
