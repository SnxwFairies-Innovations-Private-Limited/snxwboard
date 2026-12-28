ALTER TABLE notes ADD COLUMN slug TEXT;
ALTER TABLE notes ADD COLUMN category TEXT NOT NULL DEFAULT 'general';
ALTER TABLE notes ADD COLUMN source_agent TEXT;
CREATE UNIQUE INDEX idx_notes_slug ON notes(slug) WHERE slug IS NOT NULL;
CREATE INDEX idx_notes_category ON notes(category, updated_at);
