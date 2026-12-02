-- 聊天室对标微信 / QQ / Line（站主 2026-11-29）：
-- 表情回应、收藏、仅自己删除、群置顶消息、成员禁言、群昵称、入群审核、积分红包。
-- 引用回复、拍一拍、转发不需要新表（写在 chat_messages.meta_json）。

-- 表情回应（Line / Slack 式）：每人每条消息每种表情 1 次
CREATE TABLE chat_reactions (
  message_id  TEXT NOT NULL REFERENCES chat_messages(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  emoji       TEXT NOT NULL CHECK (emoji IN ('like','heart','laugh','wow','cry','fire')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX chat_reactions_msg ON chat_reactions(message_id);

-- 收藏消息
CREATE TABLE chat_favorites (
  user_id     TEXT NOT NULL REFERENCES users(id),
  message_id  TEXT NOT NULL REFERENCES chat_messages(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX chat_favorites_user ON chat_favorites(user_id, created_at);

-- 仅自己删除（对方仍看得到）
CREATE TABLE chat_hidden_messages (
  user_id     TEXT NOT NULL REFERENCES users(id),
  message_id  TEXT NOT NULL REFERENCES chat_messages(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);

-- 群置顶消息、入群审核开关
ALTER TABLE chat_conversations ADD COLUMN pinned_message_id TEXT;
ALTER TABLE chat_conversations ADD COLUMN join_approval INTEGER NOT NULL DEFAULT 0;

-- 成员禁言到期时间、群昵称
ALTER TABLE chat_members ADD COLUMN muted_until INTEGER;
ALTER TABLE chat_members ADD COLUMN nickname TEXT;

-- 入群申请（开了入群审核的群）
CREATE TABLE chat_join_requests (
  conv_id     TEXT NOT NULL REFERENCES chat_conversations(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 100),
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  handled_by  TEXT,
  created_at  INTEGER NOT NULL,
  handled_at  INTEGER,
  PRIMARY KEY (conv_id, user_id)
);
CREATE INDEX chat_join_requests_conv ON chat_join_requests(conv_id, status);

-- 积分红包：发出时扣积分；拼手气在领取时随机分配；24 小时没领完退回
CREATE TABLE chat_redpackets (
  id                 TEXT PRIMARY KEY,
  conv_id            TEXT NOT NULL REFERENCES chat_conversations(id),
  message_id         TEXT NOT NULL,
  sender_id          TEXT NOT NULL REFERENCES users(id),
  mode               TEXT NOT NULL CHECK (mode IN ('lucky','equal')),
  total_points       INTEGER NOT NULL CHECK (total_points > 0),
  count              INTEGER NOT NULL CHECK (count > 0),
  remaining_points   INTEGER NOT NULL CHECK (remaining_points >= 0),
  remaining_count    INTEGER NOT NULL CHECK (remaining_count >= 0),
  greeting           TEXT NOT NULL DEFAULT '' CHECK (length(greeting) <= 30),
  expires_at         INTEGER NOT NULL,
  refunded_at        INTEGER,
  created_at         INTEGER NOT NULL
);
CREATE INDEX chat_redpackets_expire ON chat_redpackets(refunded_at, expires_at);
CREATE TABLE chat_redpacket_claims (
  packet_id   TEXT NOT NULL REFERENCES chat_redpackets(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  points      INTEGER NOT NULL CHECK (points > 0),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (packet_id, user_id)
);
