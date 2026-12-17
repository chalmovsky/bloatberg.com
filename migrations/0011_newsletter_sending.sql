-- Sending The Weekly Bloat from the CMS.

-- Small key/value store. The mail server settings live under 'mail' (JSON); the password inside is encrypted.
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
) WITHOUT ROWID;

-- One row per newsletter email. html/text are frozen when sending starts, with a placeholder where each
-- reader's unsubscribe link goes.
CREATE TABLE newsletter_issues (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  subject           TEXT NOT NULL DEFAULT '',
  preheader         TEXT NOT NULL DEFAULT '',     -- the preview line inboxes show after the subject
  body_md           TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','sent','stopped')),
  html              TEXT NOT NULL DEFAULT '',
  text              TEXT NOT NULL DEFAULT '',
  last_error        TEXT NOT NULL DEFAULT '',     -- the latest problem holding up the whole send (can't connect, login refused…)
  created_by        INTEGER REFERENCES authors(id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  send_started_at   INTEGER,
  send_finished_at  INTEGER
);

-- One row per reader per issue: did their copy go out? Only what the mail server answered. No opens, no clicks.
CREATE TABLE newsletter_deliveries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id         INTEGER NOT NULL REFERENCES newsletter_issues(id) ON DELETE CASCADE,
  subscriber_id    INTEGER REFERENCES subscribers(id) ON DELETE SET NULL,  -- NULL once the subscriber is deleted; the count stays
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','skipped')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL DEFAULT 0,
  lease_until      INTEGER NOT NULL DEFAULT 0,    -- while 'sending': if this passes, the sender died mid-batch
  detail           TEXT NOT NULL DEFAULT '',      -- the mail server's answer: its "accepted" line, or the error
  updated_at       INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (issue_id, subscriber_id)
);
CREATE INDEX idx_deliveries_due   ON newsletter_deliveries (status, next_attempt_at);
CREATE INDEX idx_deliveries_issue ON newsletter_deliveries (issue_id, status);
