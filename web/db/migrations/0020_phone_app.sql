-- The phone app, 鼠兜 (design §11.6).

-- Whether the phone this session is on shows notifications, for email to wait for it.
ALTER TABLE sessions ADD COLUMN notifies boolean NOT NULL DEFAULT false;

-- The programs a message is about, and whether mousehole was told of it, for the phones: not of
-- those from before.
ALTER TABLE messages
  ADD COLUMN programs integer[] NOT NULL DEFAULT '{}',
  ADD COLUMN told boolean NOT NULL DEFAULT true;
ALTER TABLE messages ALTER COLUMN told SET DEFAULT false;
CREATE INDEX messages_untold ON messages (id) WHERE NOT told;

-- [{field, before, after}]: of its changes, those that replaced what an earlier notice said. Worked
-- out as the site starts.
ALTER TABLE program_versions ADD COLUMN replaced jsonb NOT NULL DEFAULT '[]';
