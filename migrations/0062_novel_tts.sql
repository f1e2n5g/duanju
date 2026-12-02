-- 小说 AI 朗读（站主 2026-11-27）：阿里云百炼 CosyVoice（cosyvoice-v3-flash）按章合成，音频存 R2，同一章同一音色只合成一次。
-- 分段合成：每段结果先存 R2 分片，全部完成后合并为整章 MP3；章节正文改动（text_hash 变化）后需重新生成。
-- billed_chars：阿里云计费字符数（汉字算 2 个），用于每日预算控制。
CREATE TABLE novel_chapter_audio (
  chapter_id    TEXT NOT NULL,
  voice         TEXT NOT NULL,
  text_hash     TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('generating','ready','failed')),
  parts_total   INTEGER NOT NULL DEFAULT 0,
  parts_done    INTEGER NOT NULL DEFAULT 0,
  storage_key   TEXT,
  size_bytes    INTEGER,
  duration_ms   INTEGER,
  billed_chars  INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  lease_until   INTEGER NOT NULL DEFAULT 0,
  requested_by  TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (chapter_id, voice)
);
-- 每次调用记账（每日预算按北京日期汇总）
CREATE TABLE tts_usage (
  id            TEXT PRIMARY KEY,
  chapter_id    TEXT NOT NULL,
  voice         TEXT NOT NULL,
  part_no       INTEGER NOT NULL,
  billed_chars  INTEGER NOT NULL,
  business_date TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX tts_usage_date ON tts_usage(business_date);
CREATE TABLE site_settings_new (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement',
                'submissions.enabled','submissions.min_checkin_streak','submissions.min_completed_episodes',
                'submissions.min_watch_minutes','kpi.weights','kpi.tiers','playback.shortcut_guard',
                'limits.comment_interval_seconds','limits.comment_per_hour','limits.comment_per_day',
                'limits.submission_lv2','limits.submission_lv3','limits.submission_lv4','limits.submission_lv5','limits.submission_lv6','limits.submission_per_day','limits.fan_upload_per_hour','limits.fan_upload_per_day',
                'limits.new_account_wait_minutes',
                'community.comment_require_email','submissions.require_email',
                'community.posts_enabled','community.post_review_mode','community.post_require_email',
                'limits.post_per_day',
                'security.admin_mfa_required',
                'security.owner_email_reset_disabled',
                'limits.max_active_uploads',
                'rewards.enabled','points.fanwork_publish_reward','points.fanwork_reward_daily_max',
                'seo.indexing_enabled','seo.ai_crawlers','seo.google_verification',
                'seo.baidu_verification','seo.site_description',
                'auth.login_google','auth.login_x','auth.login_facebook','auth.login_line','auth.login_discord',
                'auth.oauth_signup','profile.douyin_enabled',
                'profile.avatar_upload_enabled',
                'novels.enabled','novels.fan_publish_enabled','novels.review_mode',
                'novels.require_email','limits.novel_per_day',
                'points.post_reward','points.post_reward_daily_max',
                'points.comment_reward','points.comment_reward_daily_max',
                'points.like_received_reward','points.like_received_daily_cap','submissions.review_email',
                'points.novel_read_reward','points.novel_read_chapters',
                'points.novel_comment_reward','points.novel_comment_daily_max',
                'points.novel_chapter_reward','points.novel_chapter_daily_max','points.novel_chapter_min_chars',
                'invite.member_codes_enabled','invite.member_registration_monthly_max',
                'points.invite_inviter_reward','points.invite_invitee_reward','points.invite_monthly_max',
                'ai.continue_enabled','ai.continue_model','ai.continue_short_cost','ai.continue_long_cost',
                'ai.continue_daily_max','ai.continue_first_free','ai.continue_daily_budget_cents',
                'tip.enabled','tip.account_name','tip.message','tip.article_url',
                'tip.show_watch','tip.show_home','tip.show_me','tip.qr',
                'weekly.enabled','weekly.size','weekly.min_views','weekly.max_per_author',
                'weekly.reward_rank1','weekly.reward_rank2_3','weekly.reward_rank4_10','weekly.reward_rank11_plus',
                'weekly.posts_enabled','weekly.post_size','weekly.post_min_engaged','weekly.post_max_per_author',
                'weekly.post_exclude_staff',
                'weekly.post_reward_rank1','weekly.post_reward_rank2_3','weekly.post_reward_rank4_10','weekly.post_reward_rank11_plus',
                'tts.enabled','tts.voice','tts.reader_generate','tts.daily_char_budget')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings(key,value_json,updated_at) VALUES
  ('tts.enabled','true',0),
  ('tts.voice','"longxiu_v3"',0),
  ('tts.reader_generate','false',0),
  ('tts.daily_char_budget','300000',0);
