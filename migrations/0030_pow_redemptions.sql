-- 备用人机验证（工作量证明）已使用过的题目，防止同一题重复使用。过期记录由校验时顺带清理。
CREATE TABLE IF NOT EXISTS pow_redemptions (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pow_redemptions_expires ON pow_redemptions (expires_at);
