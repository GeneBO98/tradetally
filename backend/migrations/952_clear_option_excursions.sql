-- Option MAE and MFE were measured on the underlying's price against the
-- option's premium, which puts one side at zero and the other at or above the
-- whole premium. There is no option price history to recalculate them from, so
-- they are cleared and not queued. Plausible values, such as ones typed in by
-- hand, are kept.
WITH premium AS (
  SELECT id, entry_price * quantity * COALESCE(NULLIF(contract_size, 0), 100) AS paid,
         (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END
           * quantity * COALESCE(NULLIF(contract_size, 0), 100) AS gross
  FROM trades WHERE instrument_type = 'option' AND entry_price > 0 AND quantity > 0
)
UPDATE trades t
SET mae = NULL, mfe = NULL, updated_at = NOW()
FROM premium p
WHERE t.id = p.id AND (
  (t.side = 'long' AND t.mae = 0 AND t.mfe >= p.paid)
  OR (t.side = 'short' AND t.mfe = 0 AND t.mae >= p.paid)
  OR p.gross > t.mfe * 1.01 + 0.01
  OR -p.gross > t.mae * 1.01 + 0.01
);

UPDATE trades t
SET post_exit_mae = NULL, post_exit_mfe = NULL, updated_at = NOW()
WHERE instrument_type = 'option' AND entry_price > 0 AND quantity > 0
  AND ((side = 'long' AND post_exit_mae = 0
        AND post_exit_mfe >= entry_price * quantity * COALESCE(NULLIF(contract_size, 0), 100))
    OR (side = 'short' AND post_exit_mfe = 0
        AND post_exit_mae >= entry_price * quantity * COALESCE(NULLIF(contract_size, 0), 100))
    OR (mae IS NULL AND mfe IS NULL AND (post_exit_mae IS NOT NULL OR post_exit_mfe IS NOT NULL)));

DELETE FROM analytics_cache;
