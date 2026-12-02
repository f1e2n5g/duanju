-- AI 续写对话化（站主 2026-11-26）：同一段续写可以多轮往下写，对话记录保存，可随时回来接着写
CREATE TABLE ai_threads (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  novel_id      TEXT NOT NULL REFERENCES novels(id),
  chapter_id    TEXT NOT NULL REFERENCES novel_chapters(id),
  chapter_no    INTEGER NOT NULL,
  title         TEXT NOT NULL DEFAULT '' CHECK (length(title) <= 60),
  turn_count    INTEGER NOT NULL DEFAULT 0,
  total_chars   INTEGER NOT NULL DEFAULT 0,
  last_preview  TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);
CREATE INDEX ai_threads_user ON ai_threads(user_id, deleted_at, updated_at);
CREATE INDEX ai_threads_user_novel ON ai_threads(user_id, novel_id, updated_at);

ALTER TABLE ai_continuations ADD COLUMN thread_id TEXT REFERENCES ai_threads(id);
-- 被“重写”替换掉的旧版本（保留记录，不再出现在对话里，也不进入后续上下文）
ALTER TABLE ai_continuations ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0,1));
CREATE INDEX ai_continuations_thread ON ai_continuations(thread_id, created_at);

-- 旧记录补成对话：每条非重写的续写各成一段对话，重写归入原对话
INSERT INTO ai_threads (id, user_id, novel_id, chapter_id, chapter_no, title, turn_count, total_chars, last_preview, created_at, updated_at)
  SELECT 'ait_' || substr(a.id, 5), a.user_id, a.novel_id, a.chapter_id, a.chapter_no,
         substr('《' || n.title || '》第 ' || a.chapter_no || ' 章之后', 1, 60), 1, a.output_chars, substr(a.output_text, 1, 80), a.created_at, COALESCE(a.finished_at, a.created_at)
  FROM ai_continuations a JOIN novels n ON n.id = a.novel_id WHERE a.parent_id IS NULL;
UPDATE ai_continuations SET thread_id = 'ait_' || substr(id, 5) WHERE parent_id IS NULL;
UPDATE ai_continuations SET thread_id = (SELECT p.thread_id FROM ai_continuations p WHERE p.id = ai_continuations.parent_id) WHERE parent_id IS NOT NULL;
UPDATE ai_continuations SET superseded = 1 WHERE parent_id IS NULL AND status != 'failed' AND EXISTS (SELECT 1 FROM ai_continuations r WHERE r.parent_id = ai_continuations.id AND r.status IN ('done','stopped'));
