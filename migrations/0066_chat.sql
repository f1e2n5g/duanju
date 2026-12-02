-- 0066 私信与群聊（站主 2026-11-28，对标抖音 / 小红书 / 微信群）
--   私信：任何会员都能私信任何会员（站主选择不设门槛），被对方拉黑后发不出去；可举报
--   群聊：官方群（工作人员建立，会员自由加入）+ 会员小群（最多 50 人，群主邀请好友）
--   消息：文字（含表情）、图片、语音（60 秒内）、剧集 / 二创 / 帖子 / 小说分享卡片、系统提示
--   每个会话的消息按 seq 递增编号；成员的 last_read_seq 用来算未读。实时推送由 Durable Object ChatRoom 负责，消息本身存在这里

CREATE TABLE chat_conversations (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('dm','group','official')),
  title            TEXT NOT NULL DEFAULT '' CHECK (length(title) <= 30),
  announcement     TEXT NOT NULL DEFAULT '' CHECK (length(announcement) <= 500),
  avatar_key       TEXT,
  owner_id         TEXT REFERENCES users(id),
  dm_key           TEXT UNIQUE,                     -- 私信：两人 user_id 排序后相连，保证同一对只有一个会话
  member_count     INTEGER NOT NULL DEFAULT 0,
  max_members      INTEGER NOT NULL DEFAULT 50,
  last_seq         INTEGER NOT NULL DEFAULT 0,
  last_message_at  INTEGER,
  last_preview     TEXT NOT NULL DEFAULT '',
  mute_all         INTEGER NOT NULL DEFAULT 0 CHECK (mute_all IN (0,1)),   -- 全员禁言（只有群主 / 管理员能发言）
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','dissolved')),
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX chat_conversations_kind ON chat_conversations(kind, status, sort_order);

CREATE TABLE chat_members (
  conv_id        TEXT NOT NULL REFERENCES chat_conversations(id),
  user_id        TEXT NOT NULL REFERENCES users(id),
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  last_read_seq  INTEGER NOT NULL DEFAULT 0,
  join_seq       INTEGER NOT NULL DEFAULT 0,                               -- 入群时会话已有的消息数：入群前的消息不给看
  muted          INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0,1)),        -- 我设的消息免打扰
  pinned         INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),       -- 我置顶的会话
  hidden         INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0,1)),       -- 私信从列表删除（有新消息时重新出现）
  joined_at      INTEGER NOT NULL,
  left_at        INTEGER,                                                  -- 退出 / 被移出；NULL = 在群里
  PRIMARY KEY (conv_id, user_id)
);
CREATE INDEX chat_members_user ON chat_members(user_id, left_at);

CREATE TABLE chat_messages (
  id           TEXT PRIMARY KEY,
  conv_id      TEXT NOT NULL REFERENCES chat_conversations(id),
  seq          INTEGER NOT NULL,
  sender_id    TEXT REFERENCES users(id),                                  -- 系统消息为 NULL
  kind         TEXT NOT NULL CHECK (kind IN ('text','image','voice','share','system')),
  body         TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 2000),
  media_id     TEXT,
  meta_json    TEXT NOT NULL DEFAULT '{}',
  client_id    TEXT,                                                       -- 前端去重（网络重试不重复发送）
  recalled_at  INTEGER,
  recalled_by  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE (conv_id, seq)
);
CREATE UNIQUE INDEX chat_messages_client ON chat_messages(sender_id, client_id) WHERE client_id IS NOT NULL;

CREATE TABLE chat_media (
  id           TEXT PRIMARY KEY,
  conv_id      TEXT NOT NULL REFERENCES chat_conversations(id),
  uploader_id  TEXT NOT NULL REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('image','voice')),
  mime         TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  duration_ms  INTEGER,
  storage_key  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX chat_media_conv ON chat_media(conv_id);

CREATE TABLE chat_blocks (
  user_id     TEXT NOT NULL REFERENCES users(id),
  blocked_id  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);

CREATE TABLE chat_reports (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL REFERENCES chat_messages(id),
  conv_id      TEXT NOT NULL,
  reporter_id  TEXT NOT NULL REFERENCES users(id),
  reason       TEXT NOT NULL CHECK (reason IN ('harassment','spam','porn','fraud','other')),
  detail       TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 300),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','actioned','dismissed')),
  resolution   TEXT,
  handled_by   TEXT,
  handled_at   INTEGER,
  created_at   INTEGER NOT NULL,
  UNIQUE (message_id, reporter_id)
);
CREATE INDEX chat_reports_status ON chat_reports(status, created_at);
