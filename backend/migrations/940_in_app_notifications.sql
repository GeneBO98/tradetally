ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_engagement boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_product_updates boolean NOT NULL DEFAULT false;

-- Keep deduplication independent of whether the recipient deletes the bell item.
CREATE TABLE IF NOT EXISTS in_app_events (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  event_key text NOT NULL,
  notification_id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (user_id, kind, event_key)
);
CREATE INDEX IF NOT EXISTS in_app_open ON in_app_events(kind, user_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS sync_notification_history ON broker_sync_logs(connection_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS trade_notification_recent ON trades(created_at);
CREATE INDEX IF NOT EXISTS trade_notification_exits ON trades(exit_time);
CREATE INDEX IF NOT EXISTS behavior_notification_recent ON behavioral_patterns(created_at);

CREATE TABLE IF NOT EXISTS in_app_rollout (id integer PRIMARY KEY, installed_at timestamptz DEFAULT now());
INSERT INTO in_app_rollout(id) VALUES (1) ON CONFLICT DO NOTHING;
ALTER TABLE import_logs ADD COLUMN IF NOT EXISTS result_seen_at timestamptz;
CREATE INDEX IF NOT EXISTS import_notification_recent ON import_logs(completed_at);

-- Curated by release. Targets are fixed app destinations, never external URLs.
CREATE TABLE IF NOT EXISTS in_app_product_updates (
  release_key text PRIMARY KEY,
  area text NOT NULL CHECK (area IN ('imports','broker_sync','diary','metrics')),
  message text NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL DEFAULT now()+interval '14 days',
  CHECK (ends_at > starts_at)
);
INSERT INTO in_app_product_updates(release_key,area,message)
VALUES ('import-review-v1','imports','Import alerts are here. Open a partial import or review flagged trades directly from your notifications.')
ON CONFLICT DO NOTHING;
