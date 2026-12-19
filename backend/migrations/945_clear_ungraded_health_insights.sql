-- Health insights written before Dec 2026 carried a confidence the model or a
-- fixed rule chose, and causal titles such as "Sleep Affects Trading Profits".
-- The page now reads confidence as the evidence grade, so those rows would
-- look endorsed. They are a cache: the next analysis writes graded ones.
DO $$
BEGIN
  IF to_regclass('health_insights') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM health_insights WHERE created_at < '2026-12-19 00:00:00+00'::timestamptz;
END $$;
