-- Server-side wearable syncs (Oura, WHOOP) that write into health_data.
-- Idempotent. Never rewrite this file after it is applied anywhere; add a new migration.
--
-- health_data keeps its existing idempotency keys from migration 075
-- (one row per user/data_type/date for daily aggregates, one row per
-- user/data_type/timestamp for time-series samples). The mobile-app
-- submission endpoint upserts against those keys, so `source` is provenance
-- only and deliberately not part of any unique index.

ALTER TABLE health_data ADD COLUMN IF NOT EXISTS source VARCHAR(32);

COMMENT ON COLUMN health_data.source IS 'Provider that wrote the row (oura, whoop). NULL = submitted through POST /api/health/data (mobile app). Wearable syncs only update rows with their own source.';

CREATE INDEX IF NOT EXISTS idx_health_data_user_source
  ON health_data (user_id, source)
  WHERE source IS NOT NULL;

CREATE TABLE IF NOT EXISTS wearable_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(16) NOT NULL,
  -- AES-256-GCM ciphertext from services/brokerSync/encryptionService.
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  token_expires_at TIMESTAMPTZ,
  scopes TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  last_sync_at TIMESTAMPTZ,
  last_sync_status VARCHAR(24),
  last_sync_error TEXT,
  last_synced_through DATE,
  sync_lock_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wearable_connections DROP CONSTRAINT IF EXISTS wearable_connections_provider_check;
ALTER TABLE wearable_connections ADD CONSTRAINT wearable_connections_provider_check
  CHECK (provider IN ('oura', 'whoop'));

ALTER TABLE wearable_connections DROP CONSTRAINT IF EXISTS wearable_connections_status_check;
ALTER TABLE wearable_connections ADD CONSTRAINT wearable_connections_status_check
  CHECK (status IN ('active', 'reauth_required'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_wearable_connections_user_provider
  ON wearable_connections (user_id, provider);

CREATE INDEX IF NOT EXISTS idx_wearable_connections_active
  ON wearable_connections (provider, last_sync_at)
  WHERE status = 'active';

COMMENT ON TABLE wearable_connections IS 'OAuth connections to wearable providers. Tokens are encrypted at rest; refresh tokens rotate on every refresh and are written back under a row lock.';
COMMENT ON COLUMN wearable_connections.sync_lock_until IS 'Lease that stops the daily job, sync-now and the connect backfill from syncing the same connection at once.';
