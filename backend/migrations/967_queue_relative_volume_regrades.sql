-- Relative volume was measured against the average on the day of grading, often
-- months after the trade. It now uses the ten sessions before the entry.
-- Existing grades stay visible until the job replaces them.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'quality_backfill_page', jsonb_build_object('userId', user_id, 'regradeOnly', true), 5, user_id, 'pending', NOW()
FROM (
  SELECT DISTINCT user_id FROM trades
  WHERE quality_grade IS NOT NULL
    AND instrument_type IS DISTINCT FROM 'future'
    AND CASE WHEN quality_metrics->>'calculationVersion' ~ '^[0-9]+$'
      THEN (quality_metrics->>'calculationVersion')::integer ELSE 0 END < 4
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q
  WHERE q.type = 'quality_backfill_page' AND q.user_id = affected.user_id AND q.status = 'pending'
);
