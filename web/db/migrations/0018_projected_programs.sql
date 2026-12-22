-- What a program is becomes a copy of what is worked out from its versions, edits and decisions
-- (design §8.4), kept on the program itself; the site works every program out anew as it starts.

-- A version says all a notice said: what it called the program, and its fields by key, a part each,
-- as programs keep them. Those there are called what their program was before anyone renamed it.
ALTER TABLE program_versions
  ADD COLUMN name text,
  ADD COLUMN cohort smallint,
  ADD COLUMN kind text CHECK (kind IN ('winter_camp', 'summer_camp', 'pre_recommendation', 'september_round')),
  -- key -> what made extraction doubt the field; "apply:end" -> "no_deadline" when it isn't given
  ADD COLUMN doubts jsonb NOT NULL DEFAULT '{}';

UPDATE program_versions AS v SET
  name = coalesce(made.name, p.name),
  cohort = coalesce(made.cohort, p.cohort),
  kind = coalesce(made.kind, p.kind)
FROM programs AS p
LEFT JOIN (
  SELECT program_id,
    max(old_value #>> '{}') FILTER (WHERE field = 'name') AS name,
    max((old_value #>> '{}')::smallint) FILTER (WHERE field = 'cohort') AS cohort,
    max(old_value #>> '{}') FILTER (WHERE field = 'kind') AS kind
  FROM (
    SELECT DISTINCT ON (program_id, field) program_id, field, old_value
    FROM edits WHERE field IN ('name', 'cohort', 'kind')
    ORDER BY program_id, field, id
  ) AS first_edit
  GROUP BY program_id
) AS made ON made.program_id = p.id
WHERE p.id = v.program_id;

UPDATE program_versions AS v SET fields = (
  SELECT coalesce(jsonb_object_agg(part.key, part.value), '{}')
  FROM (
    SELECT f.key || ':' || sub.key AS key, f.value || jsonb_build_object('value', sub.value) AS value
    FROM jsonb_each(v.fields) AS f, jsonb_each(f.value -> 'value') AS sub
    WHERE f.key IN ('apply', 'event')
    UNION ALL
    SELECT 'dates:' || (item ->> 'label'), f.value || jsonb_build_object('value', item - 'label')
    FROM jsonb_each(v.fields) AS f, jsonb_array_elements(f.value -> 'value') AS item
    WHERE f.key = 'dates'
    UNION ALL
    SELECT f.key, f.value FROM jsonb_each(v.fields) AS f
    WHERE f.key NOT IN ('apply', 'event', 'dates')
  ) AS part
);

UPDATE program_versions AS v SET doubts = found.doubts
FROM (
  SELECT version_id, jsonb_object_agg(key, reason) AS doubts
  FROM (
    SELECT DISTINCT ON (version_id, coalesce(key, 'apply:end'))
      version_id, coalesce(key, 'apply:end') AS key, reason
    FROM review_items
    WHERE version_id IS NOT NULL AND reason IN (
      'evidence_not_found', 'evidence_in_picture', 'low_confidence', 'implausible', 'no_deadline')
      -- Of the others, those that start after they end, which is seen as a program is worked out.
      AND (reason <> 'implausible' OR key LIKE 'apply:%')
    ORDER BY version_id, coalesce(key, 'apply:end'), id DESC
  ) AS doubt
  GROUP BY version_id
) AS found
WHERE found.version_id = v.id;

-- Only one call of a program was asked for its deadline at a time; now the latest is.
UPDATE program_versions AS v SET doubts = doubts || '{"apply:end": "no_deadline"}'
WHERE role = 'call' AND NOT fields ? 'apply:end' AND NOT fields ? 'apply:rolling'
  AND EXISTS (
    SELECT FROM review_items AS r
    WHERE r.program_id = v.program_id AND r.reason = 'no_deadline' AND r.status = 'pending'
  );

-- Fields left out for an older notice's or a list's weren't checked then: what the checks would
-- have said of them (design §8.3), as they count now. JavaScript's spaces are more than these.
UPDATE program_versions AS v SET doubts = v.doubts || found.doubts
FROM (
  SELECT v.id, jsonb_object_agg(part.key, CASE
    WHEN NOT evidence.found THEN 'evidence_not_found'
    WHEN evidence.pictured THEN 'evidence_in_picture'
    ELSE 'low_confidence'
  END) AS doubts
  FROM program_versions AS v
  JOIN snapshots AS s ON s.id = v.snapshot_id
  CROSS JOIN jsonb_each(v.fields) AS part
  CROSS JOIN LATERAL (
    SELECT
      bool_and(strpos(
        regexp_replace(CASE WHEN e ? 'attachment' THEN coalesce(a.text, '') ELSE s.text END, '[\s\u00a0\ufeff]', '', 'g'),
        regexp_replace(e ->> 'quote', '[\s\u00a0\ufeff]', '', 'g')
      ) > 0) AS found,
      bool_or(coalesce(a.read_from_pictures, false)) AS pictured
    FROM jsonb_array_elements(part.value -> 'evidence') AS e
    LEFT JOIN attachments AS a ON a.snapshot_id = s.id AND a.position = (e ->> 'attachment')::integer
  ) AS evidence
  WHERE NOT EXISTS (SELECT FROM program_fields AS f WHERE f.version_id = v.id AND f.key = part.key)
    AND NOT EXISTS (SELECT FROM review_items AS r WHERE r.version_id = v.id AND r.key = part.key)
    AND (NOT evidence.found OR NOT part.value ? 'checked'
      AND (evidence.pictured OR (part.value ->> 'confidence')::float8 < 0.7))
  GROUP BY v.id
) AS found
WHERE found.id = v.id;

UPDATE program_versions SET fields = (
  SELECT coalesce(jsonb_object_agg(key, value - 'checked'), '{}') FROM jsonb_each(fields)
);

ALTER TABLE program_versions
  ALTER COLUMN name SET NOT NULL,
  ALTER COLUMN cohort SET NOT NULL,
  ALTER COLUMN kind SET NOT NULL,
  -- When it was written, not when its transaction began: versions and edits are put in order by it.
  ALTER COLUMN created_at SET DEFAULT clock_timestamp();

ALTER TABLE programs
  -- key -> {value, and version_id or edit_id, where it is from}; those people cleared left out
  ADD COLUMN fields jsonb NOT NULL DEFAULT '{}',
  -- When applying is over (design §9.1), which the status goes by.
  ADD COLUMN closes_at timestamptz,
  -- How many times it was worked out, for the table's ETag.
  ADD COLUMN revision integer NOT NULL DEFAULT 0;

UPDATE programs AS p SET
  fields = coalesce((
    SELECT jsonb_object_agg(f.key, jsonb_build_object('value', f.value) || CASE
      WHEN f.edit_id IS NULL THEN jsonb_build_object('version_id', f.version_id)
      ELSE jsonb_build_object('edit_id', f.edit_id)
    END)
    FROM program_fields AS f
    WHERE f.program_id = p.id AND f.value <> 'null'
  ), '{}'),
  -- Without a deadline, that of the cohort until the program is worked out anew.
  closes_at = coalesce(apply_deadline, make_timestamptz(cohort - 1, 11, 1, 0, 0, 0, 'Asia/Shanghai'));

ALTER TABLE programs ALTER COLUMN closes_at SET NOT NULL;

DROP TABLE program_fields;

-- An edit is taken back by leaving it out, not by putting back what it replaced.
ALTER TABLE edits
  DROP COLUMN old_version_id,
  DROP COLUMN old_edit_id,
  ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- What a call without a deadline is asked about is the call itself.
ALTER TABLE review_items ALTER COLUMN payload DROP NOT NULL;
UPDATE review_items SET payload = NULL WHERE reason = 'no_deadline';
