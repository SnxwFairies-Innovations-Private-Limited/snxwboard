CREATE TABLE sandbox_runs (
  id               TEXT PRIMARY KEY,
  card_id          TEXT NOT NULL,
  actor            TEXT NOT NULL,
  agent            TEXT NOT NULL,
  repo             TEXT,
  branch           TEXT,
  tier             TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('lite', 'standard', 'heavy')),
  vcpu             REAL NOT NULL,
  memory_mib       INTEGER NOT NULL,
  disk_mb          INTEGER NOT NULL,
  max_duration_sec INTEGER NOT NULL DEFAULT 900,
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'stopped', 'timed_out')),
  sandbox_id       TEXT,
  prompt           TEXT NOT NULL DEFAULT '',
  summary          TEXT,
  diff_excerpt     TEXT,
  exit_code        INTEGER,
  error            TEXT,
  started_at       TEXT NOT NULL,
  finished_at      TEXT,
  updated_at       TEXT NOT NULL
);
CREATE INDEX idx_sandbox_runs_card ON sandbox_runs(card_id, started_at);
CREATE INDEX idx_sandbox_runs_status ON sandbox_runs(status, updated_at);
