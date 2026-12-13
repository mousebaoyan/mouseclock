-- Attachment files are kept only for snapshots programs came from or that went to review
-- (design §7.4). Those of the notices extraction found no program in go; their words stay.
UPDATE attachments AS a SET data = NULL
WHERE a.data IS NOT NULL
  AND EXISTS (SELECT 1 FROM snapshots AS s WHERE s.id = a.snapshot_id AND s.extracted_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM program_versions AS v WHERE v.snapshot_id = a.snapshot_id)
  AND NOT EXISTS (SELECT 1 FROM review_items AS r WHERE r.snapshot_id = a.snapshot_id);
