-- 0025 即时在线人数（站主 2026-11-21）
-- presence：前台页面每分钟回报一次（只在页面可见、且没有正在播放时）。一位访客一行，覆盖写入。
--   visitor_key：会员 'u:<user_id>'；游客 'a:<访客 Cookie>'（与 playback_sessions.anon_key 同一个值，便于去重）。
-- 正在观看人数不另外写入：直接用播放会话（每 30 秒续签，60 秒内未续签即视为离开）。
-- online_samples：定时任务每 5 分钟记一次，用于后台的今日峰值与走势；保留 30 天。

CREATE TABLE presence (
  visitor_key  TEXT PRIMARY KEY,
  user_id      TEXT,
  page         TEXT NOT NULL DEFAULT 'other',
  last_seen    INTEGER NOT NULL
);
CREATE INDEX presence_last_seen ON presence(last_seen);

CREATE TABLE online_samples (
  sampled_at   INTEGER PRIMARY KEY,
  online       INTEGER NOT NULL,
  members      INTEGER NOT NULL,
  watching     INTEGER NOT NULL
);

-- 只索引仍有效的观看会话：按到期时间取“最近 60 秒内续签过”的会话，不用扫历史会话
CREATE INDEX playback_sessions_live ON playback_sessions(current_expires_at) WHERE revoked_at IS NULL AND purpose = 'watch';
