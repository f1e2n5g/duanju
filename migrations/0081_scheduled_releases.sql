-- 0081 后台代发与排程发布（站主 2026-11-30 要求）
--   贴图包（积分商城商品）、播客、小说：后台可代会员发布，或手填外部作者名称；
--   可设定发布时间，到点自动上架，并可选：发分享卡片到官方群、给全体会员发站内通知。

-- 播客：外部作者名称（空 = 显示会员本人昵称）
ALTER TABLE podcasts ADD COLUMN author_name_override TEXT NOT NULL DEFAULT '' CHECK (length(author_name_override) <= 40);

-- 贴图包 / 商城商品：作者署名（可绑会员主页，也可只写名称）
ALTER TABLE rewards ADD COLUMN creator_identity_id TEXT REFERENCES public_identities(id);
ALTER TABLE rewards ADD COLUMN creator_name TEXT NOT NULL DEFAULT '' CHECK (length(creator_name) <= 40);

-- 排程发布：每个作品同时只有一笔待执行
CREATE TABLE scheduled_releases (
  id            TEXT PRIMARY KEY,
  target_type   TEXT NOT NULL CHECK (target_type IN ('novel','podcast','reward')),
  target_id     TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  publish_at    INTEGER NOT NULL,
  push_group    INTEGER NOT NULL DEFAULT 1 CHECK (push_group IN (0,1)),
  notify_all    INTEGER NOT NULL DEFAULT 0 CHECK (notify_all IN (0,1)),
  notify_title  TEXT NOT NULL DEFAULT '' CHECK (length(notify_title) <= 60),
  notify_body   TEXT NOT NULL DEFAULT '' CHECK (length(notify_body) <= 200),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','canceled','failed')),
  result_json   TEXT,
  error         TEXT,
  created_by    TEXT REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  done_at       INTEGER
);
CREATE INDEX scheduled_releases_due ON scheduled_releases(status, publish_at);
CREATE UNIQUE INDEX scheduled_releases_one_pending ON scheduled_releases(target_type, target_id) WHERE status IN ('pending','running');
