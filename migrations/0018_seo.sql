-- 0018 搜索引擎收录（站主 2026-11-21 决定：开放首页、作品列表、作品页、单集观看页收录；AI 爬虫全部放行）
--   seo.indexing_enabled：总开关；关闭或「公开观看」关闭时 robots.txt 全站 Disallow，页面一律 noindex
--   seo.ai_crawlers：allow_all（全部放行）/ allow_search_only（只放 AI 搜索引用，挡训练抓取）/ block_all
--   seo.google_verification / seo.baidu_verification：站长平台 HTML 标签验证码（只放首页 <meta>）
--   seo.site_description：首页与通用页面的 description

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
                'delivery.cdn_test_episodes','delivery.cdn_test_users',
                'seo.indexing_enabled','seo.ai_crawlers','seo.google_verification',
                'seo.baidu_verification','seo.site_description')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('seo.indexing_enabled', 'true', 0),
  ('seo.ai_crawlers', '"allow_all"', 0),
  ('seo.google_verification', '""', 0),
  ('seo.baidu_verification', '""', 0),
  ('seo.site_description', '"武凯凯武主群官方短剧平台：在线观看全部作品与最新剧集。"', 0);
