-- 0016 影片加速小范围测试（站主 2026-11-20 要求：先只让核心群组几个人测试第 4 集走腾讯云，避免流量费用）
--   delivery.cdn_test_episodes：只对这些集数生效（集数 ID，逗号分隔；空 = 不限集数）
--   delivery.cdn_test_users：只对这些会员生效（登录名，逗号分隔；空 = 按地区）；名单内会员不看地区
--   两项都留空时行为与 0015 相同。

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
                'delivery.cdn_enabled','delivery.cdn_countries',
                'delivery.cdn_test_episodes','delivery.cdn_test_users')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('delivery.cdn_test_episodes', '""', 0),
  ('delivery.cdn_test_users', '""', 0);
