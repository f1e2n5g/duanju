-- 0079 纸星星（站主 2026-11-30）：分解票根改得「纸星星」（不再返还积分）；纸星星可在星星商店换官方上架的票根，也可用于合成。
--   合成与商店只出 N（普通）/ R（稀有）；SR 以上只能抽卡获得。
--   余额由流水触发器维护，CHECK 余额 >= 0：不足时整个批次中止（INSUFFICIENT_STARS）。

CREATE TABLE star_accounts (
  user_id    TEXT PRIMARY KEY REFERENCES users(id),
  balance    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TRIGGER star_accounts_floor BEFORE UPDATE OF balance ON star_accounts
  WHEN NEW.balance < 0 BEGIN SELECT RAISE(ABORT, 'INSUFFICIENT_STARS'); END;

CREATE TABLE star_ledger (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  delta       INTEGER NOT NULL CHECK (delta <> 0),
  kind        TEXT NOT NULL CHECK (kind IN ('dismantle','craft','shop','staff')),
  source_key  TEXT NOT NULL UNIQUE,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX star_ledger_user ON star_ledger(user_id, created_at);
CREATE TRIGGER star_ledger_apply AFTER INSERT ON star_ledger BEGIN
  INSERT OR IGNORE INTO star_accounts (user_id, balance, updated_at) VALUES (NEW.user_id, 0, NEW.created_at);
  UPDATE star_accounts SET balance = balance + NEW.delta, updated_at = NEW.created_at WHERE user_id = NEW.user_id;
END;
CREATE TRIGGER star_ledger_no_update BEFORE UPDATE ON star_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER star_ledger_no_delete BEFORE DELETE ON star_ledger BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- 合成 / 商店发出的票根来源（card_copies.obtained_via 沿用 'staff'，这里记真正来源）
CREATE TABLE card_star_issues (
  copy_id    TEXT PRIMARY KEY REFERENCES card_copies(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('craft','shop')),
  ref_id     TEXT,                 -- 合成：消耗的材料编号 JSON；商店：offer id
  stars      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX card_star_issues_user ON card_star_issues(user_id, kind, created_at);

-- 星星商店：工作人员上架的官方票根（只限 N / R）
CREATE TABLE card_star_offers (
  id             TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards(id),
  price          INTEGER NOT NULL CHECK (price BETWEEN 1 AND 100000),
  status         TEXT NOT NULL DEFAULT 'on_sale' CHECK (status IN ('on_sale','off_sale')),
  per_user_limit INTEGER CHECK (per_user_limit IS NULL OR per_user_limit BETWEEN 1 AND 1000),
  sold_count     INTEGER NOT NULL DEFAULT 0,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX card_star_offers_status ON card_star_offers(status, created_at);

-- 各弹的合成配方：{"N":{"cards":3,"stars":5},"R":{"cards":5,"stars":15}}；NULL = 默认
ALTER TABLE card_series ADD COLUMN craft_json TEXT;
