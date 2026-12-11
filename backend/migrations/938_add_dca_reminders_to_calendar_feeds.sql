-- Add DCA investment reminder toggle to subscribable calendar feeds (.ics).
-- Idempotent. Enabled by default so users who configure a DCA reminder on the
-- Investments page see upcoming contribution dates in their calendar feed
-- unless they opt out.
ALTER TABLE calendar_feeds
  ADD COLUMN IF NOT EXISTS include_dca_reminders BOOLEAN NOT NULL DEFAULT TRUE;
