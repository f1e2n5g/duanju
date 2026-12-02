-- 每周必看（站主 2026-11-27）：每周五 17:30（北京时间）按上周五至周四的二创观看人数结算榜单，18:00 公告并给上榜作者发积分
-- 榜单条目保存标题、作者快照，作品被彻底删除后往期榜单仍可查看（content_id / author_user_id 不设外键）
CREATE TABLE weekly_issues (
  id            TEXT PRIMARY KEY,               -- 发布当天（周五）的北京日期 YYYY-MM-DD
  issue_no      INTEGER NOT NULL UNIQUE CHECK (issue_no >= 1),
  period_start  TEXT NOT NULL,                  -- 统计起始业务日（含）
  period_end    TEXT NOT NULL,                  -- 统计结束业务日（含）
  settled_at    INTEGER NOT NULL,
  publish_at    INTEGER NOT NULL,               -- 公告时间（周五 18:00）
  published_at  INTEGER,                        -- 实际公告并发放积分的时间；NULL = 已结算待公告
  item_count    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX weekly_issues_published ON weekly_issues(published_at, issue_no);

CREATE TABLE weekly_issue_items (
  issue_id         TEXT NOT NULL REFERENCES weekly_issues(id),
  content_id       TEXT NOT NULL,
  rank             INTEGER NOT NULL CHECK (rank >= 0),   -- 0 = 已移出榜单
  author_user_id   TEXT NOT NULL,
  title            TEXT NOT NULL,
  author_name      TEXT NOT NULL,
  views            INTEGER NOT NULL CHECK (views >= 0),
  watch_seconds    INTEGER NOT NULL CHECK (watch_seconds >= 0),
  likes            INTEGER NOT NULL CHECK (likes >= 0),
  points           INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  excluded_at      INTEGER,
  excluded_by      TEXT,
  excluded_reason  TEXT,
  PRIMARY KEY (issue_id, content_id)
);
CREATE INDEX weekly_issue_items_rank ON weekly_issue_items(issue_id, rank);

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
                'weekly.reward_rank1','weekly.reward_rank2_3','weekly.reward_rank4_10','weekly.reward_rank11_plus')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings(key,value_json,updated_at) VALUES
  ('weekly.enabled','true',0),
  ('weekly.size','20',0),
  ('weekly.min_views','3',0),
  ('weekly.max_per_author','3',0),
  ('weekly.reward_rank1','200',0),
  ('weekly.reward_rank2_3','120',0),
  ('weekly.reward_rank4_10','60',0),
  ('weekly.reward_rank11_plus','30',0);
