CREATE TABLE companies (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  full_name  TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE task_people (
  name       TEXT PRIMARY KEY,
  created_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE company_tasks (
  id             TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  company_id     TEXT,
  category       TEXT NOT NULL DEFAULT 'Other',
  kind           TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'test')),
  link           TEXT NOT NULL DEFAULT '',
  owner          TEXT,
  stage          TEXT NOT NULL DEFAULT 'todo' CHECK (stage IN ('todo', 'doing', 'blocked', 'review', 'done')),
  priority       TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
  due_date       TEXT,
  due_day        INTEGER,
  repeat_rule    TEXT NOT NULL DEFAULT 'none'
                 CHECK (repeat_rule IN ('none', 'weekly', 'monthly', 'quarterly', 'yearly', 'tds', 'tds_return')),
  note           TEXT NOT NULL DEFAULT '',
  proof          TEXT NOT NULL DEFAULT '',
  steps          TEXT NOT NULL DEFAULT '[]',
  last_update    TEXT,
  last_update_by TEXT,
  last_update_at TEXT,
  done_at        TEXT,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  deleted_at     TEXT
);
CREATE INDEX idx_company_tasks_due ON company_tasks(deleted_at, stage, due_date);
CREATE INDEX idx_company_tasks_company ON company_tasks(company_id, deleted_at);

CREATE TABLE company_task_updates (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL,
  actor      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_company_task_updates_task ON company_task_updates(task_id, created_at);

ALTER TABLE identities ADD COLUMN board_view TEXT NOT NULL DEFAULT 'full' CHECK (board_view IN ('full', 'company', 'mine'));
ALTER TABLE identities ADD COLUMN person TEXT;
CREATE UNIQUE INDEX idx_identities_person ON identities(person) WHERE person IS NOT NULL;

CREATE TABLE identity_invites (
  code_hash   TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX idx_identity_invites_identity ON identity_invites(identity_id);

CREATE TABLE identity_sessions (
  token_hash  TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX idx_identity_sessions_identity ON identity_sessions(identity_id);
