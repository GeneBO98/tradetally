-- Read-only queries to find trades damaged by two import bugs fixed on 2026-12-01.
-- Nothing here modifies data. Review results before deleting or re-syncing anything.

-- ===== Part 1: CSV re-import phantoms (tastytrade since ~Feb 2026, Questrade since ~Jan 2026) =====
-- A. Re-import phantoms: an open trade whose opening fill is a stored closing fill of another trade.
WITH exit_fills AS (
  SELECT t.id AS closed_trade_id, t.user_id, t.symbol, t.instrument_type, t.strike_price,
         t.expiration_date, t.option_type, t.import_id, t.created_at,
         (e->>'exitTime')::timestamptz AS fill_time,
         (e->>'exitPrice')::numeric   AS fill_price
  FROM trades t
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END) e
  WHERE e ? 'exitTime' AND NOT e ? 'datetime'
)
SELECT DISTINCT o.user_id, o.id AS candidate_phantom_id, o.broker, o.symbol, o.side, o.quantity,
       o.entry_time, o.entry_price, o.created_at, o.import_id, x.closed_trade_id
FROM trades o
JOIN exit_fills x
  ON x.user_id = o.user_id AND x.symbol = o.symbol AND x.closed_trade_id <> o.id
 AND x.instrument_type IS NOT DISTINCT FROM o.instrument_type
 AND x.strike_price    IS NOT DISTINCT FROM o.strike_price
 AND x.expiration_date IS NOT DISTINCT FROM o.expiration_date
 AND x.option_type     IS NOT DISTINCT FROM o.option_type
WHERE o.exit_time IS NULL AND o.exit_price IS NULL
  AND abs(extract(epoch FROM o.entry_time - x.fill_time)) <= 1
  AND abs(o.entry_price - x.fill_price) < 0.01
  AND o.import_id IS DISTINCT FROM x.import_id
  AND o.created_at > x.created_at
ORDER BY o.user_id, o.symbol, o.entry_time;

-- B. The same closing fill stored twice on one trade (partial close replayed onto an open position).
SELECT t.user_id, t.id, t.broker, t.symbol, t.exit_time IS NULL AS still_open,
       e->>'exitTime' AS exit_time, e->>'exitPrice' AS exit_price, e->>'quantity' AS quantity, count(*) AS copies
FROM trades t
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(t.executions) = 'array' THEN t.executions ELSE '[]'::jsonb END) e
WHERE e ? 'exitTime' AND NOT e ? 'datetime'
GROUP BY t.user_id, t.id, t.broker, t.symbol, t.exit_time, e->>'exitTime', e->>'exitPrice', e->>'quantity'
HAVING count(*) > 1
ORDER BY t.user_id, t.id;

-- C. First-import split: a trade opened by a closing fill (exit-only record whose direction opens the trade's side).
SELECT t.user_id, t.id, t.broker, t.symbol, t.side, t.quantity, t.entry_time, t.exit_time, t.pnl,
       t.import_id, t.created_at,
       COALESCE(t.import_warnings @> '[{"code":"position_repaired"}]', false) AS has_repair_warning
FROM trades t
WHERE jsonb_typeof(t.executions) = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(t.executions) e
    WHERE e ? 'exitTime' AND NOT e ? 'datetime' AND NOT e ? 'entryTime'
      AND ((lower(e->>'side') = 'sell' AND t.side = 'short') OR (lower(e->>'side') = 'buy' AND t.side = 'long'))
  )
ORDER BY t.user_id, t.created_at;

-- ===== Part 2: broker sync per-lot pairing (Trading 212, Alpaca, TradeStation, Webull) =====
-- Drop the broker_connection_id filter to include trades whose connection was deleted.

-- 2a. Old-code trades sharing an order id (split scale-ins/scale-outs)
SELECT t.user_id, t.broker, t.symbol, COALESCE(e->>'order_id', e->>'orderId') AS shared_order_id,
       array_agg(DISTINCT t.id ORDER BY t.id) AS trade_ids
  FROM trades t CROSS JOIN LATERAL jsonb_array_elements(t.executions) AS e
 WHERE t.broker IN ('trading212','alpaca','tradestation','webull')
   AND t.broker_trade_id IS NULL AND t.broker_connection_id IS NOT NULL
   AND COALESCE(e->>'order_id', e->>'orderId') IS NOT NULL
 GROUP BY 1, 2, 3, 4 HAVING COUNT(DISTINCT t.id) > 1;

-- 2b. Closed old-code trades whose fills don't net to flat (doubled lots, lone survivors of a dropped scale-out)
SELECT t.id, t.user_id, t.broker, t.symbol, t.trade_date, t.side, t.quantity,
       SUM((e->>'quantity')::numeric) FILTER (WHERE lower(e->>'action') = CASE WHEN t.side='long' THEN 'buy' ELSE 'sell' END) AS opened_qty,
       SUM((e->>'quantity')::numeric) FILTER (WHERE lower(e->>'action') = CASE WHEN t.side='long' THEN 'sell' ELSE 'buy' END) AS closed_qty
  FROM trades t CROSS JOIN LATERAL jsonb_array_elements(t.executions) AS e
 WHERE t.broker IN ('trading212','alpaca','tradestation','webull')
   AND t.broker_trade_id IS NULL AND t.broker_connection_id IS NOT NULL AND t.exit_time IS NOT NULL
 GROUP BY t.id, t.user_id, t.broker, t.symbol, t.trade_date, t.side, t.quantity
HAVING COALESCE(SUM((e->>'quantity')::numeric) FILTER (WHERE lower(e->>'action') = CASE WHEN t.side='long' THEN 'buy' ELSE 'sell' END),0)
    <> COALESCE(SUM((e->>'quantity')::numeric) FILTER (WHERE lower(e->>'action') = CASE WHEN t.side='long' THEN 'sell' ELSE 'buy' END),0);
