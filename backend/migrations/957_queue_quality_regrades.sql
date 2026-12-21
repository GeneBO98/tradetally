-- Setup quality now measures the gap from the previous trading day across
-- weekends and holidays. Existing grades stay visible until the job replaces
-- them, so a market-data outage cannot erase them.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'quality_backfill_page', jsonb_build_object('userId', user_id, 'regradeOnly', true), 5, user_id, 'pending', NOW()
FROM (
  SELECT DISTINCT user_id FROM trades
  WHERE quality_grade IS NOT NULL
    AND instrument_type IS DISTINCT FROM 'future'
    AND CASE WHEN quality_metrics->>'calculationVersion' ~ '^[0-9]+$'
      THEN (quality_metrics->>'calculationVersion')::integer ELSE 0 END < 3
) affected
WHERE NOT EXISTS (
  SELECT 1 FROM job_queue q
  WHERE q.type = 'quality_backfill_page' AND q.user_id = affected.user_id AND q.status = 'pending'
);
