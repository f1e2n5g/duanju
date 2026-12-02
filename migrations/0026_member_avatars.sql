-- 0026 会员自定义头像（站主 2026-11-21 要求）
--   public_identities.avatar_asset_id 取值：NULL = 昵称首字；'tpl:<模板键>' = 官方表情模板；'av_…' = 会员上传（本表）。
--   上传图由前端裁剪成正方形并重新编码（去掉 EXIF），服务端只收 PNG / JPEG / WebP、正方形、边长 64–512、≤ 300 KB。
--   新设置 profile.avatar_upload_enabled（默认开）：关闭后会员只能选模板，已上传的头像照常显示。
--   站点设置因固定键白名单扩展需重建（保留全部数据）。

CREATE TABLE member_avatars (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  storage_key  TEXT NOT NULL,
  mime         TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
  size_bytes   INTEGER NOT NULL,
  width        INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX member_avatars_user ON member_avatars(user_id, created_at);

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
                'auth.oauth_signup','profile.douyin_enabled',
                'profile.avatar_upload_enabled')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES ('profile.avatar_upload_enabled', 'true', 0);
