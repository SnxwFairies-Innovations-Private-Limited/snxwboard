ALTER TABLE identities ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ops_events ADD COLUMN resolves TEXT;
CREATE INDEX idx_ops_events_resolves ON ops_events(workspace_id, seq, resolves) WHERE resolves IS NOT NULL;
UPDATE ops_events
   SET resolves = trim(json_extract(payload, '$.resolves'))
 WHERE resolves IS NULL
   AND json_valid(payload)
   AND json_type(payload, '$.resolves') = 'text'
   AND length(trim(json_extract(payload, '$.resolves'))) > 0;
ALTER TABLE workspace_daily_quotas ADD COLUMN write_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspace_daily_quotas ADD COLUMN write_bytes INTEGER NOT NULL DEFAULT 0;
