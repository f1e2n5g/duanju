-- 播客：会员可发表音频节目（单集），显示在个人主页
CREATE TABLE podcasts (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  author_identity_id TEXT NOT NULL REFERENCES public_identities(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  audio_key TEXT NOT NULL,
  audio_mime TEXT NOT NULL,
  audio_bytes INTEGER NOT NULL,
  duration_ms INTEGER,
  cover_key TEXT,
  cover_mime TEXT,
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'deleted')),
  play_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX podcasts_author ON podcasts(author_identity_id, status, created_at);
CREATE INDEX podcasts_feed ON podcasts(status, created_at);

-- 浏览器推送订阅（Web Push）
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

-- 站内通知同步推送到浏览器：已推送的打标记
ALTER TABLE notifications ADD COLUMN pushed_at INTEGER;

