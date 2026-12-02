-- 播客：后台统一管理 + 积分奖励 + 并入每周必看「播客热播榜」（站主 2026-11-29）
-- 热播榜不限主题，按统计期内收听人次排名（同一听众每天每期 1 次，作者本人不计）。
ALTER TABLE weekly_issues ADD COLUMN podcast_settled_at INTEGER;
ALTER TABLE weekly_issues ADD COLUMN podcast_item_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE weekly_podcast_items (
  issue_id        TEXT NOT NULL REFERENCES weekly_issues(id),
  podcast_id      TEXT NOT NULL,
  rank            INTEGER NOT NULL CHECK (rank >= 1),
  author_user_id  TEXT NOT NULL,
  title           TEXT NOT NULL,
  author_name     TEXT NOT NULL,
  plays           INTEGER NOT NULL CHECK (plays >= 0),
  points          INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  PRIMARY KEY (issue_id, podcast_id)
);
CREATE INDEX weekly_podcast_items_rank ON weekly_podcast_items(issue_id, rank);
CREATE INDEX podcast_plays_created ON podcast_plays(created_at, podcast_id);
-- 后台管理：下架原因
ALTER TABLE podcasts ADD COLUMN hidden_reason TEXT;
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
                'weekly.podcast_reward_rank1','weekly.podcast_reward_rank2_3','weekly.podcast_reward_rank4_10','weekly.podcast_reward_rank11_plus')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT OR IGNORE INTO site_settings(key,value_json,updated_at) VALUES
  ('podcasts.publish_enabled','true',0),
  ('points.podcast_publish_reward','10',0),
  ('points.podcast_reward_daily_max','1',0),
  ('weekly.podcasts_enabled','true',0),
  ('weekly.podcast_size','10',0),
  ('weekly.podcast_min_plays','3',0),
  ('weekly.podcast_max_per_author','2',0),
  ('weekly.podcast_exclude_staff','false',0),
  ('weekly.podcast_reward_rank1','100',0),
  ('weekly.podcast_reward_rank2_3','60',0),
  ('weekly.podcast_reward_rank4_10','30',0),
  ('weekly.podcast_reward_rank11_plus','10',0);