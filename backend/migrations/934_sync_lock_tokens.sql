-- Fencing tokens for the export sync and wearable sync leases. Idempotent.
-- Never rewrite this file after it is applied anywhere; add a new migration.
--
-- sync_lock_until alone cannot tell two holders apart: a run whose lease
-- expired, or whose connection was replaced by a reconnect (which clears the
-- lease), would otherwise keep writing tokens, items and sync results and
-- release the next run's lease. Each claim now stores a random token; the
-- holder's writes and the release only apply while the row still carries it.

ALTER TABLE export_sync_connections ADD COLUMN IF NOT EXISTS sync_lock_token UUID;
ALTER TABLE wearable_connections ADD COLUMN IF NOT EXISTS sync_lock_token UUID;

COMMENT ON COLUMN export_sync_connections.sync_lock_token IS 'Random token of the run holding sync_lock_until. Cleared on release and on reconnect; a run that no longer matches stops writing.';
COMMENT ON COLUMN wearable_connections.sync_lock_token IS 'Random token of the run holding sync_lock_until. Cleared on release and on reconnect; a run that no longer matches stops writing.';
