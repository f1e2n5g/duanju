-- 0067 聊天室加强（站主 2026-11-28）
--   1) @ 提到某人：消息里的提及存在 meta_json.mentions；成员的 mention_seq 记最近一次被 @ 的消息编号（列表显示「有人@我」）
--   2) 贴图：会员在积分商城兑换过的表情（静态 / 动态）可以在聊天里发送（kind = 'sticker'，meta_json 记 reward_id 与第几张）
--   3) 短视频：聊天可发 60 秒内的 MP4 / WebM（kind = 'video'，附件 chat_media.kind = 'video'）
-- SQLite 不能直接改 CHECK，消息表与附件表要重建（数据原样搬过去）。
PRAGMA defer_foreign_keys = on;

CREATE TABLE chat_messages_new (
  id           TEXT PRIMARY KEY,
  conv_id      TEXT NOT NULL REFERENCES chat_conversations(id),
  seq          INTEGER NOT NULL,
  sender_id    TEXT REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('text','image','voice','video','sticker','share','system')),
  body         TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 2000),
  media_id     TEXT,
  meta_json    TEXT NOT NULL DEFAULT '{}',
  client_id    TEXT,
  recalled_at  INTEGER,
  recalled_by  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE (conv_id, seq)
);
INSERT INTO chat_messages_new (id, conv_id, seq, sender_id, kind, body, media_id, meta_json, client_id, recalled_at, recalled_by, created_at)
  SELECT id, conv_id, seq, sender_id, kind, body, media_id, meta_json, client_id, recalled_at, recalled_by, created_at FROM chat_messages;
-- 检举表引用消息表：先建一份指向新消息表的检举表、删掉旧检举表，再删旧消息表，避免删表时被记成外键违规
CREATE TABLE chat_reports_new (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL REFERENCES chat_messages_new(id),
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
INSERT INTO chat_reports_new SELECT id, message_id, conv_id, reporter_id, reason, detail, status, resolution, handled_by, handled_at, created_at FROM chat_reports;
DROP TABLE chat_reports;
DROP TABLE chat_messages;
ALTER TABLE chat_messages_new RENAME TO chat_messages;
ALTER TABLE chat_reports_new RENAME TO chat_reports;
CREATE UNIQUE INDEX chat_messages_client ON chat_messages(sender_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX chat_reports_status ON chat_reports(status, created_at);

CREATE TABLE chat_media_new (
  id           TEXT PRIMARY KEY,
  conv_id      TEXT NOT NULL REFERENCES chat_conversations(id),
  uploader_id  TEXT NOT NULL REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('image','voice','video')),
  mime         TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  duration_ms  INTEGER,
  storage_key  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
INSERT INTO chat_media_new SELECT id, conv_id, uploader_id, kind, mime, size_bytes, width, height, duration_ms, storage_key, created_at FROM chat_media;
DROP TABLE chat_media;
ALTER TABLE chat_media_new RENAME TO chat_media;
CREATE INDEX chat_media_conv ON chat_media(conv_id);

ALTER TABLE chat_members ADD COLUMN mention_seq INTEGER NOT NULL DEFAULT 0;

-- 4) 群号 + 入群密码：群主设了密码后，会员输入群号（或打开邀请链接）再输入正确密码就能直接加入
--    没设密码的会员小群仍只能被邀请；官方群照旧自由加入（设了密码则要密码）
ALTER TABLE chat_conversations ADD COLUMN group_no INTEGER;
ALTER TABLE chat_conversations ADD COLUMN join_password_hash TEXT;
UPDATE chat_conversations SET group_no = 100000 + rowid WHERE kind != 'dm';
CREATE UNIQUE INDEX chat_conversations_group_no ON chat_conversations(group_no) WHERE group_no IS NOT NULL;
