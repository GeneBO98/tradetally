-- Follows 968. Patterns match src/utils/csv/tradingviewMarkets.js.

-- 1. Crypto, currency pairs and CFDs from any source, not only TradingView,
-- including index names shaped like a contract (HK50, SPX500). No P&L changes.
WITH named AS (
  SELECT id, UPPER(TRIM(symbol)) AS name FROM trades
  WHERE COALESCE(instrument_type, 'stock') = 'stock' AND broker_connection_id IS NULL
    AND COALESCE(NULLIF(original_currency, ''), 'USD') = 'USD'
    AND (exit_time IS NULL OR ABS(pnl + COALESCE(commission, 0) + COALESCE(fees, 0)
      - (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity) < 0.05 + quantity * 0.0001)
), typed AS (
  SELECT id, CASE
    WHEN name ~ '^([^:]+:)*(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|XAG|XAU|ZAR)[/_-]?USD$' THEN 'forex'
    WHEN name ~ '^([^:]+:)*(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|USD|XAG|XAU|ZAR)[/_-]?(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|XAG|XAU|ZAR)$' THEN NULL
    WHEN name ~ '^([A-Z0-9_]+:)?((BTC|ETH|SOL|XRP|DOGE|ADA|LTC|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|SHIB|SUI|HYPE)USD|[A-Z0-9]{2,15}(USDT|USDC))(\.P)?$' THEN 'crypto'
    WHEN name ~ '^(BINANCE|BINANCEUS|BINGX|BITFINEX|BITGET|BITMEX|BITSTAMP|BITUNIX|BYBIT|COINBASE|COINEX|CRYPTO|CRYPTOCAP|CRYPTOCOM|DERIBIT|GATEIO|GEMINI|HTX|HUOBI|HYPERLIQUID|KRAKEN|KUCOIN|MEXC|OKX|PHEMEX|POLONIEX|UPBIT|WHITEBIT|WOONETWORK):'
      THEN CASE WHEN name !~ '([FGHJKMNQUVXZ][0-9]{2,4}|[0-9]!)$' THEN 'crypto' END
    WHEN name ~ '^(ACTIVTRADES|BLACKBULL|BLUEBERRY|CAPITALCOM|CITYINDEX|CMCMARKETS|DARWINEX|DERIV|EASYMARKETS|EIGHTCAP|FOREXCOM|FPMARKETS|FUSIONMARKETS|FX|FX_IDC|FXCM|FXOPEN|FXPRO|ICMARKETS|IG|OANDA|PEPPERSTONE|SAXO|SKILLING|SPREADEX|THINKMARKETS|TICKMILL|TRADENATION|TRIVE|TVC|VANTAGE|VELOCITY):'
      OR name ~ '^(NAS100|US30|US100|US500|US2000|SPX500|SP500|GER[34]0|DEU?[34]0|EURO50|EUR50|EU50|EUSTX50|FRA40|FR40|ESP35|ES35|NL25|NETH25|IT40|ITA40|UK100|JPN225|JP225|J225|NI225|HK50|HK33|AUS200|AU200|SWI20|CH20)$'
      THEN 'cfd'
  END AS type FROM named
)
UPDATE trades t SET instrument_type = typed.type, updated_at = NOW()
FROM typed WHERE t.id = typed.id AND typed.type IS NOT NULL;

-- 2. TradingView trades priced in another currency but counted as dollars: an
-- index CFD in the currency of its index, or a pair. As in 956, recording the
-- currency lets trade_amount_usd() convert them. Prices came from the file, and
-- the P&L is price move x size, so both are in that currency. Reported totals
-- change, so a copy of each original is kept and the owner is told.
WITH named AS (
  SELECT id, UPPER(TRIM(symbol)) AS name,
    REGEXP_REPLACE(REGEXP_REPLACE(UPPER(TRIM(symbol)), '^[^:]+:', ''), '[FGHJKMNQUVXZ][0-9]{4}$', '') AS ticker
  FROM trades
  WHERE broker = 'tradingview' AND instrument_type IN ('stock', 'cfd')
    AND COALESCE(NULLIF(original_currency, ''), 'USD') = 'USD' AND COALESCE(exchange_rate, 1) = 1
    AND original_entry_price_currency IS NULL AND original_exit_price_currency IS NULL AND original_pnl_currency IS NULL
    AND (exit_time IS NULL OR ABS(pnl + COALESCE(commission, 0) + COALESCE(fees, 0)
      - (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity) < 0.05 + quantity * 0.0001)
), priced AS (
  SELECT id, 'forex' AS type, RIGHT(name, 3) AS currency FROM named
  WHERE name ~ '^([^:]+:)*(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|USD|XAG|XAU|ZAR)(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|ZAR)$'
    AND LEFT(RIGHT(name, 6), 3) <> RIGHT(name, 3)
  UNION ALL
  SELECT id, 'cfd', CASE
    WHEN ticker ~ '[0-9][A-Z]?(USD|EUR|GBP|JPY|HKD|AUD|CHF)$' THEN RIGHT(ticker, 3)
    WHEN ticker ~ '^(GER[34]0|DEU?[34]0|EURO50|EUR50|EU50|EUSTX50|FRA40|FR40|ESP35|ES35|NL25|NETH25|IT40|ITA40|DAX|SX5E)$' THEN 'EUR'
    WHEN ticker ~ '^(UK100|UKX|FTSE|FTSE100)$' THEN 'GBP'
    WHEN ticker ~ '^(JPN225|JP225|J225|NI225|NIKKEI|NIKKEI225)$' THEN 'JPY'
    WHEN ticker ~ '^(HK50|HK33|HSI)$' THEN 'HKD'
    WHEN ticker ~ '^(AUS200|AU200)$' THEN 'AUD'
    WHEN ticker ~ '^(SWI20|CH20)$' THEN 'CHF'
  END FROM named
  WHERE name ~ '^(ACTIVTRADES|BLACKBULL|BLUEBERRY|CAPITALCOM|CITYINDEX|CMCMARKETS|DARWINEX|DERIV|EASYMARKETS|EIGHTCAP|FOREXCOM|FPMARKETS|FUSIONMARKETS|FX|FX_IDC|FXCM|FXOPEN|FXPRO|ICMARKETS|IG|OANDA|PEPPERSTONE|SAXO|SKILLING|THINKMARKETS|TICKMILL|TRADENATION|TRIVE|TVC|VANTAGE|VELOCITY):'
), logged AS (
  INSERT INTO trade_repair_log (user_id, trade_id, kept_trade_id, reason, original)
  SELECT t.user_id, t.id, t.id, 'quote_currency', to_jsonb(t)
  FROM trades t JOIN priced ON priced.id = t.id WHERE priced.currency <> 'USD'
)
UPDATE trades t SET instrument_type = priced.type, original_currency = priced.currency, exchange_rate = 1, updated_at = NOW()
FROM priced WHERE t.id = priced.id AND priced.currency <> 'USD';

-- 3. Imports that did not know a contract used $50 per point, so micro gold
-- counted five times its result and index CFDs fifty times. The repair job
-- corrects those whose stored P&L proves it and keeps a copy of the original.
-- It also tells owners about the currencies above.
INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
SELECT 'position_repair', jsonb_build_object('userId', user_id), 4, user_id, 'pending', NOW()
FROM (SELECT user_id FROM trades WHERE instrument_type = 'future' AND point_value IS NOT NULL
  UNION SELECT user_id FROM trade_repair_log WHERE reason = 'quote_currency') f
WHERE NOT EXISTS (SELECT 1 FROM job_queue q
  WHERE q.type = 'position_repair' AND q.user_id = f.user_id AND q.status = 'pending');

DELETE FROM analytics_cache;
