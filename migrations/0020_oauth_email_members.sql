-- 0020 第三方登录以邮箱对应会员 + 会员管理加强（站主 2026-11-21 决定）
--   第三方账号与会员以邮箱对应：平台给出已验证邮箱且与现有会员相同 → 直接并入该会员；
--   平台不给邮箱（LINE 等）→ 先验证邮箱（oauth_pending + 验证码 purpose 'oauth'），邮箱已存在则并入，否则新注册
--   users.admin_note：工作人员内部备注（会员看不到）

CREATE TABLE oauth_pending (
  id                TEXT PRIMARY KEY,
  token_hash        TEXT NOT NULL UNIQUE,
  provider          TEXT NOT NULL CHECK (provider IN ('google','x','facebook','line','discord')),
  provider_user_id  TEXT NOT NULL CHECK (length(provider_user_id) BETWEEN 1 AND 128),
  display_name      TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 60),
  return_to         TEXT NOT NULL DEFAULT '/me' CHECK (length(return_to) <= 200),
  expires_at        INTEGER NOT NULL,
  consumed_at       INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX oauth_pending_expiry ON oauth_pending(expires_at);

-- 验证码新增用途 oauth（第三方登录补验证邮箱；不绑定账号）
CREATE TABLE email_codes_new (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  purpose      TEXT NOT NULL CHECK (purpose IN ('register','reset','bind','oauth')),
  user_id      TEXT REFERENCES users(id),
  code_hash    TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  provider_message_id TEXT,
  created_at   INTEGER NOT NULL,
  send_error   TEXT,
  CHECK ((purpose = 'bind') = (user_id IS NOT NULL))
);
INSERT INTO email_codes_new (id, email, purpose, user_id, code_hash, attempts, expires_at, consumed_at, provider_message_id, created_at, send_error)
  SELECT id, email, purpose, user_id, code_hash, attempts, expires_at, consumed_at, provider_message_id, created_at, send_error FROM email_codes;
DROP TABLE email_codes;
ALTER TABLE email_codes_new RENAME TO email_codes;
CREATE INDEX email_codes_lookup ON email_codes(email, purpose, created_at);
CREATE INDEX email_codes_created ON email_codes(created_at);

ALTER TABLE users ADD COLUMN admin_note TEXT CHECK (admin_note IS NULL OR length(admin_note) <= 500);
CREATE INDEX IF NOT EXISTS users_created ON users(created_at);
