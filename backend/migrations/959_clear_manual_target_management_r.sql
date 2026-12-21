-- Management R for a target marked by hand left out commissions and fees. The
-- trade management pages calculate it on request; only the stored copy is old,
-- and saving the trade's levels writes it again.
UPDATE trades SET management_r = NULL
WHERE management_r IS NOT NULL AND manual_target_hit_first IS NOT NULL
  AND COALESCE(commission, 0) + COALESCE(fees, 0) <> 0;

-- Grouped R, win rates and Kelly are measured differently from this release.
DELETE FROM analytics_cache;
