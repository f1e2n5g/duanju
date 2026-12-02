-- 二创投稿规范 fan-terms-2026-12（站主 2026-11-27）
-- 1) 投稿资料：素材出处集数、剧透到第几集、警告标签（送审后冻结，与其他资料字段一致）
ALTER TABLE content_revisions ADD COLUMN source_episodes TEXT CHECK (source_episodes IS NULL OR (json_valid(source_episodes) AND json_type(source_episodes) = 'array'));
ALTER TABLE content_revisions ADD COLUMN spoiler_upto INTEGER CHECK (spoiler_upto IS NULL OR spoiler_upto > 0);
-- NULL = 尚未填写；'[]' = 作者确认无需警告
ALTER TABLE content_revisions ADD COLUMN warning_tags TEXT CHECK (warning_tags IS NULL OR (json_valid(warning_tags) AND json_type(warning_tags) = 'array'));
CREATE TRIGGER revisions_fan_meta_frozen BEFORE UPDATE OF source_episodes, spoiler_upto, warning_tags ON content_revisions
WHEN OLD.review_status != 'draft'
BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

-- 2) 违规记录：第一次警告；第二次起禁止投稿 3 天；红线永久禁止投稿
-- content_id 不设外键：作品被彻底删除后仍保留违规记录（标题另存快照）
CREATE TABLE fan_violations (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id),
  content_id     TEXT,
  content_title  TEXT CHECK (content_title IS NULL OR length(content_title) <= 60),
  report_id      TEXT,
  category       TEXT NOT NULL CHECK (category IN ('sexual','minor','real_person','violence','illegal','footage','early_access','leak','character_abuse','mislabel','plagiarism','commercial','other')),
  redline        INTEGER NOT NULL CHECK (redline IN (0, 1)),
  penalty        TEXT NOT NULL CHECK (penalty IN ('warning','suspend','permanent')),
  ban_until      INTEGER CHECK ((penalty = 'suspend') = (ban_until IS NOT NULL)),
  reason         TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  took_down      INTEGER NOT NULL DEFAULT 0 CHECK (took_down IN (0, 1)),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_by     TEXT NOT NULL REFERENCES users(id),
  created_at     INTEGER NOT NULL,
  revoked_by     TEXT REFERENCES users(id),
  revoked_at     INTEGER,
  revoke_reason  TEXT CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 500)
);
CREATE INDEX fan_violations_user ON fan_violations(user_id, status, created_at);
CREATE INDEX fan_violations_created ON fan_violations(created_at);

-- 3) 申诉：每条违规只能申诉一次；管理员 7 天内回复
CREATE TABLE fan_appeals (
  id            TEXT PRIMARY KEY,
  violation_id  TEXT NOT NULL UNIQUE REFERENCES fan_violations(id),
  user_id       TEXT NOT NULL REFERENCES users(id),
  body_text     TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 1000),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','upheld','overturned')),
  reply         TEXT CHECK (reply IS NULL OR length(reply) <= 500),
  handled_by    TEXT REFERENCES users(id),
  handled_at    INTEGER,
  due_at        INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX fan_appeals_status ON fan_appeals(status, due_at);
