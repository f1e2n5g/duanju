-- 第二届答题赏（站主 2026-11-30）：
--   一番赏改 A/B/C/D 四赏（签箱 200 张：6/24/60/110，抽完一律发 D 赏）
--   25 题全对得彩票（每人限 1 张，有序号），周日 21:00 公开开奖（先公布种子哈希，开奖时公开种子）

ALTER TABLE ichiban_boxes ADD COLUMN d_left INTEGER NOT NULL DEFAULT 0 CHECK (d_left >= 0);
UPDATE ichiban_boxes SET a_left = 6, b_left = 24, c_left = 60, d_left = 110
  WHERE event_id = 'quiz-pic-2612' AND NOT EXISTS (SELECT 1 FROM ichiban_tickets WHERE event_id = 'quiz-pic-2612' AND status = 'torn');

-- 签纸加 D 赏（SQLite 改 CHECK 要重建表；没有其他表引用它）
CREATE TABLE ichiban_tickets_new (
  id              TEXT PRIMARY KEY,
  event_id        TEXT NOT NULL,
  user_id         TEXT NOT NULL REFERENCES users(id),
  batch_id        TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused','torn')),
  expires_at      INTEGER NOT NULL,
  tier            TEXT CHECK (tier IS NULL OR tier IN ('A','B','C','D')),
  box_no          INTEGER,
  pity            INTEGER NOT NULL DEFAULT 0,
  prize_title     TEXT,
  grant_ref       TEXT,
  voucher_status  TEXT CHECK (voucher_status IS NULL OR voucher_status IN ('unused','used')),
  voucher_reward_id TEXT,        -- 贴图券：兑换的商品；卡包任选券：选的那一弹
  voucher_redemption_id TEXT,    -- 贴图券：兑换纪录；卡包任选券：卡包 id
  torn_at         INTEGER,
  created_at      INTEGER NOT NULL,
  UNIQUE (batch_id, seq)
);
INSERT INTO ichiban_tickets_new SELECT id, event_id, user_id, batch_id, seq, status, expires_at, tier, box_no, pity, prize_title, grant_ref, voucher_status, voucher_reward_id, voucher_redemption_id, torn_at, created_at FROM ichiban_tickets;
DROP TABLE ichiban_tickets;
ALTER TABLE ichiban_tickets_new RENAME TO ichiban_tickets;
CREATE INDEX ichiban_tickets_user ON ichiban_tickets(user_id, event_id, status, created_at);
CREATE INDEX ichiban_tickets_feed ON ichiban_tickets(event_id, tier, torn_at);

-- 彩票：每人每届 1 张，序号从 1 起
CREATE TABLE quiz_lottery_tickets (
  event_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id),
  serial      INTEGER NOT NULL,
  attempt_id  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id),
  UNIQUE (event_id, serial)
);

-- 开奖：种子在活动前产生、只公布 SHA-256；开奖后公开种子，任何人可按公式自行验证
CREATE TABLE quiz_lottery_draws (
  event_id    TEXT PRIMARY KEY,
  seed        TEXT NOT NULL,
  seed_hash   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  drawn_at    INTEGER,
  tickets     INTEGER,
  pot         INTEGER
);

CREATE TABLE quiz_lottery_wins (
  event_id    TEXT NOT NULL,
  rank        INTEGER NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id),
  serial      INTEGER NOT NULL,
  points      INTEGER NOT NULL,
  ledger_id   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (event_id, rank),
  UNIQUE (event_id, user_id)
);
