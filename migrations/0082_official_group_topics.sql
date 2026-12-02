-- 官方群分类：新作品提醒按分类推到对应的群（all = 全部推送；chat = 闲话家常，不推送）
ALTER TABLE chat_conversations ADD COLUMN feed_topic TEXT NOT NULL DEFAULT 'all'
  CHECK (feed_topic IN ('all','episode','fanwork','podcast','card','novel','post','chat'));
