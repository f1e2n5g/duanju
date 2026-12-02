-- 0022 移除影片加速（站主 2026-11-21 要求：腾讯云 COS 加速已停用，从站点设置与后台移除）
--   删除 delivery.* 四项设置与 media_cdn_sync 同步进度表；播放一律走 Cloudflare R2。
--   移除前的设置与同步进度已备份到 backups/cdn-removal-20261121/。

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
                'seo.indexing_enabled','seo.ai_crawlers','seo.google_verification',
                'seo.baidu_verification','seo.site_description',
                'auth.login_google','auth.login_x','auth.login_facebook','auth.login_line','auth.login_discord',
                'auth.oauth_signup','profile.douyin_enabled')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings WHERE key NOT LIKE 'delivery.%';
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;

DROP INDEX IF EXISTS media_cdn_sync_status;
DROP TABLE IF EXISTS media_cdn_sync;
