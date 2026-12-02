-- 0031 评论 / 贴吧 @提及（公开时发站内通知）＋ 贴吧发帖、回帖、被点赞积分奖励（站主 2026-11-23 要求）
-- 积分沿用既有流水类型 activity_reward，来源键以 tieba: 开头区分（不重建 points_ledger：商城兑换表有外键指向它）

-- ── @提及：评论或帖子公开时，按这张表给被提及的会员发通知（每条内容每人一次） ──
CREATE TABLE mentions (
  source_type  TEXT NOT NULL CHECK (source_type IN ('comment','post')),
  source_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users(id),
  identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (source_type, source_id, user_id)
);
CREATE INDEX mentions_user ON mentions(user_id, created_at);

-- ── 站点设置：贴吧互动积分规则（保留 0029 的全部既有设置键） ──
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
                'points.like_received_reward','points.like_received_daily_cap')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT OR IGNORE INTO site_settings (key, value_json, updated_at) VALUES
  ('points.post_reward', '5', 0),
  ('points.post_reward_daily_max', '3', 0),
  ('points.comment_reward', '1', 0),
  ('points.comment_reward_daily_max', '5', 0),
  ('points.like_received_reward', '1', 0),
  ('points.like_received_daily_cap', '20', 0);

-- ── 贴吧帖子、粉丝二创可由后台彻底删除：二创数据奖励记录与审核记录一样，只在删除批次（purge_guard）期间允许删除 ──
DROP TRIGGER IF EXISTS kpi_awards_no_delete;
CREATE TRIGGER kpi_awards_no_delete BEFORE DELETE ON kpi_awards
  WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
