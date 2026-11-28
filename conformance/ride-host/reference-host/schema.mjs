// The ride host's SQL schema: one definition for the SQLite store (store-sqlite.mjs) and the Durable Object host
// (../worker-host). The invariant each constraint enforces is in docs/ride-protocol.md, "For a second host".
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  principal  TEXT NOT NULL,
  graph_id   TEXT NOT NULL,
  meta       TEXT NOT NULL CHECK (json_valid(meta)),
  deleted    INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_by_owner ON sessions (principal, graph_id) WHERE deleted = 0;

CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL REFERENCES sessions (session_id),
  seq        INTEGER NOT NULL CHECK (seq >= 1),
  ts         TEXT NOT NULL,
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;

-- No gap: an event's seq is exactly one more than the session's last.
CREATE TRIGGER IF NOT EXISTS events_no_gap BEFORE INSERT ON events
WHEN NEW.seq <> (SELECT coalesce(max(seq), 0) + 1 FROM events WHERE session_id = NEW.session_id)
BEGIN SELECT RAISE(ABORT, 'events: seq must be the last seq + 1'); END;
-- Append-only: an event is never changed or removed.
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events: append-only'); END;

CREATE TABLE IF NOT EXISTS leases (
  session_id TEXT PRIMARY KEY REFERENCES sessions (session_id),
  version    INTEGER NOT NULL CHECK (version >= 0),
  lease      TEXT CHECK (lease IS NULL OR json_valid(lease))
) STRICT;

CREATE TABLE IF NOT EXISTS idem (
  scope     TEXT NOT NULL,
  key       TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  frame     TEXT NOT NULL CHECK (json_valid(frame)),
  PRIMARY KEY (scope, key)
) STRICT, WITHOUT ROWID;
`;
