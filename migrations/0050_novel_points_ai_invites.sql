-- 小说积分任务、会员邀请好友、小说 AI 续写（站主 2026-11-26 核准方案 docs/POINTS_AND_AI_CONTINUATION_PLAN.md）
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
                'ai.continue_daily_max','ai.continue_first_free','ai.continue_daily_budget_cents')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings(key,value_json,updated_at) VALUES
  ('points.novel_read_reward','2',0),
  ('points.novel_read_chapters','3',0),
  ('points.novel_comment_reward','1',0),
  ('points.novel_comment_daily_max','3',0),
  ('points.novel_chapter_reward','10',0),
  ('points.novel_chapter_daily_max','2',0),
  ('points.novel_chapter_min_chars','1000',0),
  ('invite.member_codes_enabled','true',0),
  ('invite.member_registration_monthly_max','10',0),
  ('points.invite_inviter_reward','30',0),
  ('points.invite_invitee_reward','10',0),
  ('points.invite_monthly_max','5',0),
  ('ai.continue_enabled','true',0),
  ('ai.continue_model','"deepseek-flash"',0),
  ('ai.continue_short_cost','10',0),
  ('ai.continue_long_cost','18',0),
  ('ai.continue_daily_max','10',0),
  ('ai.continue_first_free','true',0),
  ('ai.continue_daily_budget_cents','0',0);

-- 阅读任务：每人每章第一次打开时间与读完时间（读完 = 打开满 30 秒且滚动到 80%）
CREATE TABLE novel_chapter_reads (
  user_id         TEXT NOT NULL REFERENCES users(id),
  chapter_id      TEXT NOT NULL REFERENCES novel_chapters(id),
  opened_at       INTEGER NOT NULL,
  completed_at    INTEGER,
  completed_date  TEXT,
  PRIMARY KEY (user_id, chapter_id)
);
CREATE INDEX novel_chapter_reads_daily ON novel_chapter_reads(user_id, completed_date);

-- 会员个人邀请码（可当注册邀请码使用，也用于邀请奖励）
CREATE TABLE member_invite_codes (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  code        TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL
);

-- 邀请关系：被邀请人完成邮箱验证后结算奖励
CREATE TABLE member_referrals (
  invitee_user_id  TEXT PRIMARY KEY REFERENCES users(id),
  inviter_user_id  TEXT NOT NULL REFERENCES users(id),
  code             TEXT NOT NULL,
  register_ip      TEXT,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','rewarded','capped','same_ip','inactive')),
  created_at       INTEGER NOT NULL,
  settled_at       INTEGER
);
CREATE INDEX member_referrals_inviter ON member_referrals(inviter_user_id, created_at);

-- 作者可关闭本作品的 AI 续写（默认开启，官方与粉丝作品都一样）
ALTER TABLE novels ADD COLUMN ai_continue_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ai_continue_enabled IN (0,1));

-- AI 续写记录：扣分/退分流水、生成内容、token 用量与估算费用
CREATE TABLE ai_continuations (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id),
  novel_id           TEXT NOT NULL REFERENCES novels(id),
  chapter_id         TEXT NOT NULL REFERENCES novel_chapters(id),
  chapter_no         INTEGER NOT NULL,
  parent_id          TEXT REFERENCES ai_continuations(id),
  length             TEXT NOT NULL CHECK (length IN ('short','long')),
  direction          TEXT NOT NULL DEFAULT '' CHECK (length(direction) <= 100),
  price              INTEGER NOT NULL CHECK (price >= 0),
  pricing            TEXT NOT NULL CHECK (pricing IN ('full','free_first','rewrite_half')),
  charged            INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0),
  ledger_id          TEXT,
  refund_ledger_id   TEXT,
  status             TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','stopped','failed')),
  output_text        TEXT NOT NULL DEFAULT '',
  output_chars       INTEGER NOT NULL DEFAULT 0,
  target_chars       INTEGER NOT NULL,
  model              TEXT NOT NULL,
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_hit_tokens   INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros    INTEGER NOT NULL DEFAULT 0,
  error              TEXT,
  created_at         INTEGER NOT NULL,
  finished_at        INTEGER
);
CREATE INDEX ai_continuations_user ON ai_continuations(user_id, created_at);
CREATE INDEX ai_continuations_created ON ai_continuations(created_at);
CREATE INDEX ai_continuations_parent ON ai_continuations(parent_id);
