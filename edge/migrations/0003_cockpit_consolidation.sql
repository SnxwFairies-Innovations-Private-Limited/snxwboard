ALTER TABLE cards ADD COLUMN project_id TEXT;
ALTER TABLE cards ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('urgent', 'high', 'medium', 'low'));
ALTER TABLE cards ADD COLUMN labels TEXT NOT NULL DEFAULT '[]';
ALTER TABLE cards ADD COLUMN due_date TEXT;
ALTER TABLE cards ADD COLUMN estimated_minutes INTEGER;
CREATE INDEX idx_cards_project ON cards(project_id, status);

CREATE INDEX idx_ops_events_received ON ops_events(received_at, seq);

CREATE TABLE ops_digests (
  id         TEXT PRIMARY KEY,
  date       TEXT NOT NULL,
  title      TEXT NOT NULL,
  summary    TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  source     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_ops_digests_date ON ops_digests(date, updated_at);

CREATE TABLE repo_ship_status (
  repo            TEXT PRIMARY KEY,
  product         TEXT,
  deploy_target   TEXT,
  default_branch  TEXT NOT NULL DEFAULT 'main',
  last_event_at   TEXT,
  last_event_type TEXT,
  last_error      TEXT,
  open_prs        INTEGER NOT NULL DEFAULT 0,
  failing_checks  INTEGER NOT NULL DEFAULT 0,
  metadata_json   TEXT NOT NULL DEFAULT '{}',
  updated_at      TEXT NOT NULL
);

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  repo        TEXT,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  color       TEXT NOT NULL DEFAULT '#3D6BFF',
  target_date TEXT,
  created_by  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE notes (
  id         TEXT PRIMARY KEY,
  project_id TEXT,
  card_id    TEXT,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '[]',
  pinned     INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_notes_project ON notes(project_id, pinned, updated_at);

CREATE TABLE templates (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  default_status   TEXT NOT NULL DEFAULT 'ready' CHECK (default_status IN ('triage', 'todo', 'ready')),
  default_priority TEXT NOT NULL DEFAULT 'medium' CHECK (default_priority IN ('urgent', 'high', 'medium', 'low')),
  default_labels   TEXT NOT NULL DEFAULT '[]',
  checklist_json   TEXT NOT NULL DEFAULT '[]',
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE work_logs (
  id           TEXT PRIMARY KEY,
  card_id      TEXT,
  project_id   TEXT,
  actor        TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  note         TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_work_logs_card ON work_logs(card_id, created_at);
