ALTER TABLE cards ADD COLUMN snoozed_until TEXT;
CREATE INDEX idx_cards_snoozed ON cards(status, snoozed_until);

CREATE TABLE card_dependencies (
  blocker_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  created_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX idx_card_deps_blocked ON card_dependencies(blocked_id);
CREATE INDEX idx_card_deps_blocker ON card_dependencies(blocker_id);
