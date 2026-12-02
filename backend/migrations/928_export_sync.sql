-- Scheduled export sync of closed trades to Google Sheets and Notion. Idempotent.
-- Never rewrite this file after it is applied anywhere; add a new migration.
--
-- One connection per user per provider. OAuth tokens are stored encrypted
-- (AES-256-GCM via brokerSync/encryptionService); nothing here is plaintext
-- secret material. OAuth `state` reuses oauth_pending_states with the
-- provider values 'export_google_sheets' and 'export_notion'.
CREATE TABLE IF NOT EXISTS export_sync_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  -- active | needs_setup (Notion: no parent page chosen yet) | broken (target
  -- deleted or layout changed) | reauth_required (token revoked/expired)
  status TEXT NOT NULL DEFAULT 'active',
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  token_expires_at TIMESTAMPTZ,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  -- Google: spreadsheet id; Notion: database id
  target_id TEXT,
  -- Google: sheet (tab) id; Notion: data source id
  target_sub_id TEXT,
  target_url TEXT,
  -- Display-only label (Notion workspace name)
  account_label TEXT,
  external_workspace_id TEXT,
  last_sync_at TIMESTAMPTZ,
  last_sync_status TEXT,
  last_sync_error TEXT,
  last_sync_count INTEGER,
  -- Per-connection lease so the scheduler, "Sync now" and debounced trade
  -- events never run a sync (or rotate a refresh token) concurrently.
  sync_lock_until TIMESTAMPTZ,
  -- Scheduler back-off for connections it had to skip (e.g. the user is no
  -- longer Pro), so they do not crowd the front of the due queue.
  next_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE export_sync_connections DROP CONSTRAINT IF EXISTS export_sync_connections_provider_check;
ALTER TABLE export_sync_connections ADD CONSTRAINT export_sync_connections_provider_check
  CHECK (provider IN ('google_sheets', 'notion'));
ALTER TABLE export_sync_connections DROP CONSTRAINT IF EXISTS export_sync_connections_status_check;
ALTER TABLE export_sync_connections ADD CONSTRAINT export_sync_connections_status_check
  CHECK (status IN ('active', 'needs_setup', 'broken', 'reauth_required'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_export_sync_connections_user_provider
  ON export_sync_connections(user_id, provider);
CREATE INDEX IF NOT EXISTS idx_export_sync_connections_due
  ON export_sync_connections(status, last_sync_at);

-- What has been written to the remote target, per trade. trade_id has no
-- foreign key on purpose: when a trade is deleted the row must survive so
-- the next sync can find it (anti-join against trades) and remove the remote
-- row/page. source_version is trades.updated_at::text as last written (text,
-- so microseconds survive the round trip through JavaScript Dates); each run
-- only pushes trades whose current updated_at::text differs.
CREATE TABLE IF NOT EXISTS export_sync_items (
  connection_id UUID NOT NULL REFERENCES export_sync_connections(id) ON DELETE CASCADE,
  trade_id UUID NOT NULL,
  -- Notion: page id. Google Sheets: NULL (rows are located by the Trade ID
  -- column each run, so users can sort or insert rows freely).
  external_id TEXT,
  source_version TEXT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (connection_id, trade_id)
);
