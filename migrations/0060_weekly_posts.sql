-- 每周必看加「贴吧热帖榜」（站主 2026-11-27）：贴吧帖子与二创分开排名，同一期一起结算公布。
-- 帖子没有观看记录，按统计区间内的互动人数排名：点赞或发表（已公开）评论的不同会员，作者本人不计。
-- track：fan_work = 二创观看榜（原有）；post = 贴吧热帖榜。贴吧榜的 views 存互动人数、comments 存期内评论数。
ALTER TABLE weekly_issue_items ADD COLUMN track TEXT NOT NULL DEFAULT 'fan_work' CHECK (track IN ('fan_work','post'));
ALTER TABLE weekly_issue_items ADD COLUMN comments INTEGER NOT NULL DEFAULT 0 CHECK (comments >= 0);
CREATE INDEX weekly_issue_items_track ON weekly_issue_items(issue_id, track, rank);
-- 贴吧榜结算时间；NULL = 这一期还没结算贴吧榜（功能上线前已公布的期可在后台补结算）
ALTER TABLE weekly_issues ADD COLUMN post_settled_at INTEGER;
ALTER TABLE weekly_issues ADD COLUMN post_item_count INTEGER NOT NULL DEFAULT 0;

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
                'weekly.post_reward_rank1','weekly.post_reward_rank2_3','weekly.post_reward_rank4_10','weekly.post_reward_rank11_plus')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings(key,value_json,updated_at) VALUES
  ('weekly.posts_enabled','true',0),
  ('weekly.post_size','10',0),
  ('weekly.post_min_engaged','3',0),
  ('weekly.post_max_per_author','2',0),
  ('weekly.post_exclude_staff','false',0),
  ('weekly.post_reward_rank1','100',0),
  ('weekly.post_reward_rank2_3','60',0),
  ('weekly.post_reward_rank4_10','30',0),
  ('weekly.post_reward_rank11_plus','10',0);
