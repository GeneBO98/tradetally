-- Clear only sub-hour stock holds outside the finer intraday window at
-- backfill time. Large drawdowns alone are not evidence of a stock split.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_attribute
      WHERE attrelid = to_regclass('trades')
        AND NOT attisdropped
        AND attname IN ('instrument_type', 'entry_time', 'exit_time', 'updated_at', 'mae', 'mfe')) <> 6 THEN
    RETURN;
  END IF;

  -- Some installs refresh updated_at via trigger. The non-null guard makes
  -- repeats a no-op even on those installs.
  UPDATE trades
  SET mae = NULL, mfe = NULL
  WHERE instrument_type = 'stock'
    AND updated_at >= '2026-12-18 16:00:00+00'::timestamptz
    AND entry_time IS NOT NULL AND exit_time IS NOT NULL
    AND EXTRACT(EPOCH FROM (exit_time - entry_time)) < 3600
    AND entry_time < updated_at - INTERVAL '60 days'
    AND (mae IS NOT NULL OR mfe IS NOT NULL);
END $$;
