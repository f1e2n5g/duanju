-- 0007：会员登录 IP 记录（站主要求 2026-11-20，起因：2026-11-20 注入攻击无法按账号追查 IP）
-- 保存完整 IP（Cloudflare CF-Connecting-IP）与 Cloudflare 提供的国家 / 城市 / ASN 信息。
-- login_events 保留 180 天（定时任务清理）；user_ips 是每个账号用过的 IP 汇总，长期保留。

CREATE TABLE login_events (
  id              TEXT PRIMARY KEY,
  user_id         TEXT REFERENCES users(id),          -- 登录名不存在的失败登录为 NULL
  login_input     TEXT CHECK (login_input IS NULL OR length(login_input) <= 120),
  event           TEXT NOT NULL CHECK (event IN ('login_success','login_failed','register','password_reset','ip_change')),
  failure_reason  TEXT,                               -- bad_password / unknown_account / account_suspended / account_deleted
  ip              TEXT NOT NULL,
  country         TEXT,
  city            TEXT,
  asn             INTEGER,
  as_org          TEXT,
  user_agent      TEXT NOT NULL DEFAULT '' CHECK (length(user_agent) <= 300),
  device_summary  TEXT NOT NULL DEFAULT '',
  session_id      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX login_events_user ON login_events(user_id, created_at);
CREATE INDEX login_events_ip ON login_events(ip, created_at);
CREATE INDEX login_events_time ON login_events(created_at, id);

CREATE TABLE user_ips (
  user_id        TEXT NOT NULL REFERENCES users(id),
  ip             TEXT NOT NULL,
  country        TEXT,
  city           TEXT,
  as_org         TEXT,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  hits           INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, ip)
);
CREATE INDEX user_ips_ip ON user_ips(ip);

ALTER TABLE sessions ADD COLUMN created_ip TEXT;
ALTER TABLE sessions ADD COLUMN last_ip TEXT;
