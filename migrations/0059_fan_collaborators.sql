-- 联合投稿（站主 2026-11-27）：一件二创可邀请一位会员合作者；对方接受后共同署名，积分平分（奇数多的 1 分给主投稿人）
-- 每件作品最多一位合作者（主键 content_id）；更换合作者 = 覆盖这一行并重新等待接受
-- content_id 不设外键：作品被彻底删除时由 purge 一并清理
CREATE TABLE fan_collaborators (
  content_id    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  invited_by    TEXT NOT NULL REFERENCES users(id),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
  created_at    INTEGER NOT NULL,
  responded_at  INTEGER,
  CHECK (user_id != invited_by)
);
CREATE INDEX fan_collaborators_user ON fan_collaborators(user_id, status);
