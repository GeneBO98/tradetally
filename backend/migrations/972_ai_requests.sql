-- AI questions and analyses that are still being answered, or that finished
-- while the user was on another page. A conversation is only written to
-- ai_sessions once there is an answer, so without this a page that is left or
-- reloaded has nothing to come back to.
--
-- Rows are short lived: the client deletes one after showing its outcome, and
-- the rest are cleared a day later. Nothing here is billed or fed to a prompt.
CREATE TABLE IF NOT EXISTS ai_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id VARCHAR(100) NOT NULL,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('chat', 'analysis', 'followup')),
  -- Known from the start for a follow-up, set on completion otherwise.
  session_id UUID REFERENCES ai_sessions(id) ON DELETE CASCADE,
  trade_id VARCHAR(64),
  message TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  error TEXT,
  -- What the original response carried besides the stored messages.
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Refreshed while the server works. A stale one means the server stopped.
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_requests_user_request_unique UNIQUE (user_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_requests_user_created ON ai_requests(user_id, created_at DESC);

-- One question at a time per conversation, also across tabs and devices.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_requests_session_running
  ON ai_requests(session_id) WHERE status = 'running';
