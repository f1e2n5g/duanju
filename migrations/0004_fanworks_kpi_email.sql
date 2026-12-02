-- 0004 粉丝投稿与门槛、观看统计、二创 KPI 与积分奖励、首页精选、Email 验证
-- 两张表因 CHECK 白名单扩展需重建（站点设置、积分流水），均保留全部数据。

-- ── 账号 Email ───────────────────────────────────────────────
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;

CREATE TABLE email_codes (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  purpose      TEXT NOT NULL CHECK (purpose IN ('register','reset')),
  code_hash    TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  provider_message_id TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX email_codes_lookup ON email_codes(email, purpose, created_at);

-- ── 站点设置：扩展固定键白名单（重建） ─────────────────────────────
CREATE TABLE site_settings_new (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement',
                'submissions.enabled','submissions.min_checkin_streak','submissions.min_completed_episodes',
                'submissions.min_watch_minutes','kpi.weights','kpi.tiers','playback.shortcut_guard')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('submissions.enabled', 'true', 0),
  ('submissions.min_checkin_streak', '3', 0),
  ('submissions.min_completed_episodes', '3', 0),
  ('submissions.min_watch_minutes', '30', 0),
  ('kpi.weights', '{"views":1,"likes":3,"comments":5,"shares":8,"follows":10}', 0),
  ('kpi.tiers', '[{"score":100,"points":20},{"score":500,"points":50},{"score":2000,"points":200}]', 0),
  ('playback.shortcut_guard', 'true', 0);

-- ── 积分流水：增加 KPI 奖励事件类型（重建，保留触发器语义） ─────────────
DROP TRIGGER IF EXISTS points_ledger_apply;
DROP TRIGGER IF EXISTS points_ledger_no_update;
DROP TRIGGER IF EXISTS points_ledger_no_delete;
CREATE TABLE points_ledger_new (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES points_accounts(user_id),
  delta           INTEGER NOT NULL CHECK (delta != 0),
  event_type      TEXT NOT NULL CHECK (event_type IN ('checkin_base','checkin_streak_bonus','redemption','adjustment','reversal','kpi_reward')),
  source_key      TEXT NOT NULL UNIQUE,
  policy_version  INTEGER,
  ref_ledger_id   TEXT REFERENCES points_ledger_new(id),
  actor_id        TEXT REFERENCES users(id),
  reason          TEXT,
  created_at      INTEGER NOT NULL
);
INSERT INTO points_ledger_new SELECT id, user_id, delta, event_type, source_key, policy_version, ref_ledger_id, actor_id, reason, created_at FROM points_ledger;
DROP TABLE points_ledger;
ALTER TABLE points_ledger_new RENAME TO points_ledger;
CREATE INDEX points_ledger_user ON points_ledger(user_id, created_at, id);
CREATE TRIGGER points_ledger_apply AFTER INSERT ON points_ledger
  BEGIN UPDATE points_accounts SET balance = balance + NEW.delta, updated_at = NEW.created_at WHERE user_id = NEW.user_id; END;
CREATE TRIGGER points_ledger_no_update BEFORE UPDATE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER points_ledger_no_delete BEFORE DELETE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ── 上传/资产来源（purpose 'official_video' 沿用为“视频”类别；来源以 origin 区分） ──
ALTER TABLE upload_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'official' CHECK (origin IN ('official','fan'));
ALTER TABLE media_assets ADD COLUMN origin TEXT NOT NULL DEFAULT 'official' CHECK (origin IN ('official','fan'));
ALTER TABLE content_revisions ADD COLUMN terms_version TEXT;

-- ── 观看统计（投稿门槛） ──────────────────────────────────────
CREATE TABLE watch_stats (
  user_id          TEXT PRIMARY KEY REFERENCES users(id),
  watch_seconds    INTEGER NOT NULL DEFAULT 0 CHECK (watch_seconds >= 0),
  completed_count  INTEGER NOT NULL DEFAULT 0 CHECK (completed_count >= 0),
  updated_at       INTEGER NOT NULL
);
CREATE TABLE watch_completions (
  user_id       TEXT NOT NULL REFERENCES users(id),
  content_id    TEXT NOT NULL REFERENCES contents(id),
  completed_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, content_id)
);

-- ── 内容统计与二创 KPI ─────────────────────────────────────────
CREATE TABLE content_stats (
  content_id  TEXT PRIMARY KEY REFERENCES contents(id),
  views       INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
  shares      INTEGER NOT NULL DEFAULT 0 CHECK (shares >= 0),
  updated_at  INTEGER NOT NULL
);
-- 同一观众同一天只计一次观看 / 分享（观众键：用户 ID 或匿名标识的哈希）
CREATE TABLE content_event_marks (
  content_id     TEXT NOT NULL REFERENCES contents(id),
  event          TEXT NOT NULL CHECK (event IN ('view','share')),
  viewer_key     TEXT NOT NULL,
  business_date  TEXT NOT NULL,
  PRIMARY KEY (content_id, event, viewer_key, business_date)
);
ALTER TABLE series_follows ADD COLUMN source_content_id TEXT REFERENCES contents(id);
CREATE INDEX series_follows_source ON series_follows(source_content_id);

ALTER TABLE contents ADD COLUMN featured_at INTEGER;
ALTER TABLE contents ADD COLUMN featured_by TEXT REFERENCES users(id);
CREATE INDEX contents_featured ON contents(featured_at) WHERE featured_at IS NOT NULL;

CREATE TABLE kpi_awards (
  content_id      TEXT NOT NULL REFERENCES contents(id),
  tier_index      INTEGER NOT NULL CHECK (tier_index >= 0),
  tier_score      INTEGER NOT NULL,
  score_at_award  INTEGER NOT NULL,
  points          INTEGER NOT NULL CHECK (points > 0),
  user_id         TEXT NOT NULL REFERENCES users(id),
  awarded_at      INTEGER NOT NULL,
  PRIMARY KEY (content_id, tier_index)
);
CREATE TRIGGER kpi_awards_no_update BEFORE UPDATE ON kpi_awards BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER kpi_awards_no_delete BEFORE DELETE ON kpi_awards BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- 通知模板扩展：投稿审核结果、KPI 奖励、首页精选 —— notifications.template 有 CHECK，沿用 'system' / 'points' 两类即可，不重建。
