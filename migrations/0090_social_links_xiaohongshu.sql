-- 0090 会员主页认证新增小红书（简介放验证码 → 申请认证 → 工作人员人工核对）；与抖音共用 social_links。
-- 原本地草稿 0090_adult_chat_review（成人聊天室实名）已撤销，从未在线上套用。
CREATE TABLE social_links_new (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  platform      TEXT NOT NULL CHECK (platform IN ('douyin','xiaohongshu')),
  url           TEXT NOT NULL CHECK (url LIKE 'https://%' AND length(url) <= 200),
  handle        TEXT NOT NULL DEFAULT '' CHECK (length(handle) <= 40),
  verify_code   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','pending','verified','rejected')),
  review_note   TEXT CHECK (review_note IS NULL OR length(review_note) <= 200),
  reviewed_by   TEXT REFERENCES users(id),
  reviewed_at   INTEGER,
  requested_at  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (user_id, platform)
);
INSERT INTO social_links_new SELECT id, user_id, platform, url, handle, verify_code, status, review_note, reviewed_by, reviewed_at, requested_at, created_at, updated_at FROM social_links;
DROP TABLE social_links;
ALTER TABLE social_links_new RENAME TO social_links;
CREATE INDEX social_links_pending ON social_links(status, requested_at);
