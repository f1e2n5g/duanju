-- 0048（站主 2026-11-26 要求）
-- ① 票根交换所：会员把一张重复票根挂出来，写明想换哪些同等级的票根；别人拿其中一张重复卡来换，当场成交（两张对调）。
--    挂出的那张被锁定：不能分解、转赠、重复挂出；撤下后解锁。只能同等级交换，防止小号把高等级卡换给大号。
-- ② 弹幕颜色付费解锁：默认白色免费；纯色（预设色 + 自选色）与七彩动态需扣积分永久解锁。

CREATE TABLE card_trades (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL REFERENCES users(id),
  offer_copy_id  TEXT NOT NULL REFERENCES card_copies(id),
  offer_card_id  TEXT NOT NULL REFERENCES cards(id),
  rarity         TEXT NOT NULL CHECK (rarity IN ('N','R','SR','SSR','UR')),
  wanted         TEXT NOT NULL DEFAULT '[]',          -- JSON 数组：想换的卡款 id；空数组 = 同等级任意一款
  note           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','cancelled')),
  taker_id       TEXT REFERENCES users(id),
  taker_copy_id  TEXT REFERENCES card_copies(id),
  taker_card_id  TEXT REFERENCES cards(id),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  closed_at      INTEGER
);
CREATE UNIQUE INDEX card_trades_open_copy ON card_trades(offer_copy_id) WHERE status = 'open';
CREATE INDEX card_trades_open ON card_trades(status, created_at);
CREATE INDEX card_trades_offer_card ON card_trades(offer_card_id, status);
CREATE INDEX card_trades_owner ON card_trades(owner_id, status, created_at);
CREATE INDEX card_trades_taker ON card_trades(taker_id, closed_at);
CREATE TRIGGER card_trades_status_flow BEFORE UPDATE OF status ON card_trades
  WHEN OLD.status != 'open' AND NEW.status != OLD.status
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER card_trades_no_delete BEFORE DELETE ON card_trades BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
-- 挂单中的票根不能分解或易主（交换成交时先关单再对调）
CREATE TRIGGER card_copies_listed_lock BEFORE UPDATE OF owner_id, status ON card_copies
  WHEN EXISTS (SELECT 1 FROM card_trades WHERE offer_copy_id = OLD.id AND status = 'open')
  BEGIN SELECT RAISE(ABORT, 'COPY_LISTED'); END;

ALTER TABLE danmaku ADD COLUMN fx INTEGER NOT NULL DEFAULT 0 CHECK (fx IN (0, 1));  -- 1 = 七彩动态

CREATE TABLE user_unlocks (
  user_id     TEXT NOT NULL REFERENCES users(id),
  feature     TEXT NOT NULL CHECK (feature IN ('danmaku_color','danmaku_rainbow')),
  cost        INTEGER NOT NULL CHECK (cost >= 0),
  ledger_id   TEXT REFERENCES points_ledger(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, feature)
);
CREATE TRIGGER user_unlocks_no_delete BEFORE DELETE ON user_unlocks BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ③ 后台可设定：单张概率（万分比，五级合计 10000；NULL = 用默认值）、分解返还积分；每款可暂停（不再抽出）
ALTER TABLE card_series ADD COLUMN odds_json TEXT;
ALTER TABLE card_series ADD COLUMN dismantle_json TEXT;
ALTER TABLE cards ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));
-- 限量不能改到比已发行还少
CREATE TRIGGER cards_supply_floor BEFORE UPDATE OF supply ON cards
  WHEN NEW.supply < NEW.issued_count
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
