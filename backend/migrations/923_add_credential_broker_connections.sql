-- Generic API-key ("credential") broker connections.
--
-- Older brokers each added their own credential columns (trading212_api_key,
-- oanda_api_token, ...). New key-based brokers and exchanges share one
-- encrypted JSON bundle instead, so adding a provider needs no migration
-- beyond extending the broker_type list below. The bundle is encrypted by
-- services/brokerSync/encryptionService before it reaches the database.
ALTER TABLE broker_connections
  ADD COLUMN IF NOT EXISTS api_credentials TEXT;

ALTER TABLE broker_connections
  DROP CONSTRAINT IF EXISTS broker_connections_broker_type_check;

ALTER TABLE broker_connections
  ADD CONSTRAINT broker_connections_broker_type_check
  CHECK (broker_type IN (
    'ibkr', 'schwab', 'tradestation', 'alpaca', 'trading212', 'tradovate', 'webull', 'oanda',
    'projectx', 'tradelocker', 'coinbase', 'kraken', 'hyperliquid', 'tastytrade', 'etrade'
  ));

-- One connection per user, provider, environment and external account.
-- Reconnecting the same account refreshes its credentials in place.
CREATE UNIQUE INDEX IF NOT EXISTS idx_broker_connections_credential_account
  ON broker_connections (user_id, broker_type, (COALESCE(broker_environment, 'live')), (COALESCE(external_account_id, '')))
  WHERE api_credentials IS NOT NULL;
