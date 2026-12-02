-- 0003 停用二次验证后的有效站主定义、站点设置、匿名播放、社区互动、签到积分

-- ── 有效站主：站主决定停用 MFA（D-012），不再以已确认 MFA 作为后台登录资格 ──
DROP TRIGGER IF EXISTS last_owner_on_mfa_revoke;
DROP VIEW IF EXISTS effective_owners;
CREATE VIEW effective_owners AS
  SELECT ra.id AS assignment_id, sm.id AS membership_id, u.id AS user_id
  FROM role_assignments ra
  JOIN staff_memberships sm ON sm.id = ra.membership_id
  JOIN users u ON u.id = sm.user_id
  WHERE ra.role_key = 'owner' AND ra.revoked_at IS NULL AND sm.status = 'active' AND u.status = 'active';

-- ── 站点运营设置（固定键白名单 + 版本历史） ──────────────────────
CREATE TABLE site_settings (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('site.public_access', 'false', 0),
  ('site.registration_mode', '"invite_only"', 0),
  ('community.comments_enabled', 'true', 0),
  ('community.comment_review_mode', '"pre_moderation"', 0),
  ('points.checkin_enabled', 'true', 0),
  ('site.announcement', '""', 0);

CREATE TABLE site_settings_history (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  version     INTEGER NOT NULL,
  old_json    TEXT,
  new_json    TEXT NOT NULL,
  reason      TEXT NOT NULL,
  changed_by  TEXT NOT NULL REFERENCES users(id),
  changed_at  INTEGER NOT NULL
);
CREATE TRIGGER site_settings_history_no_update BEFORE UPDATE ON site_settings_history BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER site_settings_history_no_delete BEFORE DELETE ON site_settings_history BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- 账号补充字段
ALTER TABLE users ADD COLUMN muted_until INTEGER;
ALTER TABLE users ADD COLUMN registered_via TEXT NOT NULL DEFAULT 'invitation';

-- ── 播放会话：公开内容允许匿名会话（user_id 可空） ─────────────────
CREATE TABLE playback_sessions_new (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT REFERENCES users(id),
  anon_key           TEXT,
  content_id         TEXT NOT NULL REFERENCES contents(id),
  revision_id        TEXT NOT NULL REFERENCES content_revisions(id),
  media_version_id   TEXT NOT NULL REFERENCES media_versions(id),
  purpose            TEXT NOT NULL CHECK (purpose IN ('watch','review_preview')),
  policy_version     INTEGER NOT NULL,
  protection_mode    TEXT NOT NULL CHECK (protection_mode IN ('basic_access','drm')),
  watermark_code     TEXT NOT NULL,
  current_expires_at INTEGER NOT NULL,
  refresh_count      INTEGER NOT NULL DEFAULT 0,
  revoked_at         INTEGER,
  revoke_reason      TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  CHECK (user_id IS NOT NULL OR (purpose = 'watch' AND anon_key IS NOT NULL))
);
INSERT INTO playback_sessions_new (id, user_id, anon_key, content_id, revision_id, media_version_id, purpose, policy_version, protection_mode,
  watermark_code, current_expires_at, refresh_count, revoked_at, revoke_reason, created_at, updated_at)
  SELECT id, user_id, NULL, content_id, revision_id, media_version_id, purpose, policy_version, protection_mode,
  watermark_code, current_expires_at, refresh_count, revoked_at, revoke_reason, created_at, updated_at FROM playback_sessions;
CREATE TABLE watch_progress_new (
  user_id              TEXT NOT NULL REFERENCES users(id),
  content_id           TEXT NOT NULL REFERENCES contents(id),
  media_version_id     TEXT NOT NULL REFERENCES media_versions(id),
  position_ms          INTEGER NOT NULL CHECK (position_ms >= 0),
  duration_ms          INTEGER NOT NULL,
  playback_session_id  TEXT NOT NULL REFERENCES playback_sessions_new(id),
  session_created_at   INTEGER NOT NULL,
  sequence             INTEGER NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (user_id, content_id)
);
INSERT INTO watch_progress_new SELECT user_id, content_id, media_version_id, position_ms, duration_ms, playback_session_id, session_created_at, sequence, version, updated_at FROM watch_progress;
DROP TABLE watch_progress;
DROP TABLE playback_sessions;
ALTER TABLE playback_sessions_new RENAME TO playback_sessions;
ALTER TABLE watch_progress_new RENAME TO watch_progress;
CREATE INDEX watch_progress_recent ON watch_progress(user_id, updated_at);
CREATE INDEX playback_sessions_user ON playback_sessions(user_id, revoked_at, created_at);
CREATE INDEX playback_sessions_anon ON playback_sessions(anon_key, revoked_at, created_at);
CREATE INDEX playback_sessions_content ON playback_sessions(content_id, revoked_at);

-- ── 社区：互动目标（防多态孤儿）、点赞、追剧、评论、举报、处理、通知 ──
CREATE TABLE comments (
  id                   TEXT PRIMARY KEY,
  content_id           TEXT NOT NULL REFERENCES contents(id),
  author_identity_id   TEXT NOT NULL REFERENCES public_identities(id),
  user_id              TEXT NOT NULL REFERENCES users(id),
  parent_id            TEXT REFERENCES comments(id),
  root_id              TEXT REFERENCES comments(id),
  body_text            TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 500),
  is_spoiler           INTEGER NOT NULL DEFAULT 0 CHECK (is_spoiler IN (0,1)),
  status               TEXT NOT NULL CHECK (status IN ('pending','published','rejected','hidden','deleted')),
  is_pinned            INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0,1)),
  reply_count          INTEGER NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  edit_count           INTEGER NOT NULL DEFAULT 0,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  CHECK ((parent_id IS NULL AND root_id IS NULL) OR (parent_id IS NOT NULL AND root_id IS NOT NULL))
);
CREATE INDEX comments_content ON comments(content_id, status, created_at, id);
CREATE INDEX comments_root ON comments(root_id, status, created_at);
CREATE INDEX comments_status ON comments(status, created_at);
-- 父评论与根评论必须属于同一内容
CREATE TRIGGER comments_same_content BEFORE INSERT ON comments
  WHEN NEW.parent_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM comments p WHERE p.id = NEW.parent_id AND p.content_id = NEW.content_id)
    OR NOT EXISTS (SELECT 1 FROM comments r WHERE r.id = NEW.root_id AND r.content_id = NEW.content_id AND r.root_id IS NULL))
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE comment_revisions (
  id           TEXT PRIMARY KEY,
  comment_id   TEXT NOT NULL REFERENCES comments(id),
  revision_no  INTEGER NOT NULL,
  body_text    TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 500),
  is_spoiler   INTEGER NOT NULL,
  editor_id    TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  UNIQUE (comment_id, revision_no)
);

CREATE TABLE interaction_targets (
  id           TEXT PRIMARY KEY,
  target_type  TEXT NOT NULL CHECK (target_type IN ('content','comment')),
  content_id   TEXT UNIQUE REFERENCES contents(id),
  comment_id   TEXT UNIQUE REFERENCES comments(id),
  like_count   INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  created_at   INTEGER NOT NULL,
  CHECK ((target_type = 'content' AND content_id IS NOT NULL AND comment_id IS NULL)
      OR (target_type = 'comment' AND comment_id IS NOT NULL AND content_id IS NULL))
);

CREATE TABLE likes (
  user_id     TEXT NOT NULL REFERENCES users(id),
  target_id   TEXT NOT NULL REFERENCES interaction_targets(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_id)
);
CREATE TRIGGER likes_count_inc AFTER INSERT ON likes BEGIN UPDATE interaction_targets SET like_count = like_count + 1 WHERE id = NEW.target_id; END;
CREATE TRIGGER likes_count_dec AFTER DELETE ON likes BEGIN UPDATE interaction_targets SET like_count = like_count - 1 WHERE id = OLD.target_id; END;

CREATE TABLE series_follows (
  user_id         TEXT NOT NULL REFERENCES users(id),
  series_id       TEXT NOT NULL REFERENCES series(id),
  notify_updates  INTEGER NOT NULL DEFAULT 1 CHECK (notify_updates IN (0,1)),
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (user_id, series_id)
);
CREATE INDEX series_follows_series ON series_follows(series_id);

CREATE TABLE reports (
  id            TEXT PRIMARY KEY,
  reporter_id   TEXT NOT NULL REFERENCES users(id),
  target_id     TEXT NOT NULL REFERENCES interaction_targets(id),
  reason_code   TEXT NOT NULL CHECK (reason_code IN ('infringement','harassment','spam','spoiler','other')),
  detail_text   TEXT NOT NULL DEFAULT '' CHECK (length(detail_text) <= 500),
  snapshot_text TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','actioned','dismissed')),
  handled_by    TEXT REFERENCES users(id),
  handled_at    INTEGER,
  resolution    TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX reports_status ON reports(status, created_at, id);
CREATE UNIQUE INDEX reports_one_open ON reports(reporter_id, target_id) WHERE status = 'open';

CREATE TABLE moderation_actions (
  id                TEXT PRIMARY KEY,
  action            TEXT NOT NULL CHECK (action IN ('approve_comment','reject_comment','hide_comment','restore_comment','pin_comment','unpin_comment','mute_user','unmute_user','dismiss_report')),
  comment_id        TEXT REFERENCES comments(id),
  report_id         TEXT REFERENCES reports(id),
  affected_user_id  TEXT REFERENCES users(id),
  reason            TEXT NOT NULL,
  actor_id          TEXT NOT NULL REFERENCES users(id),
  expires_at        INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE TRIGGER moderation_actions_no_update BEFORE UPDATE ON moderation_actions BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER moderation_actions_no_delete BEFORE DELETE ON moderation_actions BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  template    TEXT NOT NULL CHECK (template IN ('series_update','comment_reply','comment_approved','comment_rejected','report_handled','points','system')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  link_path   TEXT CHECK (link_path IS NULL OR substr(link_path, 1, 1) = '/'),
  event_key   TEXT NOT NULL,
  read_at     INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE (user_id, event_key)
);
CREATE INDEX notifications_user ON notifications(user_id, read_at, created_at);

-- ── 签到与积分（规格 02 §6） ────────────────────────────────────
CREATE TABLE points_policies (
  version            INTEGER PRIMARY KEY,
  effective_date     TEXT NOT NULL,
  base_points        INTEGER NOT NULL CHECK (base_points >= 0),
  streak_cycle_days  INTEGER NOT NULL CHECK (streak_cycle_days > 0),
  streak_bonus       INTEGER NOT NULL CHECK (streak_bonus >= 0),
  daily_cap          INTEGER NOT NULL CHECK (daily_cap >= base_points + streak_bonus),
  created_by         TEXT REFERENCES users(id),
  created_at         INTEGER NOT NULL
);
INSERT INTO points_policies (version, effective_date, base_points, streak_cycle_days, streak_bonus, daily_cap, created_at)
  VALUES (1, '2000-01-01', 5, 7, 10, 15, 0);
CREATE TRIGGER points_policies_no_update BEFORE UPDATE ON points_policies BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TABLE points_accounts (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  balance     INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','frozen')),
  updated_at  INTEGER NOT NULL
);

CREATE TABLE check_ins (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  business_date   TEXT NOT NULL,
  accepted_at     INTEGER NOT NULL,
  policy_version  INTEGER NOT NULL REFERENCES points_policies(version),
  streak_days     INTEGER NOT NULL CHECK (streak_days > 0),
  base_points     INTEGER NOT NULL,
  bonus_points    INTEGER NOT NULL,
  UNIQUE (user_id, business_date)
);

CREATE TABLE points_daily_counters (
  user_id        TEXT NOT NULL REFERENCES users(id),
  business_date  TEXT NOT NULL,
  category       TEXT NOT NULL CHECK (category IN ('checkin')),
  granted        INTEGER NOT NULL CHECK (granted >= 0),
  cap            INTEGER NOT NULL,
  PRIMARY KEY (user_id, business_date, category),
  CHECK (granted <= cap)
);

CREATE TABLE points_ledger (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES points_accounts(user_id),
  delta           INTEGER NOT NULL CHECK (delta != 0),
  event_type      TEXT NOT NULL CHECK (event_type IN ('checkin_base','checkin_streak_bonus','redemption','adjustment','reversal')),
  source_key      TEXT NOT NULL UNIQUE,
  policy_version  INTEGER,
  ref_ledger_id   TEXT REFERENCES points_ledger(id),
  actor_id        TEXT REFERENCES users(id),
  reason          TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX points_ledger_user ON points_ledger(user_id, created_at, id);
-- 余额是账本投影：每笔流水在同一语句内更新余额；余额 CHECK >= 0 使扣分失败时整批回滚
CREATE TRIGGER points_ledger_apply AFTER INSERT ON points_ledger
  BEGIN UPDATE points_accounts SET balance = balance + NEW.delta, updated_at = NEW.created_at WHERE user_id = NEW.user_id; END;
CREATE TRIGGER points_ledger_no_update BEFORE UPDATE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER points_ledger_no_delete BEFORE DELETE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER check_ins_no_update BEFORE UPDATE ON check_ins BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER check_ins_no_delete BEFORE DELETE ON check_ins BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
