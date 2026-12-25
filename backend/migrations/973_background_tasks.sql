-- Work a user started that carries on without the page that started it: AI
-- drafts and summaries, the weekly edge report, health insights and data
-- imports. The page can be left and reopened, and picks up here.
--
-- One row per user, kind and subject. The unique key is also what keeps the
-- same work from running (and being charged) twice.
CREATE TABLE IF NOT EXISTS background_tasks (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind VARCHAR(40) NOT NULL,
  -- What the work is about when several of a kind can run side by side.
  subject VARCHAR(100) NOT NULL DEFAULT '',
  -- New for every run, so a run that was given up on cannot overwrite the next.
  run_id UUID NOT NULL DEFAULT gen_random_uuid(),
  status VARCHAR(20) NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  -- Text the user typed, to put back in the form.
  input TEXT,
  -- The response the page would have received had it waited.
  response_status INTEGER,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Refreshed while the server works. A stale one means the server stopped.
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, kind, subject)
);

CREATE INDEX IF NOT EXISTS idx_background_tasks_created ON background_tasks(created_at);
