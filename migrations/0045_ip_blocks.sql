-- 0045：IP 自动封锁（站主要求 2026-11-26，起因：203.0.113.43 等反复猜站主密码）
-- ip_blocks：主站定时任务按登录失败记录自动封锁，或站主在后台手动封锁；
--   expires_at 为 NULL 表示永久（仅手动），released_at 不为 NULL 表示已解封。
--   有效封锁同步到 Cloudflare 账户 IP 清单 wkkw_blocklist，广州主机每 5 分钟拉取同步到防火墙。
-- ip_allowlist：永不封锁（站主常用 IP、广州主机）。

CREATE TABLE ip_blocks (
  ip              TEXT PRIMARY KEY CHECK (length(ip) BETWEEN 3 AND 45),
  source          TEXT NOT NULL CHECK (source IN ('auto','manual')),
  reason          TEXT NOT NULL CHECK (length(reason) <= 300),
  failures        INTEGER NOT NULL DEFAULT 0,
  admin_failures  INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER,
  released_at     INTEGER,
  released_by     TEXT REFERENCES users(id),
  release_reason  TEXT,
  notified_at     INTEGER
);
CREATE INDEX ip_blocks_active ON ip_blocks(released_at, expires_at);

CREATE TABLE ip_allowlist (
  ip          TEXT PRIMARY KEY CHECK (length(ip) BETWEEN 3 AND 45),
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 120),
  created_by  TEXT REFERENCES users(id),
  created_at  INTEGER NOT NULL
);

-- 已在 Cloudflare 清单中的 3 个手动封锁（2026-11-20 / 11-22 / 11-26）
INSERT INTO ip_blocks (ip, source, reason, failures, admin_failures, created_at) VALUES
  ('203.0.113.62', 'manual', '2026-11-20 攻击事件，猜站主类账号失败 105 次', 0, 0, 1795104000000),
  ('203.0.113.47', 'manual', '2026-11-22 起猜站主账号密码（WARP 共用出口）', 0, 0, 1795276800000),
  ('203.0.113.43', 'manual', '2026-11-22 起猜站主账号密码（WARP 共用出口）', 0, 0, 1795622400000);

INSERT INTO ip_allowlist (ip, note, created_at) VALUES
  ('192.0.2.110', '示例：自有服务器', 1795622400000),
  ('198.51.100.120', '示例：站主常用', 1795622400000),
  ('198.51.100.121', '示例：站主常用', 1795622400000);
