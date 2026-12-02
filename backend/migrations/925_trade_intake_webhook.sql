-- Inbound trade-intake webhook: a per-user secret URL that accepts executions
-- or trades as JSON (TradingView strategy alerts, NinjaTrader/MT5 scripts,
-- Zapier/Make/n8n). Idempotent. Never rewrite this file after it is applied
-- anywhere; add a new migration.

-- One intake URL per user. Only a SHA-256 hash of the URL token is stored;
-- the token is shown once when created or rotated. token_prefix is the first
-- few characters so the UI can tell URLs apart without revealing them.
-- signing_secret_encrypted is the optional HMAC secret, encrypted with the
-- broker credential key (it must be recoverable to verify signatures).
CREATE TABLE IF NOT EXISTS trade_intake_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL,
  token_prefix VARCHAR(16) NOT NULL,
  signing_secret_encrypted TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trade_intake_endpoints_user ON trade_intake_endpoints(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trade_intake_endpoints_token ON trade_intake_endpoints(token_hash);

-- Idempotency receipts. key_hash is SHA-256 of the caller's external id, or
-- of the item's economics when no id is sent. trade_id links the receipt to
-- the trade it created or extended; open trades are only ever extended or
-- closed by later fills when they have a receipt here, so a webhook fill
-- never touches a CSV-imported, broker-synced or manual trade.
CREATE TABLE IF NOT EXISTS trade_intake_receipts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash CHAR(64) NOT NULL,
  trade_id UUID REFERENCES trades(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_trade_intake_receipts_trade ON trade_intake_receipts(trade_id) WHERE trade_id IS NOT NULL;

-- Delivery log, trimmed to the newest 50 rows per user on every insert.
-- No raw payloads: counts, status and a short per-item summary
-- (index, status, symbol, trade id, error text).
CREATE TABLE IF NOT EXISTS trade_intake_deliveries (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status_code SMALLINT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  created_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  results JSONB NOT NULL DEFAULT '[]'::jsonb,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_trade_intake_deliveries_user ON trade_intake_deliveries(user_id, received_at DESC, id DESC);
