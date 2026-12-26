-- Who went past a limit on a day, or asked for far more than people do (design §15). The website
-- adds to a day's row each minute.
CREATE TABLE limit_hits (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  day         date        NOT NULL,           -- in Beijing
  rule        text        NOT NULL CHECK (rule IN ('guest', 'guests', 'login', 'member', 'write',
                                                   'agent', 'export', 'files', 'busy')),
  user_id     integer     REFERENCES users (id),
  ip          text,                           -- NULL without a user: all guests together
  times       integer     NOT NULL,
  user_agent  text,                           -- the last request's, as are the path and a user's ip
  path        text,
  first_at    timestamptz NOT NULL,
  last_at     timestamptz NOT NULL
);
-- A row a user, or for guests an address.
CREATE UNIQUE INDEX limit_hits_who
  ON limit_hits (day, rule, user_id, (CASE WHEN user_id IS NULL THEN ip END)) NULLS NOT DISTINCT;
CREATE INDEX limit_hits_last ON limit_hits (last_at);
