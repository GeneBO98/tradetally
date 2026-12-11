-- Recurring dollar-cost averaging (DCA) reminder settings per user. Idempotent.
-- Never rewrite this file after it is applied anywhere; add a new migration.

CREATE TABLE IF NOT EXISTS dca_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cadence VARCHAR(20) NOT NULL DEFAULT 'monthly',
  next_due_date DATE NOT NULL,
  amount DECIMAL(12, 2),
  symbols TEXT[] NOT NULL DEFAULT '{}',
  notes TEXT,
  notify_in_app BOOLEAN NOT NULL DEFAULT TRUE,
  last_completed_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT dca_reminders_user_unique UNIQUE(user_id)
);

ALTER TABLE dca_reminders DROP CONSTRAINT IF EXISTS dca_reminders_cadence_check;
ALTER TABLE dca_reminders ADD CONSTRAINT dca_reminders_cadence_check
  CHECK (cadence IN ('weekly', 'biweekly', 'monthly'));

ALTER TABLE dca_reminders DROP CONSTRAINT IF EXISTS dca_reminders_amount_check;
ALTER TABLE dca_reminders ADD CONSTRAINT dca_reminders_amount_check
  CHECK (amount IS NULL OR amount >= 0);

CREATE INDEX IF NOT EXISTS idx_dca_reminders_user_id
  ON dca_reminders(user_id);

CREATE INDEX IF NOT EXISTS idx_dca_reminders_due
  ON dca_reminders(enabled, next_due_date)
  WHERE enabled = TRUE;

DROP TRIGGER IF EXISTS update_dca_reminders_updated_at ON dca_reminders;
CREATE TRIGGER update_dca_reminders_updated_at
  BEFORE UPDATE ON dca_reminders
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

COMMENT ON TABLE dca_reminders IS 'Stores per-user recurring dollar-cost averaging (DCA) reminder schedules';
