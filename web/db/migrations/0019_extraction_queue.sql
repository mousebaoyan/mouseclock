-- Extraction works through the snapshots by itself, apart from the rounds that fetch them
-- (design §8.2). A snapshot waiting for it is in the queue since `queued_at`; it leaves once
-- extracted, or when a later one of its notice comes.
ALTER TABLE snapshots ADD COLUMN queued_at timestamptz;
UPDATE snapshots AS s SET queued_at = now()
WHERE extracted_at IS NULL AND NOT EXISTS (
  SELECT FROM snapshots AS later WHERE later.notice_id = s.notice_id AND later.id > s.id
);
ALTER TABLE snapshots DROP COLUMN extracted_at;
CREATE INDEX snapshots_queued ON snapshots (queued_at) WHERE queued_at IS NOT NULL;

-- Each time the crawler took a snapshot to extract.
CREATE TABLE extractions (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot_id  integer     NOT NULL REFERENCES snapshots (id),
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,                   -- NULL: at it, or cut short
  error        text,                          -- why nothing came of it
  CHECK (error IS NULL OR finished_at IS NOT NULL)
);
CREATE INDEX extractions_snapshot ON extractions (snapshot_id);
CREATE INDEX extractions_started ON extractions (started_at);

-- The round that found a notice, once it is reported; a round cut short leaves its finds to the
-- next. How many a round found, and of how many something came, is counted from it.
ALTER TABLE notices ADD COLUMN run_id integer REFERENCES crawl_runs (id);
UPDATE notices AS n SET run_id = (
  SELECT id FROM crawl_runs AS r
  WHERE r.source_id = n.source_id AND r.failure IS NULL
    -- The crawler gives whole seconds.
    AND r.finished_at >= date_trunc('second', n.first_seen_at)
  ORDER BY r.finished_at LIMIT 1
);
CREATE INDEX notices_run ON notices (run_id);
ALTER TABLE crawl_runs DROP COLUMN new_count, DROP COLUMN useful_count;
