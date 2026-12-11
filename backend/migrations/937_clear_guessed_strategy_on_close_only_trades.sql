-- Close-only trades (a broker close whose opening fill was outside the
-- import window) have no entry price, and their entry time is a 09:30
-- placeholder. Import-time classification read that placeholder as a hold
-- time and labelled them day_trading, which put spread closes into the
-- wrong strategy bucket. Trade.create no longer guesses for these; clear the
-- guesses already stored. Strategies the user chose (manual_override) stay.
-- Idempotent: a second run matches nothing.

UPDATE trades
SET strategy = '',
    strategy_confidence = NULL,
    classification_method = 'none',
    classification_metadata = '{"intentionallyLeftBlank": true, "reason": "entry_unknown"}'
WHERE entry_price IS NULL
  AND manual_override IS NOT TRUE
  AND COALESCE(strategy, '') <> '';

-- Strategy breakdowns are cached; recompute them.
DELETE FROM analytics_cache;
