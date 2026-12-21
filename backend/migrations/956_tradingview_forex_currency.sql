-- TradingView currency pairs were once imported as stocks priced in dollars,
-- so a USDJPY result in yen was counted as dollars. Recording the quote
-- currency lets trade_amount_usd() convert these rows like any other
-- unconverted trade. Rows whose P&L is not price move x size are left alone.
UPDATE trades
SET instrument_type = 'forex', original_currency = RIGHT(symbol, 3), exchange_rate = 1,
    mae = NULL, mfe = NULL, post_exit_mae = NULL, post_exit_mfe = NULL,
    quality_grade = NULL, quality_score = NULL, quality_metrics = NULL, updated_at = NOW()
WHERE broker = 'tradingview' AND instrument_type = 'stock'
  AND COALESCE(NULLIF(original_currency, ''), 'USD') = 'USD'
  AND original_entry_price_currency IS NULL AND original_exit_price_currency IS NULL AND original_pnl_currency IS NULL
  AND symbol ~ '^([A-Z_]+:)?(AUD|CAD|CHF|EUR|GBP|HKD|JPY|MXN|NOK|NZD|SEK|SGD|USD|XAG|XAU|ZAR)(AUD|CAD|CHF|CNH|EUR|GBP|HKD|IDR|INR|JPY|KRW|MXN|NOK|NZD|SEK|SGD|TRY|ZAR)$'
  AND (exit_time IS NULL OR ABS(pnl + COALESCE(commission, 0) + COALESCE(fees, 0)
    - (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity) < 0.05 + quantity * 0.0001);

DELETE FROM analytics_cache;
