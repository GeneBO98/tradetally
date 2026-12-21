-- P&L is stored after commissions and fees. Options closed at expiration by
-- earlier versions, and some older broker imports, recorded their costs but
-- kept the gross result. The match on gross P&L makes a second run a no-op.
-- Realized amounts stamped on the fills are dropped so they are rebuilt from
-- the corrected total.
WITH gross AS (
  SELECT id, COALESCE(commission, 0) + COALESCE(fees, 0) AS costs,
         CASE WHEN instrument_type = 'option' THEN COALESCE(NULLIF(contract_size, 0), 100) ELSE 1 END AS multiplier
  FROM trades
  WHERE COALESCE(instrument_type, 'stock') IN ('stock', 'option')
    AND exit_time IS NOT NULL AND exit_price IS NOT NULL AND pnl IS NOT NULL
    AND entry_price > 0 AND quantity > 0
)
UPDATE trades t
SET pnl = t.pnl - g.costs,
    pnl_percent = (t.pnl - g.costs) / (t.entry_price * t.quantity * g.multiplier) * 100,
    executions = CASE WHEN jsonb_typeof(t.executions) = 'array' THEN COALESCE((
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(e) = 'object'
          THEN e - 'realized_pnl' - 'gross_realized_pnl' - 'exit_date' ELSE e END ORDER BY n)
        FROM jsonb_array_elements(t.executions) WITH ORDINALITY AS fills(e, n)
      ), t.executions) ELSE t.executions END,
    updated_at = NOW()
FROM gross g
WHERE t.id = g.id AND g.costs > 0.011
  AND ABS(t.pnl - (t.exit_price - t.entry_price) * CASE WHEN t.side = 'short' THEN -1 ELSE 1 END
      * t.quantity * g.multiplier) < 0.011;

DELETE FROM analytics_cache;
