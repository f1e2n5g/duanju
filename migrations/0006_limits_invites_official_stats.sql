-- 0006 频率限制设置、邀请码 / 邀请链接注册、官方作品观看时长统计
-- 站点设置因固定键白名单扩展需重建（保留全部数据）。

-- ── 站点设置：新增频率限制键（重建） ──────────────────────────────
CREATE TABLE site_settings_new (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement',
                'submissions.enabled','submissions.min_checkin_streak','submissions.min_completed_episodes',
                'submissions.min_watch_minutes','kpi.weights','kpi.tiers','playback.shortcut_guard',
                'limits.comment_interval_seconds','limits.comment_per_hour','limits.comment_per_day',
                'limits.submission_per_day','limits.fan_upload_per_hour','limits.fan_upload_per_day',
                'limits.new_account_wait_minutes')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('limits.comment_interval_seconds', '10', 0),
  ('limits.comment_per_hour', '30', 0),
  ('limits.comment_per_day', '100', 0),
  ('limits.submission_per_day', '3', 0),
  ('limits.fan_upload_per_hour', '10', 0),
  ('limits.fan_upload_per_day', '20', 0),
  ('limits.new_account_wait_minutes', '0', 0);

-- ── 注册邀请：邀请码（code）与邀请链接（link），均有使用次数上限 ──────────
CREATE TABLE registration_invites (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('code','link')),
  code        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 8 AND 64),
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 100),
  max_uses    INTEGER NOT NULL CHECK (max_uses BETWEEN 1 AND 100000),
  used_count  INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
  expires_at  INTEGER,
  revoked_at  INTEGER,
  revoked_by  TEXT REFERENCES users(id),
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL
);
CREATE INDEX registration_invites_list ON registration_invites(kind, created_at);

CREATE TABLE registration_invite_uses (
  invite_id  TEXT NOT NULL REFERENCES registration_invites(id),
  user_id    TEXT NOT NULL UNIQUE REFERENCES users(id),
  used_at    INTEGER NOT NULL,
  PRIMARY KEY (invite_id, user_id)
);

-- ── 官方作品数据：按内容、按业务日累计观看时长（秒） ──────────────────
CREATE TABLE content_watch_daily (
  content_id     TEXT NOT NULL REFERENCES contents(id),
  business_date  TEXT NOT NULL,
  watch_seconds  INTEGER NOT NULL DEFAULT 0 CHECK (watch_seconds >= 0),
  PRIMARY KEY (content_id, business_date)
);
CREATE INDEX content_event_marks_date ON content_event_marks(business_date, event);
CREATE INDEX watch_completions_content ON watch_completions(content_id, completed_at);
CREATE INDEX comments_user ON comments(user_id, created_at);
