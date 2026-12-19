-- Health insights written before Dec 2026 carried a confidence the model or a
-- fixed rule chose, and causal titles such as "Sleep Affects Trading Profits".
-- The page now reads confidence as the evidence grade, so those rows would
-- look endorsed. Migrations run once, before this release serves requests,
-- so every row here predates the grading. They are a cache: the next
-- analysis writes graded ones.
DO $$
BEGIN
  IF to_regclass('health_insights') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM health_insights;
END $$;
