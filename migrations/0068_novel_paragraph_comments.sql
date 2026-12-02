ALTER TABLE novel_comments ADD COLUMN paragraph_index INTEGER CHECK (paragraph_index IS NULL OR paragraph_index >= 0);
CREATE INDEX novel_comments_paragraph ON novel_comments(novel_id, chapter_no, paragraph_index, status, created_at);
