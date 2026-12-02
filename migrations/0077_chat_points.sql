-- 聊天室积分（站主 2026-11-29，依「聊天室 × 积分」提案）：
-- 有效发言 / 被回应 / 晒卡沾欧气 / 黄金时段 / 热度条积分雨 / 贴图连击 / 红包手续费 / 新内容推送到官方群。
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
                'tts.enabled','tts.voice','tts.reader_generate','tts.daily_char_budget',
                'support.enabled','support.guest_allowed','support.notify_email','support.notify_mode',
                'polls.enabled','polls.member_post_polls','polls.vote_reward_daily_max',
                'podcasts.publish_enabled','points.podcast_publish_reward','points.podcast_reward_daily_max',
                'weekly.podcasts_enabled','weekly.podcast_size','weekly.podcast_min_plays','weekly.podcast_max_per_author','weekly.podcast_exclude_staff',
                'weekly.podcast_reward_rank1','weekly.podcast_reward_rank2_3','weekly.podcast_reward_rank4_10','weekly.podcast_reward_rank11_plus',
                'seo.bing_verification','analytics.ga4_id','analytics.baidu_tongji_id','analytics.clarity_id','ads.adsense_client',
                'chatpts.enabled','chatpts.min_chars','chatpts.cooldown_seconds','chatpts.msg_reward','chatpts.msg_daily_max','chatpts.recognized_reward','chatpts.recognized_daily_max','chatpts.pair_daily_max','chatpts.cheer_reward','chatpts.cheer_daily_max','chatpts.showcase_max','chatpts.golden_start_hour','chatpts.golden_end_hour','chatpts.golden_multiplier_pct','chatpts.rain_enabled','chatpts.rain_threshold','chatpts.rain_points','chatpts.rain_count','chatpts.rain_daily_max','chatpts.combo_reward','chatpts.combo_daily_max','chatpts.redpacket_fee_pct','chatpts.feed_enabled')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT OR IGNORE INTO site_settings(key,value_json,updated_at) VALUES
  ('chatpts.cheer_daily_max','5',0),
  ('chatpts.cheer_reward','1',0),
  ('chatpts.combo_daily_max','3',0),
  ('chatpts.combo_reward','2',0),
  ('chatpts.cooldown_seconds','60',0),
  ('chatpts.enabled','true',0),
  ('chatpts.feed_enabled','true',0),
  ('chatpts.golden_end_hour','22',0),
  ('chatpts.golden_multiplier_pct','200',0),
  ('chatpts.golden_start_hour','20',0),
  ('chatpts.min_chars','5',0),
  ('chatpts.msg_daily_max','10',0),
  ('chatpts.msg_reward','1',0),
  ('chatpts.pair_daily_max','2',0),
  ('chatpts.rain_count','10',0),
  ('chatpts.rain_daily_max','3',0),
  ('chatpts.rain_enabled','true',0),
  ('chatpts.rain_points','100',0),
  ('chatpts.rain_threshold','80',0),
  ('chatpts.recognized_daily_max','10',0),
  ('chatpts.recognized_reward','1',0),
  ('chatpts.redpacket_fee_pct','0',0),
  ('chatpts.showcase_max','10',0);

-- 每一笔聊天积分（算每日上限、同一对账号上限、积分雨资格；撤回时据此扣回）
CREATE TABLE chat_point_events (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL CHECK (kind IN ('msg','valid','recognized','cheer','showcase','combo','rain')),
  conv_id     TEXT,
  message_id  TEXT,
  from_user   TEXT,
  points      INTEGER NOT NULL DEFAULT 0,
  day         INTEGER NOT NULL,
  revoked_at  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX chat_point_events_user_day ON chat_point_events(user_id, kind, day);
CREATE INDEX chat_point_events_msg ON chat_point_events(message_id);
CREATE INDEX chat_point_events_conv ON chat_point_events(conv_id, kind, created_at);

-- 积分雨（系统发的红包，不扣任何人积分；只有最近 15 分钟有效发言的人能领）、红包手续费
ALTER TABLE chat_redpackets ADD COLUMN rain INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_redpackets ADD COLUMN fee_points INTEGER NOT NULL DEFAULT 0;
-- 新内容推送进度（官方群）
CREATE TABLE chat_feed_state (id TEXT PRIMARY KEY, last_at INTEGER NOT NULL);