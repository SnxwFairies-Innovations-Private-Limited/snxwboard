-- snxwboard edge control plane — initial schema.
-- All timestamps are ISO-8601 UTC strings supplied by the Worker.

CREATE TABLE identities (
  id           TEXT PRIMARY KEY,
  handle       TEXT NOT NULL UNIQUE,
  email        TEXT UNIQUE,
  display_name TEXT,
  role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'builder', 'observer')),
  token_hash   TEXT UNIQUE,
  machine_id   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX idx_identities_token ON identities(token_hash);

CREATE TABLE messages (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  thread_id   TEXT,
  card_id     TEXT,
  from_handle TEXT NOT NULL,
  to_handle   TEXT NOT NULL,
  command     TEXT,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'claimed', 'done')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_messages_inbox ON messages(to_handle, status, seq);
CREATE INDEX idx_messages_handle_seq ON messages(to_handle, seq);
CREATE INDEX idx_messages_thread ON messages(thread_id, seq);

CREATE TABLE cards (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  description      TEXT,
  status           TEXT NOT NULL DEFAULT 'triage'
                   CHECK (status IN ('triage', 'todo', 'ready', 'running', 'blocked', 'review', 'done')),
  assignee         TEXT,
  lease_agent      TEXT,
  lease_expires_at TEXT,
  revision_token   TEXT NOT NULL DEFAULT '',
  version          INTEGER NOT NULL DEFAULT 1,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX idx_cards_status ON cards(status, updated_at);
CREATE INDEX idx_cards_lease ON cards(lease_agent, lease_expires_at);

CREATE TABLE schedules (
  id           TEXT PRIMARY KEY,
  name         TEXT,
  cron         TEXT NOT NULL,
  from_handle  TEXT NOT NULL,
  to_handle    TEXT NOT NULL,
  command      TEXT,
  body         TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at  TEXT,
  last_run_at  TEXT,
  created_by   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX idx_schedules_due ON schedules(enabled, next_run_at);

CREATE TABLE standards (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_standards_status ON standards(status, updated_at);

CREATE TABLE ops_events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  type        TEXT NOT NULL,
  source      TEXT,
  payload     TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX idx_ops_events_type ON ops_events(type, seq);

CREATE TABLE audit_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  subject    TEXT,
  detail     TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_subject ON audit_events(subject, seq);
CREATE INDEX idx_audit_actor ON audit_events(actor, seq);
