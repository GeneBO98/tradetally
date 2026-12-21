-- Repeated reverse splits put early prices of some stocks in the hundreds of
-- billions once restated. The scale is unchanged, so no rows are rewritten.
ALTER TABLE historical_prices
  ALTER COLUMN open TYPE NUMERIC(24, 4),
  ALTER COLUMN high TYPE NUMERIC(24, 4),
  ALTER COLUMN low TYPE NUMERIC(24, 4),
  ALTER COLUMN close TYPE NUMERIC(24, 4);
