-- Whether a source's next round reads its list back (design §7.1), kept apart from when it was last
-- crawled, so a round that couldn't read its list leaves reading back to the next. Every source
-- reads back once more, now reaching three years back, not two.
ALTER TABLE sources ADD COLUMN backfill boolean NOT NULL DEFAULT true;
