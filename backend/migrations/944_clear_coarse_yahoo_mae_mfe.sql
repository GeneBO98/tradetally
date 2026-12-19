-- Retired before the stable release. The timestamp of an edit cannot
-- distinguish coarse Yahoo estimates from manual or imported excursions.
-- Keep the filename for upgrade history. Migration 947 handles nightlies
-- that already ran the old UPDATE. A later migration cannot undo that loss.
DO $$ BEGIN NULL; END $$;
