CREATE TABLE IF NOT EXISTS strategy_library (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rules jsonb NOT NULL,
  shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS strategy_owner_idx ON strategy_library(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS shared_strategy_idx ON strategy_library(created_at DESC) WHERE shared;
