-- 0015 影片加速分发（站主 2026-11-20 要求：官方影片放腾讯云香港 COS + CDN，内地观众走腾讯，海外仍走 R2）
--   网页、登录、权限与播放清单仍由 Cloudflare Worker 提供；只有 HLS 分片从 CDN 下载（分片本身是 AES-128 加密，密钥仍经 Worker 下发）。
--   默认关闭；腾讯云密钥与 CDN 网域配置好、影片同步完成后，由站主在后台设置里打开。

-- ── 站点设置：增加加速分发开关与适用地区（固定键白名单，需重建，保留全部数据） ──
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
                'limits.post_per_day',
                'security.admin_mfa_required',
                'limits.max_active_uploads',
                'rewards.enabled','points.fanwork_publish_reward','points.fanwork_reward_daily_max',
                'delivery.cdn_enabled','delivery.cdn_countries')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('delivery.cdn_enabled', 'false', 0),
  ('delivery.cdn_countries', '"CN"', 0);

-- ── 媒体版本同步到 CDN 源站（COS）的进度 ──
--   只同步官方内容的 HLS 分片；按 relative_path 顺序上传，cursor 记录最后一个已上传的分片，中断后从断点继续。
CREATE TABLE media_cdn_sync (
  media_version_id  TEXT PRIMARY KEY REFERENCES media_versions(id),
  status            TEXT NOT NULL CHECK (status IN ('pending','syncing','ready','failed')),
  objects_total     INTEGER NOT NULL DEFAULT 0,
  objects_done      INTEGER NOT NULL DEFAULT 0,
  bytes_done        INTEGER NOT NULL DEFAULT 0,
  cursor            TEXT NOT NULL DEFAULT '',
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  ready_at          INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX media_cdn_sync_status ON media_cdn_sync (status, updated_at);
