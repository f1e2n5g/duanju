-- 0065 投票系统 + 客服反馈（站主 2026-11-28）
--
-- 站内附件（site_media）：客服截图、投票选项的图片 / 短视频共用。先上传（pending，只有上传者看得到），
-- 提交工单或保存选项时挂上（attached，ref_id = 工单 / 投票 ID）。24 小时没用上的由定时任务删除。
CREATE TABLE site_media (
  id                TEXT PRIMARY KEY,
  purpose           TEXT NOT NULL CHECK (purpose IN ('support','poll')),
  uploader_user_id  TEXT REFERENCES users(id),
  guest_key         TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('image','video')),
  mime              TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
  width             INTEGER,
  height            INTEGER,
  duration_ms       INTEGER,
  original_name     TEXT NOT NULL DEFAULT '' CHECK (length(original_name) <= 200),
  storage_key       TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','attached')),
  ref_id            TEXT,
  ip_prefix         TEXT,
  created_at        INTEGER NOT NULL,
  CHECK (uploader_user_id IS NOT NULL OR guest_key IS NOT NULL),
  CHECK ((status = 'pending' AND ref_id IS NULL) OR (status = 'attached' AND ref_id IS NOT NULL))
);
CREATE INDEX site_media_pending ON site_media(status, created_at);
CREATE INDEX site_media_ref ON site_media(ref_id);
CREATE INDEX site_media_uploader ON site_media(uploader_user_id, created_at);
CREATE INDEX site_media_guest ON site_media(guest_key, created_at);

-- ── 客服反馈 ────────────────────────────────────────────────────
CREATE TABLE support_tickets (
  id            TEXT PRIMARY KEY,
  ticket_no     INTEGER NOT NULL UNIQUE,
  user_id       TEXT REFERENCES users(id),
  category      TEXT NOT NULL CHECK (category IN ('account','points','playback','fanwork','community','bug','suggestion','other')),
  subject       TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 80),
  body          TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
  contact       TEXT NOT NULL DEFAULT '' CHECK (length(contact) <= 120),
  page_url      TEXT NOT NULL DEFAULT '' CHECK (length(page_url) <= 300),
  device        TEXT NOT NULL DEFAULT '' CHECK (length(device) <= 200),
  ip_prefix     TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','processing','replied','closed')),
  assignee_id   TEXT REFERENCES users(id),
  internal_note TEXT NOT NULL DEFAULT '' CHECK (length(internal_note) <= 2000),
  member_unread INTEGER NOT NULL DEFAULT 0,
  notify_claim  TEXT,
  notified_at   INTEGER,
  last_message_at INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX support_tickets_status ON support_tickets(status, last_message_at DESC);
CREATE INDEX support_tickets_user ON support_tickets(user_id, created_at DESC);
CREATE INDEX support_tickets_notify ON support_tickets(notified_at, created_at);

-- 后续往来：会员补充说明、客服回复
CREATE TABLE support_messages (
  id          TEXT PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author      TEXT NOT NULL CHECK (author IN ('member','staff')),
  user_id     TEXT REFERENCES users(id),
  body        TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
  created_at  INTEGER NOT NULL
);
CREATE INDEX support_messages_ticket ON support_messages(ticket_id, created_at);

-- ── 投票 ────────────────────────────────────────────────────────
-- kind: official = 后台建立（可挂到全站各处）；post = 会员在贴吧帖子里发起的简易投票（可见范围跟随帖子）
-- vote_mode: ballot = 选票制（单选 / 多选，每天或整场一张）；tickets = 打榜制（每天 N 张免费票，可再用积分加票）
CREATE TABLE polls (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('official','post')),
  post_id             TEXT REFERENCES contents(id),
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  description         TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  cover_media_id      TEXT,
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','hidden')),
  start_at            INTEGER NOT NULL,
  end_at              INTEGER NOT NULL CHECK (end_at > start_at),
  vote_mode           TEXT NOT NULL DEFAULT 'ballot' CHECK (vote_mode IN ('ballot','tickets')),
  max_choices         INTEGER NOT NULL DEFAULT 1 CHECK (max_choices BETWEEN 1 AND 50),
  ballot_daily        INTEGER NOT NULL DEFAULT 0 CHECK (ballot_daily IN (0,1)),
  free_votes_per_day  INTEGER NOT NULL DEFAULT 1 CHECK (free_votes_per_day BETWEEN 1 AND 100),
  allow_repeat        INTEGER NOT NULL DEFAULT 1 CHECK (allow_repeat IN (0,1)),
  allow_revoke        INTEGER NOT NULL DEFAULT 0 CHECK (allow_revoke IN (0,1)),
  results_visibility  TEXT NOT NULL DEFAULT 'after_vote' CHECK (results_visibility IN ('always','after_vote','after_end')),
  show_counts         INTEGER NOT NULL DEFAULT 1 CHECK (show_counts IN (0,1)),
  require_email       INTEGER NOT NULL DEFAULT 1 CHECK (require_email IN (0,1)),
  min_account_days    INTEGER NOT NULL DEFAULT 3 CHECK (min_account_days BETWEEN 0 AND 3650),
  min_level           INTEGER NOT NULL DEFAULT 1 CHECK (min_level BETWEEN 1 AND 20),
  exclude_staff       INTEGER NOT NULL DEFAULT 0 CHECK (exclude_staff IN (0,1)),
  paid_vote_cost      INTEGER NOT NULL DEFAULT 0 CHECK (paid_vote_cost BETWEEN 0 AND 100000),
  paid_votes_per_day  INTEGER NOT NULL DEFAULT 0 CHECK (paid_votes_per_day BETWEEN 0 AND 1000),
  vote_reward_points  INTEGER NOT NULL DEFAULT 0 CHECK (vote_reward_points BETWEEN 0 AND 1000),
  reward_target       TEXT NOT NULL DEFAULT 'none' CHECK (reward_target IN ('none','author','nominator')),
  reward_tiers_json   TEXT NOT NULL DEFAULT '[]',
  reward_badge_id     TEXT,
  reward_badge_ranks  INTEGER NOT NULL DEFAULT 0 CHECK (reward_badge_ranks BETWEEN 0 AND 100),
  nominations         INTEGER NOT NULL DEFAULT 0 CHECK (nominations IN (0,1)),
  nomination_end_at   INTEGER,
  nominations_per_user INTEGER NOT NULL DEFAULT 1 CHECK (nominations_per_user BETWEEN 1 AND 20),
  nomination_media    INTEGER NOT NULL DEFAULT 1 CHECK (nomination_media IN (0,1)),
  layout              TEXT NOT NULL DEFAULT 'grid' CHECK (layout IN ('grid','list')),
  shuffle             INTEGER NOT NULL DEFAULT 0 CHECK (shuffle IN (0,1)),
  settled_at          INTEGER,
  created_by          TEXT REFERENCES users(id),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  CHECK ((kind = 'post') = (post_id IS NOT NULL))
);
CREATE INDEX polls_status ON polls(kind, status, end_at);
CREATE UNIQUE INDEX polls_post ON polls(post_id) WHERE post_id IS NOT NULL;
CREATE INDEX polls_due ON polls(settled_at, end_at);

-- 挂载位置：home / center / cards / community / weekly / discover / series:<作品 ID>
CREATE TABLE poll_placements (
  poll_id   TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  place     TEXT NOT NULL CHECK (length(place) BETWEEN 1 AND 80),
  sort      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (poll_id, place)
);
CREATE INDEX poll_placements_place ON poll_placements(place, sort);

-- 选项：文字 / 图片（可多张）/ 短视频 / 连结站内作品；会员提名的先 pending，审核通过才 active
CREATE TABLE poll_options (
  id            TEXT PRIMARY KEY,
  poll_id       TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  description   TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  media_json    TEXT NOT NULL DEFAULT '[]',
  content_id    TEXT REFERENCES contents(id),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','rejected')),
  nominated_by  TEXT REFERENCES users(id),
  review_note   TEXT NOT NULL DEFAULT '' CHECK (length(review_note) <= 300),
  reviewed_by   TEXT REFERENCES users(id),
  reviewed_at   INTEGER,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX poll_options_poll ON poll_options(poll_id, status, sort_order);
CREATE INDEX poll_options_nominator ON poll_options(poll_id, nominated_by);

-- 每一票一行；作废的票保留（voided_at），统计时排除
CREATE TABLE poll_votes (
  id            TEXT PRIMARY KEY,
  poll_id       TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_id     TEXT NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  batch_id      TEXT NOT NULL,
  paid          INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0,1)),
  ledger_id     TEXT,
  business_date TEXT NOT NULL,
  is_staff      INTEGER NOT NULL DEFAULT 0 CHECK (is_staff IN (0,1)),
  ip_prefix     TEXT,
  created_at    INTEGER NOT NULL,
  voided_at     INTEGER,
  voided_by     TEXT REFERENCES users(id),
  void_reason   TEXT
);
CREATE INDEX poll_votes_user_day ON poll_votes(poll_id, user_id, business_date);
CREATE INDEX poll_votes_option ON poll_votes(poll_id, option_id) WHERE voided_at IS NULL;
CREATE INDEX poll_votes_ip ON poll_votes(poll_id, business_date, ip_prefix);
CREATE INDEX poll_votes_created ON poll_votes(poll_id, created_at);

-- 结算快照（结算后排名固定，不受之后作废、下架影响）
CREATE TABLE poll_results (
  poll_id           TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_id         TEXT NOT NULL,
  rank              INTEGER NOT NULL,
  label             TEXT NOT NULL,
  votes             INTEGER NOT NULL,
  voters            INTEGER NOT NULL,
  points            INTEGER NOT NULL DEFAULT 0,
  recipient_user_id TEXT REFERENCES users(id),
  PRIMARY KEY (poll_id, option_id)
);

-- 设置项白名单：加入客服与投票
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
                'polls.enabled','polls.member_post_polls','polls.vote_reward_daily_max')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
