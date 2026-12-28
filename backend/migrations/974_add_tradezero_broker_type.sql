-- Allow TradeZero (API-key credential broker) connections.
-- Same constraint as migration 923 with 'tradezero' appended.
ALTER TABLE broker_connections
  DROP CONSTRAINT IF EXISTS broker_connections_broker_type_check;

ALTER TABLE broker_connections
  ADD CONSTRAINT broker_connections_broker_type_check
  CHECK (broker_type IN (
    'ibkr', 'schwab', 'tradestation', 'alpaca', 'trading212', 'tradovate', 'webull', 'oanda',
    'projectx', 'tradelocker', 'coinbase', 'kraken', 'hyperliquid', 'tastytrade', 'etrade',
    'tradezero'
  ));
