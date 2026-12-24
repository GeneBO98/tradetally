-- TradingView crypto, currency pairs and CFDs were imported as stocks, so they
-- were counted with shares in every report by instrument. Imports now set the
-- type from the symbol; this does the same for stored trades. Patterns match
-- src/utils/csv/tradingviewMarkets.js.
-- All of these types are worth one dollar per point per unit, so no P&L
-- changes. Rows whose P&L is not price move x size are left alone, because
-- they still need a repair that only reads stocks. Pairs not quoted in dollars
-- are left alone too: as forex their amounts would have to be converted.
WITH named AS (
  SELECT id, UPPER(TRIM(symbol)) AS name FROM trades
  WHERE broker = 'tradingview' AND COALESCE(instrument_type, 'stock') = 'stock'
    AND COALESCE(NULLIF(original_currency, ''), 'USD') = 'USD'
    AND (exit_time IS NULL OR ABS(pnl + COALESCE(commission, 0) + COALESCE(fees, 0)
      - (exit_price - entry_price) * CASE WHEN side = 'short' THEN -1 ELSE 1 END * quantity) < 0.05 + quantity * 0.0001)
), typed AS (
  SELECT id, CASE
    WHEN name ~ '^([^:]+:)*(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|XAG|XAU|ZAR)USD$' THEN 'forex'
    WHEN name ~ '^([^:]+:)*(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|USD|XAG|XAU|ZAR)(AUD|BRL|CAD|CHF|CNH|CNY|CZK|DKK|EUR|GBP|HKD|HUF|IDR|ILS|INR|JPY|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RUB|SEK|SGD|THB|TRY|XAG|XAU|ZAR)$' THEN NULL
    WHEN name ~ '^([A-Z0-9_]+:)?[A-Z0-9]{1,4}([FGHJKMNQUVXZ][0-9]{1,4}|[0-9]+!)$' THEN NULL
    WHEN name ~ '^([A-Z0-9_]+:)?((BTC|ETH|SOL|XRP|DOGE|ADA|LTC|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|SHIB|SUI|HYPE)USD|[A-Z0-9]{2,15}(USDT|USDC))(\.P)?$' THEN 'crypto'
    WHEN name ~ '^(BINANCE|BINANCEUS|BINGX|BITFINEX|BITGET|BITMEX|BITSTAMP|BITUNIX|BYBIT|COINBASE|COINEX|CRYPTO|CRYPTOCOM|DERIBIT|GATEIO|GEMINI|HTX|HUOBI|HYPERLIQUID|KRAKEN|KUCOIN|MEXC|OKX|PHEMEX|POLONIEX|UPBIT|WHITEBIT|WOONETWORK):'
      THEN CASE WHEN name !~ '[FGHJKMNQUVXZ][0-9]{2,4}$' THEN 'crypto' END
    WHEN name ~ '^(ACTIVTRADES|BLACKBULL|BLUEBERRY|CAPITALCOM|CITYINDEX|CMCMARKETS|DARWINEX|DERIV|EASYMARKETS|EIGHTCAP|FOREXCOM|FPMARKETS|FUSIONMARKETS|FX|FX_IDC|FXCM|FXOPEN|FXPRO|ICMARKETS|IG|OANDA|PEPPERSTONE|SKILLING|SPREADEX|THINKMARKETS|TICKMILL|TRADENATION|TVC|VANTAGE|VELOCITY):' THEN 'cfd'
  END AS type FROM named
)
UPDATE trades t SET instrument_type = typed.type, updated_at = NOW()
FROM typed WHERE t.id = typed.id AND typed.type IS NOT NULL;

DELETE FROM analytics_cache;
