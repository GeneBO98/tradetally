-- TradingView files name US shares by listing (NASDAQ:AAPL). Price and news
-- data only know the ticker, so these trades had no MAE/MFE and often no
-- grade. Imports now save the ticker; this renames the stored trades, which
-- also keeps a repeated upload recognisable. Prefixes that decide what the
-- symbol is (TVC:GOLD, OANDA:EURUSD) stay. Same pattern as listingSymbol.js.
WITH renamed AS (
  UPDATE trades
  SET symbol = SPLIT_PART(symbol, ':', 2)
  WHERE COALESCE(instrument_type, 'stock') = 'stock'
    AND symbol ~ '^(NASDAQ|NYSE|AMEX|ARCA|NYSEARCA|BATS|OTC)(_DLY)?:[A-Z]{1,5}([./-][A-Z]{1,2})?$'
  RETURNING id, user_id, exit_time, mae
)
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'mae_recalc', jsonb_build_object('userId', user_id, 'tradeIds', jsonb_agg(id), 'includePostExit', true),
       4, user_id, 'pending', NOW()
FROM renamed WHERE exit_time IS NOT NULL AND mae IS NULL GROUP BY user_id;

DELETE FROM analytics_cache;
