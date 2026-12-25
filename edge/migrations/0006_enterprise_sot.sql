CREATE TABLE IF NOT EXISTS enterprise_companies (
  slug            TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  domain          TEXT,
  repo            TEXT,
  health_url      TEXT,
  category        TEXT NOT NULL DEFAULT 'product',
  entity_group    TEXT NOT NULL DEFAULT 'SnxwFairies Innovations',
  owner           TEXT,
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'staging', 'paused', 'archived')),
  neon_project_id TEXT,
  display_order   INTEGER NOT NULL DEFAULT 100,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_enterprise_companies_order
  ON enterprise_companies(display_order, slug);

CREATE TABLE IF NOT EXISTS company_health_snapshots (
  id              TEXT PRIMARY KEY,
  company_slug    TEXT NOT NULL REFERENCES enterprise_companies(slug) ON DELETE CASCADE,
  uptime_status   TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (uptime_status IN ('up', 'degraded', 'down', 'unknown')),
  http_status     INTEGER,
  latency_ms      INTEGER,
  neon_db_size_mb REAL,
  ci_status       TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (ci_status IN ('passing', 'failing', 'running', 'unknown')),
  open_prs        INTEGER NOT NULL DEFAULT 0,
  last_deploy_at  TEXT,
  last_deploy_sha TEXT,
  active_alerts   INTEGER NOT NULL DEFAULT 0,
  alert_summary   TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT 'manual',
  checked_at      TEXT NOT NULL,
  recorded_by     TEXT,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_health_company_checked
  ON company_health_snapshots(company_slug, checked_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS company_work_items (
  id             TEXT PRIMARY KEY,
  company_slug   TEXT NOT NULL REFERENCES enterprise_companies(slug) ON DELETE CASCADE,
  external_key   TEXT,
  title          TEXT NOT NULL,
  agent_or_owner TEXT,
  status         TEXT NOT NULL DEFAULT 'todo'
                 CHECK (status IN ('todo', 'in_progress', 'blocked', 'review', 'done', 'cancelled')),
  priority       TEXT NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
  pr_url         TEXT NOT NULL DEFAULT '',
  e2e_status     TEXT NOT NULL DEFAULT 'not_run'
                 CHECK (e2e_status IN ('pass', 'fail', 'running', 'skipped', 'not_run')),
  blockers       TEXT NOT NULL DEFAULT '',
  result_summary TEXT NOT NULL DEFAULT '',
  updated_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_company_ext_key
  ON company_work_items(company_slug, external_key)
  WHERE external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_work_company_status
  ON company_work_items(company_slug, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS company_facts_decisions (
  id           TEXT PRIMARY KEY,
  company_slug TEXT NOT NULL REFERENCES enterprise_companies(slug) ON DELETE CASCADE,
  external_key TEXT,
  kind         TEXT NOT NULL DEFAULT 'fact'
               CHECK (kind IN ('fact', 'owner_approval', 'arch_rule', 'open_question')),
  title        TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'approved', 'pending_owner', 'superseded', 'resolved')),
  decided_by   TEXT,
  decided_at   TEXT,
  source_url   TEXT NOT NULL DEFAULT '',
  updated_by   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_facts_company_ext_key
  ON company_facts_decisions(company_slug, external_key)
  WHERE external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_facts_company_kind
  ON company_facts_decisions(company_slug, kind, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS company_kpis (
  id                TEXT PRIMARY KEY,
  company_slug      TEXT NOT NULL REFERENCES enterprise_companies(slug) ON DELETE CASCADE,
  period            TEXT NOT NULL DEFAULT 'current',
  active_tenants    INTEGER NOT NULL DEFAULT 0,
  active_users      INTEGER NOT NULL DEFAULT 0,
  mrr_inr           REAL NOT NULL DEFAULT 0,
  revenue_inr       REAL NOT NULL DEFAULT 0,
  db_cost_savings_inr REAL NOT NULL DEFAULT 0,
  infra_cost_inr    REAL NOT NULL DEFAULT 0,
  notes             TEXT NOT NULL DEFAULT '',
  recorded_by       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kpis_company_period
  ON company_kpis(company_slug, period);

CREATE INDEX IF NOT EXISTS idx_kpis_company_updated
  ON company_kpis(company_slug, updated_at DESC);

INSERT OR IGNORE INTO enterprise_companies
  (slug, name, domain, repo, health_url, category, entity_group, owner, status, display_order)
VALUES
  ('cctverp.com', 'CCTV ERP', 'cctverp.com', 'SnxwFairies-Innovations-Private-Limited/cctverp.com', 'https://cctverp.com/health', 'core', 'SnxwFairies Innovations', NULL, 'active', 10),
  ('cctverp.info', 'CCTV ERP Info', 'cctverp.info', 'SnxwFairies-Innovations-Private-Limited/cctverp.info', 'https://cctverp.info/', 'core', 'SnxwFairies Innovations', NULL, 'active', 11),
  ('hexabid.in', 'HexaBid India', 'hexabid.in', 'SnxwFairies-Innovations-Private-Limited/hexabid.in', 'https://hexabid.in/health', 'core', 'SnxwFairies Innovations', NULL, 'active', 12),
  ('hexabid.co.in', 'HexaBid Portal', 'hexabid.co.in', 'SnxwFairies-Innovations-Private-Limited/hexabid.co.in', 'https://hexabid.co.in/', 'core', 'SnxwFairies Innovations', NULL, 'active', 13),
  ('revorai.in', 'RevorAI', 'revorai.in', 'SnxwFairies-Innovations-Private-Limited/revorai.in', 'https://revorai.in/health', 'ai', 'SnxwFairies Innovations', NULL, 'active', 14),
  ('verbaa.in', 'Verbaa', 'verbaa.in', 'SnxwFairies-Innovations-Private-Limited/verbaa.in', 'https://verbaa.in/health', 'ai', 'SnxwFairies Innovations', NULL, 'active', 15),
  ('myworkid.in', 'MyWorkID', 'myworkid.in', 'SnxwFairies-Innovations-Private-Limited/myworkid.in', 'https://myworkid.in/health', 'identity', 'SnxwFairies Innovations', NULL, 'active', 16),
  ('snxwfairies.com', 'SnxwFairies Corporate', 'snxwfairies.com', 'SnxwFairies-Innovations-Private-Limited/snxwfairies.com', 'https://snxwfairies.com/', 'platform', 'SnxwFairies Innovations', NULL, 'active', 17),
  ('snxwboard', 'SnxwBoard', 'api.snxwboard.app', 'SnxwFairies-Innovations-Private-Limited/snxwboard', 'https://api.snxwboard.app/health', 'platform', 'SnxwFairies Innovations', NULL, 'active', 18),
  ('wand.snxwfairies.com', 'SnxwFairies Wand', 'wand.snxwfairies.com', 'SnxwFairies-Innovations-Private-Limited/wand.snxwfairies.com', 'https://wand.snxwfairies.com/health', 'platform', 'SnxwFairies Innovations', NULL, 'active', 19),
  ('accounts.snxwfairies.com', 'SnxwFairies Accounts', 'accounts.snxwfairies.com', 'SnxwFairies-Innovations-Private-Limited/accounts.snxwfairies.com', 'https://accounts.snxwfairies.com/health', 'platform', 'SnxwFairies Innovations', NULL, 'active', 20),
  ('billing.snxwfairies.com', 'SnxwFairies Billing', 'billing.snxwfairies.com', 'SnxwFairies-Innovations-Private-Limited/billing.snxwfairies.com', 'https://billing.snxwfairies.com/health', 'platform', 'SnxwFairies Innovations', NULL, 'active', 21),
  ('status.snxwfairies.com', 'SnxwFairies Status', 'status.snxwfairies.com', 'SnxwFairies-Innovations-Private-Limited/status.snxwfairies.com', 'https://status.snxwfairies.com/', 'platform', 'SnxwFairies Innovations', NULL, 'active', 22),
  ('dailyflower.in', 'DailyFlower', 'dailyflower.in', 'Daily-Flowers-India-Private-Limited/dailyflower.in', 'https://dailyflower.in/health', 'commerce', 'Daily Flowers India', NULL, 'active', 30),
  ('fairfund.in', 'FairFund', 'fairfund.in', 'Oikonomia-Fintech-India-Private-Limited/fairfund.in', 'https://fairfund.in/health', 'fintech', 'Oikonomia Fintech', NULL, 'active', 40),
  ('megasure.in', 'MegaSure', 'megasure.in', 'Oikonomia-Fintech-India-Private-Limited/megasure.in', 'https://megasure.in/health', 'fintech', 'Oikonomia Fintech', NULL, 'active', 41),
  ('msmeexchange.com', 'MSME Exchange', 'msmeexchange.com', 'Oikonomia-Fintech-India-Private-Limited/msmeexchange.com', 'https://msmeexchange.com/health', 'fintech', 'Oikonomia Fintech', NULL, 'active', 42),
  ('oikonomia.in', 'Oikonomia', 'oikonomia.in', 'Oikonomia-Fintech-India-Private-Limited/oikonomia.in', 'https://oikonomia.in/', 'fintech', 'Oikonomia Fintech', NULL, 'active', 43),
  ('biz2pilot.com', 'Biz2Pilot', 'biz2pilot.com', 'Oikonomia-Fintech-India-Private-Limited/biz2pilot.com', 'https://biz2pilot.com/', 'fintech', 'Oikonomia Fintech', NULL, 'active', 44),
  ('amrutsaiplaza.com', 'Amrut Sai Plaza', 'amrutsaiplaza.com', 'SnxwFairies-Public-Innovations/amrutsaiplaza.com', 'https://amrutsaiplaza.com/', 'community', 'SnxwFairies Public', NULL, 'active', 50),
  ('biz2khandelwal.com', 'Biz2Khandelwal', 'biz2khandelwal.com', 'SnxwFairies-Public-Innovations/biz2khandelwal.com', 'https://biz2khandelwal.com/', 'community', 'SnxwFairies Public', NULL, 'active', 51),
  ('khandelwalmahilamandal.com', 'Khandelwal Mahila Mandal', 'khandelwalmahilamandal.com', 'SnxwFairies-Public-Innovations/khandelwalmahilamandal.com', 'https://khandelwalmahilamandal.com/', 'community', 'SnxwFairies Public', NULL, 'active', 52),
  ('hexatechpl.com', 'HexaTech eSecurity', 'hexatechpl.com', 'HexaTech-eSecurity-Solutions/hexatechpl.com', 'https://hexatechpl.com/', 'security', 'HexaTech eSecurity', NULL, 'active', 60);

CREATE VIEW IF NOT EXISTS v_enterprise_master AS
SELECT
  c.slug,
  c.name,
  c.domain,
  c.repo,
  c.health_url,
  c.category,
  c.entity_group,
  c.owner,
  c.status,
  c.neon_project_id,
  c.display_order,
  COALESCE(h.uptime_status, 'unknown') AS uptime_status,
  h.http_status,
  h.latency_ms,
  h.neon_db_size_mb,
  COALESCE(h.ci_status, 'unknown') AS ci_status,
  COALESCE(h.open_prs, 0) AS open_prs,
  h.last_deploy_at,
  h.last_deploy_sha,
  COALESCE(h.active_alerts, 0) AS active_alerts,
  COALESCE(h.alert_summary, '') AS alert_summary,
  h.checked_at AS health_checked_at,
  COALESCE(w.total_work_items, 0) AS total_work_items,
  COALESCE(w.open_work_items, 0) AS open_work_items,
  COALESCE(w.blocked_work_items, 0) AS blocked_work_items,
  COALESCE(w.e2e_failing_items, 0) AS e2e_failing_items,
  COALESCE(w.done_work_items, 0) AS done_work_items,
  w.latest_work_updated_at,
  COALESCE(f.total_facts_decisions, 0) AS total_facts_decisions,
  COALESCE(f.open_questions_count, 0) AS open_questions_count,
  COALESCE(f.owner_approvals_count, 0) AS owner_approvals_count,
  k.period AS kpi_period,
  COALESCE(k.active_tenants, 0) AS active_tenants,
  COALESCE(k.active_users, 0) AS active_users,
  COALESCE(k.mrr_inr, 0) AS mrr_inr,
  COALESCE(k.revenue_inr, 0) AS revenue_inr,
  COALESCE(k.db_cost_savings_inr, 0) AS db_cost_savings_inr,
  COALESCE(k.infra_cost_inr, 0) AS infra_cost_inr,
  k.updated_at AS kpi_updated_at
FROM enterprise_companies c
LEFT JOIN company_health_snapshots h
  ON h.id = (
    SELECT h2.id
      FROM company_health_snapshots h2
     WHERE h2.company_slug = c.slug
     ORDER BY h2.checked_at DESC, h2.created_at DESC, h2.rowid DESC
     LIMIT 1
  )
LEFT JOIN (
  SELECT
    company_slug,
    COUNT(*) AS total_work_items,
    SUM(CASE WHEN status IN ('todo', 'in_progress', 'blocked', 'review') THEN 1 ELSE 0 END) AS open_work_items,
    SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_work_items,
    SUM(CASE WHEN e2e_status = 'fail' THEN 1 ELSE 0 END) AS e2e_failing_items,
    SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done_work_items,
    MAX(updated_at) AS latest_work_updated_at
  FROM company_work_items
  GROUP BY company_slug
) w ON w.company_slug = c.slug
LEFT JOIN (
  SELECT
    company_slug,
    COUNT(*) AS total_facts_decisions,
    SUM(CASE WHEN kind = 'open_question' AND status IN ('active', 'pending_owner') THEN 1 ELSE 0 END) AS open_questions_count,
    SUM(CASE WHEN kind = 'owner_approval' AND status = 'approved' THEN 1 ELSE 0 END) AS owner_approvals_count
  FROM company_facts_decisions
  GROUP BY company_slug
) f ON f.company_slug = c.slug
LEFT JOIN company_kpis k
  ON k.id = (
    SELECT k2.id
      FROM company_kpis k2
     WHERE k2.company_slug = c.slug
     ORDER BY k2.updated_at DESC, k2.rowid DESC
     LIMIT 1
  );
