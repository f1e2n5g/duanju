-- 0017 社区改为贴吧（站主 2026-11-20 要求）：帖子可附图片、音频；视频统一放在二创区。
-- 附件先上传（status='pending'，只有上传者看得到），发帖时挂到帖子上（'attached'），
-- 可见范围跟随帖子；24 小时内没有发帖的附件由定时任务删除。
CREATE TABLE post_media (
  id                TEXT PRIMARY KEY,
  uploader_user_id  TEXT NOT NULL REFERENCES users(id),
  content_id        TEXT REFERENCES contents(id),
  kind              TEXT NOT NULL CHECK (kind IN ('image','audio')),
  mime              TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
  width             INTEGER,
  height            INTEGER,
  duration_ms       INTEGER,
  original_name     TEXT NOT NULL DEFAULT '' CHECK (length(original_name) <= 200),
  storage_key       TEXT NOT NULL UNIQUE,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','attached')),
  created_at        INTEGER NOT NULL,
  attached_at       INTEGER,
  CHECK ((status = 'pending' AND content_id IS NULL) OR (status = 'attached' AND content_id IS NOT NULL))
);
CREATE INDEX post_media_content ON post_media(content_id, sort_order);
CREATE INDEX post_media_pending ON post_media(status, created_at);
CREATE INDEX post_media_uploader ON post_media(uploader_user_id, created_at);
