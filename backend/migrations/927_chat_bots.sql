-- Two-way Telegram and Discord bots (backend/src/services/chatBots).
-- A link ties one TradeTally user to one chat account per platform. Link codes
-- are one-time, 10-minute secrets; only their SHA-256 hash is stored.

CREATE TABLE IF NOT EXISTS chat_bot_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('telegram', 'discord')),
  -- Telegram: from.id. Discord: user snowflake.
  external_user_id TEXT NOT NULL,
  -- Telegram: private chat id. Discord: DM channel id, created on first push.
  external_chat_id TEXT,
  external_username TEXT,
  recap_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- Local time (user's profile timezone) after which the daily recap is sent.
  recap_time TIME NOT NULL DEFAULT '16:15',
  -- Local date of the last recap claimed, so each day is sent at most once.
  last_recap_date DATE,
  trade_alerts_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  trade_alerts_enabled_at TIMESTAMPTZ,
  -- Last push failure category (e.g. 'blocked'); cleared on success.
  delivery_error TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, platform),
  UNIQUE (platform, external_user_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_bot_links_recap
  ON chat_bot_links(platform) WHERE recap_enabled = TRUE;
CREATE INDEX IF NOT EXISTS idx_chat_bot_links_alerts
  ON chat_bot_links(user_id) WHERE trade_alerts_enabled = TRUE;

CREATE TABLE IF NOT EXISTS chat_bot_link_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('telegram', 'discord')),
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_bot_link_codes_user
  ON chat_bot_link_codes(user_id, platform);
CREATE INDEX IF NOT EXISTS idx_chat_bot_link_codes_expiry
  ON chat_bot_link_codes(expires_at);

-- One row per trade-closed notification sent on a link. Inserted before the
-- send so concurrent events never notify the same trade twice.
CREATE TABLE IF NOT EXISTS chat_bot_trade_notifications (
  link_id UUID NOT NULL REFERENCES chat_bot_links(id) ON DELETE CASCADE,
  trade_id UUID NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (link_id, trade_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_bot_trade_notifications_sent
  ON chat_bot_trade_notifications(sent_at);

-- Inbound update/interaction ids already handled. Telegram redelivers on any
-- non-2xx and a captured Discord request could be replayed inside the
-- signature window; both would otherwise run a command such as /note twice.
CREATE TABLE IF NOT EXISTS chat_bot_processed_updates (
  platform TEXT NOT NULL,
  update_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (platform, update_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_bot_processed_updates_created
  ON chat_bot_processed_updates(created_at);
