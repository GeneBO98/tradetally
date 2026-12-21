-- Futures are not graded because no provider supplies the data. An early
-- version graded them anyway, mostly from placeholder scores.
UPDATE trades SET quality_grade = NULL, quality_score = NULL, quality_metrics = NULL
WHERE instrument_type = 'future'
  AND (quality_grade IS NOT NULL OR quality_score IS NOT NULL OR quality_metrics IS NOT NULL);

DELETE FROM analytics_cache;
