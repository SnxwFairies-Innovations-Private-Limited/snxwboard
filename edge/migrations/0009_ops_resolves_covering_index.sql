DROP INDEX IF EXISTS idx_ops_events_resolves;
CREATE INDEX idx_ops_events_resolves ON ops_events(workspace_id, seq, resolves) WHERE resolves IS NOT NULL;
UPDATE ops_events
   SET resolves = trim(json_extract(payload, '$.resolves'))
 WHERE resolves IS NULL
   AND json_valid(payload)
   AND json_type(payload, '$.resolves') = 'text'
   AND length(trim(json_extract(payload, '$.resolves'))) > 0;
