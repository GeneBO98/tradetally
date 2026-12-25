-- "I bought this because ..." for open positions on the Investments page, plus
-- the latest AI check of that reason against news and fundamentals.
--
-- Keyed by symbol like portfolio_targets, because a position can come from open
-- trades and have no investment_holdings row. Option and futures contracts
-- share a ticker with the stock but are a separate position, so they get their
-- own row.
CREATE TABLE IF NOT EXISTS position_theses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol VARCHAR(30) NOT NULL,
  is_contract BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT NOT NULL,
  reason_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(20) CHECK (status IN ('against', 'watch', 'no_conflict', 'insufficient_data')),
  result JSONB,
  inputs_hash VARCHAR(64),
  checked_at TIMESTAMPTZ,
  checking_started_at TIMESTAMPTZ,
  -- Set while the user knows of a red verdict, so it is announced only once.
  warned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, symbol, is_contract)
);

CREATE INDEX IF NOT EXISTS idx_position_theses_checked_at ON position_theses(checked_at);
