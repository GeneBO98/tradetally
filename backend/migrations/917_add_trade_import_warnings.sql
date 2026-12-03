-- Import warnings that concern a specific trade (for example, a trade rebuilt
-- from its fills because one fill reversed the position) are stored on the
-- trade so the trade list and detail page can flag it and explain why.
-- NULL means no outstanding warning; dismissing clears the column.
ALTER TABLE trades ADD COLUMN IF NOT EXISTS import_warnings JSONB;
