-- Market data only. Never feed historical backfills into the open-position
-- corporate action processor, which changes share counts and cost basis.
CREATE TABLE IF NOT EXISTS stock_split_history (
  symbol text PRIMARY KEY,
  covered_from date NOT NULL,
  covered_through date NOT NULL,
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array'),
  CHECK (covered_from <= covered_through)
);
