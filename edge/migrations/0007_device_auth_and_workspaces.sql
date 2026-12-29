CREATE TABLE workspaces (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  owner_identity_id TEXT,
  sandbox_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_enabled IN (0, 1)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
INSERT OR IGNORE INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at)
VALUES ('workspace', 'default', 'Default Workspace', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

ALTER TABLE identities ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
ALTER TABLE identities ADD COLUMN email_verified_at TEXT;
DROP INDEX IF EXISTS idx_identities_token;
DROP INDEX IF EXISTS idx_identities_person;
CREATE TABLE identities_new (
  id                TEXT PRIMARY KEY,
  handle            TEXT NOT NULL UNIQUE,
  email             TEXT,
  display_name      TEXT,
  role              TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'builder', 'observer')),
  token_hash        TEXT UNIQUE,
  machine_id        TEXT,
  board_view        TEXT NOT NULL DEFAULT 'full' CHECK (board_view IN ('full', 'company', 'mine')),
  person            TEXT,
  workspace_id      TEXT NOT NULL DEFAULT 'workspace',
  email_verified_at TEXT,
  session_version   INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
INSERT INTO identities_new
  (id, handle, email, display_name, role, token_hash, machine_id, board_view, person, workspace_id, email_verified_at, session_version, created_at, updated_at)
SELECT id, handle, email, display_name, role, token_hash, machine_id, board_view, person, workspace_id, NULL, 1, created_at, updated_at
FROM identities;
DROP TABLE identities;
ALTER TABLE identities_new RENAME TO identities;
CREATE INDEX idx_identities_token ON identities(token_hash);
CREATE INDEX idx_identities_workspace ON identities(workspace_id);
CREATE UNIQUE INDEX idx_identities_verified_email ON identities(email) WHERE email IS NOT NULL AND email_verified_at IS NOT NULL;
CREATE UNIQUE INDEX idx_identities_workspace_email ON identities(workspace_id, email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX idx_identities_workspace_person ON identities(workspace_id, person) WHERE person IS NOT NULL;

ALTER TABLE cards ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_cards_workspace_status ON cards(workspace_id, status, updated_at);

ALTER TABLE messages ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_messages_workspace_inbox ON messages(workspace_id, to_handle, status, seq);

ALTER TABLE standards ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_standards_workspace_status ON standards(workspace_id, status, updated_at);

ALTER TABLE schedules ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_schedules_workspace_due ON schedules(workspace_id, enabled, next_run_at);

CREATE TABLE ops_events_new (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL DEFAULT 'workspace',
  id           TEXT NOT NULL,
  type         TEXT NOT NULL,
  source       TEXT,
  payload      TEXT NOT NULL,
  resolves     TEXT,
  received_at  TEXT NOT NULL,
  UNIQUE (workspace_id, id)
);
INSERT INTO ops_events_new (seq, workspace_id, id, type, source, payload, received_at)
SELECT seq, 'workspace', id, type, source, payload, received_at FROM ops_events;
DROP TABLE ops_events;
ALTER TABLE ops_events_new RENAME TO ops_events;
CREATE INDEX idx_ops_events_received ON ops_events(received_at);
CREATE INDEX idx_ops_events_workspace_seq ON ops_events(workspace_id, seq);
CREATE INDEX idx_ops_events_resolves ON ops_events(workspace_id, resolves) WHERE resolves IS NOT NULL;

CREATE TABLE ops_digests_new (
  workspace_id TEXT NOT NULL DEFAULT 'workspace',
  id           TEXT NOT NULL,
  date         TEXT NOT NULL,
  title        TEXT NOT NULL,
  summary      TEXT NOT NULL,
  items_json   TEXT NOT NULL DEFAULT '[]',
  source       TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
INSERT INTO ops_digests_new (workspace_id, id, date, title, summary, items_json, source, created_at, updated_at)
SELECT 'workspace', id, date, title, summary, items_json, source, created_at, updated_at FROM ops_digests;
DROP TABLE ops_digests;
ALTER TABLE ops_digests_new RENAME TO ops_digests;
CREATE INDEX idx_ops_digests_date ON ops_digests(date, updated_at);
CREATE INDEX idx_ops_digests_workspace_date ON ops_digests(workspace_id, date, updated_at);

ALTER TABLE projects ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE TABLE projects_new (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL,
  name        TEXT NOT NULL,
  repo        TEXT,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  color       TEXT NOT NULL DEFAULT '#3D6BFF',
  target_date TEXT,
  created_by  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'workspace'
);
INSERT INTO projects_new (id, slug, name, repo, description, status, color, target_date, created_by, created_at, updated_at, workspace_id)
SELECT id, slug, name, repo, description, status, color, target_date, created_by, created_at, updated_at, workspace_id FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;
CREATE UNIQUE INDEX idx_projects_workspace_slug ON projects(workspace_id, slug);
CREATE INDEX idx_projects_workspace ON projects(workspace_id, status);

ALTER TABLE notes ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
DROP INDEX IF EXISTS idx_notes_slug;
CREATE UNIQUE INDEX idx_notes_slug ON notes(workspace_id, slug) WHERE slug IS NOT NULL;
CREATE INDEX idx_notes_workspace_updated ON notes(workspace_id, category, updated_at);

ALTER TABLE templates ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_templates_workspace ON templates(workspace_id);

ALTER TABLE work_logs ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_work_logs_workspace ON work_logs(workspace_id, card_id);

ALTER TABLE sandbox_runs ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_sandbox_runs_workspace ON sandbox_runs(workspace_id, status, updated_at);

ALTER TABLE audit_events ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_audit_workspace ON audit_events(workspace_id, seq);

ALTER TABLE companies ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_companies_workspace ON companies(workspace_id, name);

ALTER TABLE company_tasks ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_company_tasks_workspace ON company_tasks(workspace_id, deleted_at, stage, due_date);

ALTER TABLE company_task_updates ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE INDEX idx_company_task_updates_workspace ON company_task_updates(workspace_id, task_id, created_at);

ALTER TABLE task_people ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace';
CREATE TABLE task_people_new (
  workspace_id TEXT NOT NULL DEFAULT 'workspace',
  name         TEXT NOT NULL,
  created_by   TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name)
);
INSERT INTO task_people_new (workspace_id, name, created_by, created_at)
SELECT workspace_id, name, created_by, created_at FROM task_people;
DROP TABLE task_people;
ALTER TABLE task_people_new RENAME TO task_people;

CREATE TABLE repo_ship_status_new (
  workspace_id    TEXT NOT NULL DEFAULT 'workspace',
  repo            TEXT NOT NULL,
  product         TEXT,
  deploy_target   TEXT,
  default_branch  TEXT NOT NULL DEFAULT 'main',
  last_event_at   TEXT,
  last_event_type TEXT,
  last_error      TEXT,
  open_prs        INTEGER NOT NULL DEFAULT 0,
  failing_checks  INTEGER NOT NULL DEFAULT 0,
  metadata_json   TEXT NOT NULL DEFAULT '{}',
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repo)
);
INSERT INTO repo_ship_status_new
  (workspace_id, repo, product, deploy_target, default_branch, last_event_at, last_event_type, last_error, open_prs, failing_checks, metadata_json, updated_at)
SELECT
  'workspace', repo, product, deploy_target, default_branch, last_event_at, last_event_type, last_error, open_prs, failing_checks, metadata_json, updated_at
FROM repo_ship_status;
DROP TABLE repo_ship_status;
ALTER TABLE repo_ship_status_new RENAME TO repo_ship_status;
CREATE INDEX idx_repo_ship_workspace ON repo_ship_status(workspace_id, updated_at);

CREATE TABLE devices (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL DEFAULT 'workspace',
  owner_identity_id TEXT NOT NULL,
  device_name      TEXT NOT NULL,
  machine_id       TEXT NOT NULL,
  os               TEXT NOT NULL DEFAULT '',
  arch             TEXT NOT NULL DEFAULT '',
  handle           TEXT NOT NULL,
  token_hash       TEXT NOT NULL UNIQUE,
  ops_secret_salt  TEXT NOT NULL,
  connected_agents TEXT NOT NULL DEFAULT '[]',
  last_seen_at     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  revoked_at       TEXT
);
CREATE INDEX idx_devices_token_hash ON devices(token_hash);
CREATE INDEX idx_devices_workspace ON devices(workspace_id, revoked_at, last_seen_at);
CREATE INDEX idx_devices_machine ON devices(workspace_id, machine_id, revoked_at);
CREATE UNIQUE INDEX idx_devices_active_handle ON devices(workspace_id, handle) WHERE revoked_at IS NULL;

CREATE TABLE device_auth_requests (
  device_code_hash      TEXT PRIMARY KEY,
  user_code_hash        TEXT NOT NULL UNIQUE,
  user_code_prefix      TEXT NOT NULL,
  device_name           TEXT NOT NULL,
  machine_id            TEXT NOT NULL,
  os                    TEXT NOT NULL DEFAULT '',
  arch                  TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  interval_sec          INTEGER NOT NULL DEFAULT 5,
  last_polled_at        TEXT,
  workspace_id          TEXT,
  approved_by_identity_id TEXT,
  device_id             TEXT,
  grant_ciphertext      TEXT,
  client_ip             TEXT NOT NULL DEFAULT '',
  client_ip48           TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL,
  approved_at           TEXT,
  consumed_at           TEXT,
  expires_at            TEXT NOT NULL
);
CREATE INDEX idx_device_auth_user_code ON device_auth_requests(user_code_hash);
CREATE INDEX idx_device_auth_expires ON device_auth_requests(expires_at);
CREATE INDEX idx_device_auth_ip ON device_auth_requests(client_ip, status);
CREATE INDEX idx_device_auth_ip48 ON device_auth_requests(client_ip48, status);

CREATE TABLE workspace_daily_quotas (
  workspace_id TEXT NOT NULL,
  day          TEXT NOT NULL,
  ops_events   INTEGER NOT NULL DEFAULT 0,
  ops_bytes    INTEGER NOT NULL DEFAULT 0,
  write_rows   INTEGER NOT NULL DEFAULT 0,
  write_bytes  INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, day)
);
