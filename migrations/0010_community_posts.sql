-- 0010 社区（站主 2026-11-20 要求启用）：官方动态 + 会员讨论帖。
-- 帖子沿用 contents(kind='post') + content_revisions；评论、点赞、举报沿用既有表。
-- 站点设置因固定键白名单扩展需重建（保留全部数据）。

CREATE TABLE site_settings_new (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement',
                'submissions.enabled','submissions.min_checkin_streak','submissions.min_completed_episodes',
                'submissions.min_watch_minutes','kpi.weights','kpi.tiers','playback.shortcut_guard',
                'limits.comment_interval_seconds','limits.comment_per_hour','limits.comment_per_day',
                'limits.submission_per_day','limits.fan_upload_per_hour','limits.fan_upload_per_day',
                'limits.new_account_wait_minutes',
                'community.comment_require_email','submissions.require_email',
                'community.posts_enabled','community.post_review_mode','community.post_require_email',
                'limits.post_per_day')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('community.posts_enabled', 'true', 0),
  ('community.post_review_mode', '"pre_moderation"', 0),
  ('community.post_require_email', 'false', 0),
  ('limits.post_per_day', '3', 0);

-- 帖子置顶（官方动态 / 讨论区各自排序在前）
ALTER TABLE contents ADD COLUMN pinned_at INTEGER;
CREATE INDEX contents_posts ON contents(kind, origin, publication_status, published_at);
