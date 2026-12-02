-- 0014 点数兑换商城（站主 2026-11-20 要求）
--   赚积分：每日签到（已有）、发布二创（作品上架即奖励，每件一次、每天有上限）、参与活动（活动口令 / 工作人员按名单发放）。
--   花积分：兑换官方制作的 GIF 动图、微信表情等压缩包；兑换后生成核销码，可预览、下载；首次下载自动核销，后台也可按核销码人工核销或作废退分。
--   原子性：兑换单、库存、每人限兑、扣分流水在同一批次；库存与限兑由触发器中止批次，余额不足由 batch_guard 中止。

-- ── 站点设置：增加商城与赚积分相关键（固定键白名单，需重建，保留全部数据） ──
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
                'limits.max_active_uploads',
                'rewards.enabled','points.fanwork_publish_reward','points.fanwork_reward_daily_max')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('rewards.enabled', 'true', 0),
  ('points.fanwork_publish_reward', '20', 0),
  ('points.fanwork_reward_daily_max', '3', 0);

-- ── 积分流水：增加“发布二创”“活动奖励”事件类型（重建，保留触发器语义） ──
DROP TRIGGER IF EXISTS points_ledger_apply;
DROP TRIGGER IF EXISTS points_ledger_no_update;
DROP TRIGGER IF EXISTS points_ledger_no_delete;
CREATE TABLE points_ledger_new (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES points_accounts(user_id),
  delta           INTEGER NOT NULL CHECK (delta != 0),
  event_type      TEXT NOT NULL CHECK (event_type IN ('checkin_base','checkin_streak_bonus','redemption','adjustment','reversal','kpi_reward','fanwork_reward','activity_reward')),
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
CREATE INDEX points_ledger_event ON points_ledger(event_type, user_id, created_at);
CREATE TRIGGER points_ledger_apply AFTER INSERT ON points_ledger
  BEGIN UPDATE points_accounts SET balance = balance + NEW.delta, updated_at = NEW.created_at WHERE user_id = NEW.user_id; END;
CREATE TRIGGER points_ledger_no_update BEFORE UPDATE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER points_ledger_no_delete BEFORE DELETE ON points_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ── 商城商品（官方压缩包） ─────────────────────────────────────
CREATE TABLE rewards (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL CHECK (category IN ('gif','wechat','wallpaper','other')),
  cost            INTEGER NOT NULL CHECK (cost > 0 AND cost <= 1000000),
  stock_total     INTEGER CHECK (stock_total IS NULL OR stock_total >= 0),   -- NULL = 不限量
  redeemed_count  INTEGER NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0),
  per_user_limit  INTEGER NOT NULL DEFAULT 1 CHECK (per_user_limit BETWEEN 1 AND 100),
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','on_sale','off_sale')),
  sale_ends_at    INTEGER,                                                    -- NULL = 长期
  cover_key       TEXT,
  preview_keys    TEXT NOT NULL DEFAULT '[]',                                 -- JSON 数组：预览图（GIF/PNG/JPG/WEBP）
  pack_key        TEXT,
  pack_name       TEXT,
  pack_size       INTEGER,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  version         INTEGER NOT NULL DEFAULT 1,                                 -- 价格 / 限兑变化时 +1，兑换按版本计价
  created_by      TEXT REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX rewards_list ON rewards(status, sort_order, created_at);
-- 库存：超卖即中止整个兑换批次
CREATE TRIGGER rewards_stock_guard BEFORE UPDATE OF redeemed_count ON rewards
  WHEN NEW.stock_total IS NOT NULL AND NEW.redeemed_count > NEW.stock_total AND NEW.redeemed_count > OLD.redeemed_count
  BEGIN SELECT RAISE(ABORT, 'OUT_OF_STOCK'); END;
-- 上架必须已有压缩包
CREATE TRIGGER rewards_on_sale_needs_pack BEFORE UPDATE OF status ON rewards
  WHEN NEW.status = 'on_sale' AND NEW.pack_key IS NULL
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

-- ── 兑换单（核销码） ───────────────────────────────────────────
CREATE TABLE reward_redemptions (
  id                TEXT PRIMARY KEY,
  reward_id         TEXT NOT NULL REFERENCES rewards(id),
  user_id           TEXT NOT NULL REFERENCES users(id),
  reward_version    INTEGER NOT NULL,
  title_snapshot    TEXT NOT NULL,
  cost              INTEGER NOT NULL CHECK (cost > 0),
  code              TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','fulfilled','revoked')),
  idempotency_key   TEXT NOT NULL,
  ledger_id         TEXT NOT NULL REFERENCES points_ledger(id),
  fulfilled_at      INTEGER,
  fulfilled_by      TEXT REFERENCES users(id),
  fulfill_method    TEXT CHECK (fulfill_method IS NULL OR fulfill_method IN ('download','staff')),
  revoked_at        INTEGER,
  revoked_by        TEXT REFERENCES users(id),
  revoke_reason     TEXT,
  refund_ledger_id  TEXT REFERENCES points_ledger(id),
  download_count    INTEGER NOT NULL DEFAULT 0,
  last_download_at  INTEGER,
  created_at        INTEGER NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX reward_redemptions_user ON reward_redemptions(user_id, created_at);
CREATE INDEX reward_redemptions_reward ON reward_redemptions(reward_id, status, created_at);
-- 下单时商品必须在售、未过期，且价格版本与页面确认时一致
CREATE TRIGGER reward_redemptions_on_sale BEFORE INSERT ON reward_redemptions
  WHEN NOT EXISTS (SELECT 1 FROM rewards r WHERE r.id = NEW.reward_id AND r.status = 'on_sale' AND r.version = NEW.reward_version
                   AND r.cost = NEW.cost AND (r.sale_ends_at IS NULL OR r.sale_ends_at > NEW.created_at))
  BEGIN SELECT RAISE(ABORT, 'REWARD_UNAVAILABLE'); END;
-- 每人限兑（已作废的不计）
CREATE TRIGGER reward_redemptions_limit BEFORE INSERT ON reward_redemptions
  WHEN (SELECT COUNT(*) FROM reward_redemptions WHERE reward_id = NEW.reward_id AND user_id = NEW.user_id AND status != 'revoked')
       >= (SELECT per_user_limit FROM rewards WHERE id = NEW.reward_id)
  BEGIN SELECT RAISE(ABORT, 'REDEMPTION_LIMIT'); END;
-- 状态只能前进：issued → fulfilled / revoked，fulfilled → revoked；兑换单不可删除
CREATE TRIGGER reward_redemptions_status_flow BEFORE UPDATE OF status ON reward_redemptions
  WHEN NEW.status != OLD.status AND NOT ((OLD.status = 'issued' AND NEW.status IN ('fulfilled','revoked')) OR (OLD.status = 'fulfilled' AND NEW.status = 'revoked'))
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER reward_redemptions_no_delete BEFORE DELETE ON reward_redemptions BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ── 活动（口令领取 / 工作人员按名单发放） ─────────────────────────
CREATE TABLE campaigns (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  points       INTEGER NOT NULL CHECK (points BETWEEN 1 AND 100000),
  code         TEXT UNIQUE,                     -- 大写口令；NULL = 只由工作人员发放
  starts_at    INTEGER NOT NULL,
  ends_at      INTEGER,
  max_claims   INTEGER CHECK (max_claims IS NULL OR max_claims >= 1),
  claim_count  INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  created_by   TEXT REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE TRIGGER campaigns_claim_guard BEFORE UPDATE OF claim_count ON campaigns
  WHEN NEW.claim_count > OLD.claim_count AND NEW.max_claims IS NOT NULL AND NEW.claim_count > NEW.max_claims
  BEGIN SELECT RAISE(ABORT, 'CAMPAIGN_FULL'); END;

CREATE TABLE campaign_claims (
  campaign_id  TEXT NOT NULL REFERENCES campaigns(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  method       TEXT NOT NULL CHECK (method IN ('code','staff')),
  ledger_id    TEXT NOT NULL REFERENCES points_ledger(id),
  actor_id     TEXT REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);
CREATE INDEX campaign_claims_user ON campaign_claims(user_id, created_at);
CREATE TRIGGER campaign_claims_no_update BEFORE UPDATE ON campaign_claims BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER campaign_claims_no_delete BEFORE DELETE ON campaign_claims BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
