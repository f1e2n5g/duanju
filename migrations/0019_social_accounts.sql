-- 0019 第三方登录与抖音主页绑定（站主 2026-11-21 决定）
--   oauth_accounts：会员绑定的第三方登录账号（Google / X / Facebook / LINE / Discord），一个第三方账号只能绑定一个会员
--   oauth_states：登录 / 绑定流程的一次性 state（只存哈希，10 分钟有效），同时绑定浏览器 Cookie，防止登录 CSRF
--   social_links：会员个人页展示的抖音主页（验证码放进抖音签名 → 申请认证 → 工作人员人工核对）
--   content_revisions.external_url：二创附带的抖音影片链接（随版本送审；送审后不可改）
--   设置：auth.login_*（每家第三方登录开关，需同时配置密钥才生效）、auth.oauth_signup、profile.douyin_enabled
--   第三方注册的账号没有密码：password_hash 存不可验证的占位值 '!oauth'，可在账号设置里补设密码

CREATE TABLE oauth_accounts (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider          TEXT NOT NULL CHECK (provider IN ('google','x','facebook','line','discord')),
  provider_user_id  TEXT NOT NULL CHECK (length(provider_user_id) BETWEEN 1 AND 128),
  display_name      TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 60),
  created_at        INTEGER NOT NULL,
  last_login_at     INTEGER,
  UNIQUE (provider, provider_user_id),
  UNIQUE (user_id, provider)
);

CREATE TABLE oauth_states (
  id             TEXT PRIMARY KEY,
  state_hash     TEXT NOT NULL UNIQUE,
  provider       TEXT NOT NULL CHECK (provider IN ('google','x','facebook','line','discord')),
  purpose        TEXT NOT NULL CHECK (purpose IN ('login','link')),
  user_id        TEXT REFERENCES users(id),
  code_verifier  TEXT NOT NULL,
  return_to      TEXT NOT NULL DEFAULT '/me' CHECK (length(return_to) <= 200),
  expires_at     INTEGER NOT NULL,
  consumed_at    INTEGER,
  created_at     INTEGER NOT NULL,
  CHECK ((purpose = 'link') = (user_id IS NOT NULL))
);
CREATE INDEX oauth_states_expiry ON oauth_states(expires_at);

CREATE TABLE social_links (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  platform      TEXT NOT NULL CHECK (platform IN ('douyin')),
  url           TEXT NOT NULL CHECK (url LIKE 'https://%' AND length(url) <= 200),
  handle        TEXT NOT NULL DEFAULT '' CHECK (length(handle) <= 40),
  verify_code   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','pending','verified','rejected')),
  review_note   TEXT CHECK (review_note IS NULL OR length(review_note) <= 200),
  reviewed_by   TEXT REFERENCES users(id),
  reviewed_at   INTEGER,
  requested_at  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (user_id, platform)
);
CREATE INDEX social_links_pending ON social_links(status, requested_at);

ALTER TABLE content_revisions ADD COLUMN external_url TEXT CHECK (external_url IS NULL OR (external_url LIKE 'https://%' AND length(external_url) <= 200));
CREATE TRIGGER revisions_external_url_frozen BEFORE UPDATE OF external_url ON content_revisions
  WHEN OLD.review_status != 'draft'
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

-- 设置表：加入新键（与 0018 相同方式重建 CHECK 约束）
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
                'seo.baidu_verification','seo.site_description',
                'auth.login_google','auth.login_x','auth.login_facebook','auth.login_line','auth.login_discord',
                'auth.oauth_signup','profile.douyin_enabled')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('auth.login_google', 'true', 0),
  ('auth.login_x', 'true', 0),
  ('auth.login_facebook', 'true', 0),
  ('auth.login_line', 'true', 0),
  ('auth.login_discord', 'true', 0),
  ('auth.oauth_signup', 'true', 0),
  ('profile.douyin_enabled', 'true', 0);
