-- 播客评论（站主 2026-11-29）：播客不在 contents 表，评论独立存放；回复两层（root/parent），点赞独立计数
CREATE TABLE podcast_comments (
  id                  TEXT PRIMARY KEY,
  podcast_id          TEXT NOT NULL REFERENCES podcasts(id),
  user_id             TEXT NOT NULL REFERENCES users(id),
  author_identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  parent_id           TEXT,
  root_id             TEXT,
  body_text           TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','hidden','deleted')),
  reply_count         INTEGER NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  like_count          INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX podcast_comments_top ON podcast_comments(podcast_id, root_id, created_at);
CREATE INDEX podcast_comments_root ON podcast_comments(root_id, created_at);
CREATE TABLE podcast_comment_likes (
  comment_id  TEXT NOT NULL REFERENCES podcast_comments(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
ALTER TABLE podcasts ADD COLUMN comment_count INTEGER NOT NULL DEFAULT 0;