-- fill_basis records how each position's fills relate to a split: 'restated'
-- (converted to post-split shares by us), 'broker' (already converted by the
-- broker) or 'review'. NULL means the fills have not been checked. Rows written
-- by the previous adjuster changed quantity and entry price only, so they stay
-- NULL and the split service repairs them the next time it runs.
ALTER TABLE trade_split_adjustments ADD COLUMN IF NOT EXISTS fill_basis VARCHAR(10);

ALTER TABLE investment_lots ADD COLUMN IF NOT EXISTS applied_splits JSONB NOT NULL DEFAULT '[]'::jsonb;
