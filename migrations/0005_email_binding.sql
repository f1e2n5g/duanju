-- 0005 已登录账号绑定 / 更换邮箱：验证码增加 purpose 'bind'，并归属发起的用户（重建，保留数据）
CREATE TABLE email_codes_new (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  purpose      TEXT NOT NULL CHECK (purpose IN ('register','reset','bind')),
  user_id      TEXT REFERENCES users(id),
  code_hash    TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  provider_message_id TEXT,
  created_at   INTEGER NOT NULL,
  CHECK ((purpose = 'bind') = (user_id IS NOT NULL))
);
INSERT INTO email_codes_new (id, email, purpose, user_id, code_hash, attempts, expires_at, consumed_at, provider_message_id, created_at)
  SELECT id, email, purpose, NULL, code_hash, attempts, expires_at, consumed_at, provider_message_id, created_at FROM email_codes;
DROP TABLE email_codes;
ALTER TABLE email_codes_new RENAME TO email_codes;
CREATE INDEX email_codes_lookup ON email_codes(email, purpose, created_at);
