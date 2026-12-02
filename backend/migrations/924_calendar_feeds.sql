-- Subscribable calendar feed (.ics). Idempotent.
-- Never rewrite this file after it is applied anywhere; add a new migration.
--
-- One row per user. Only a SHA-256 hash of the secret feed token is stored;
-- the plain token is shown once at create/rotate. Revoking clears the hash
-- but keeps the settings so a later re-enable starts from the same choices.
CREATE TABLE IF NOT EXISTS calendar_feeds (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT,
  include_earnings BOOLEAN NOT NULL DEFAULT TRUE,
  include_watchlists BOOLEAN NOT NULL DEFAULT TRUE,
  weekly_review_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- 0 = Sunday ... 6 = Saturday, in the user's timezone
  weekly_review_day SMALLINT NOT NULL DEFAULT 0,
  -- Local wall-clock time 'HH:MM' in the user's timezone
  weekly_review_time TEXT NOT NULL DEFAULT '17:00',
  token_created_at TIMESTAMPTZ,
  last_accessed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE calendar_feeds DROP CONSTRAINT IF EXISTS calendar_feeds_review_day_check;
ALTER TABLE calendar_feeds ADD CONSTRAINT calendar_feeds_review_day_check
  CHECK (weekly_review_day BETWEEN 0 AND 6);
ALTER TABLE calendar_feeds DROP CONSTRAINT IF EXISTS calendar_feeds_review_time_check;
ALTER TABLE calendar_feeds ADD CONSTRAINT calendar_feeds_review_time_check
  CHECK (weekly_review_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_feeds_token_hash
  ON calendar_feeds(token_hash) WHERE token_hash IS NOT NULL;

-- Market-wide earnings dates for the feed window (today .. +60 days),
-- refreshed by calendarFeedEarningsScheduler. The dashboard cache only
-- covers two weeks, so the feed keeps its own normalized copy and never
-- calls the market data provider from the public feed request.
CREATE TABLE IF NOT EXISTS calendar_feed_earnings (
  symbol VARCHAR(20) NOT NULL,
  earnings_date DATE NOT NULL,
  -- Session label from the provider, normalized: 'bmo', 'amc', 'dmh' or NULL
  session TEXT,
  quarter SMALLINT,
  fiscal_year SMALLINT,
  eps_estimate NUMERIC,
  revenue_estimate NUMERIC,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (symbol, earnings_date)
);

CREATE INDEX IF NOT EXISTS idx_calendar_feed_earnings_date
  ON calendar_feed_earnings(earnings_date);
