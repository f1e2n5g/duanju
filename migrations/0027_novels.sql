-- 0027 小说模块（番茄 / 红果风格阅读器、官方与会员投稿、书架、进度、书评、阅读器偏好）

-- 1. 扩展站点设置白名单（完整保留 0026 的全部既有键，并加入小说设置）
CREATE TABLE site_settings_new (
  key         TEXT PRIMARY KEY CHECK (key IN (
                'site.public_access','site.registration_mode','community.comments_enabled',
                'community.comment_review_mode','points.checkin_enabled','site.announcement',
                'submissions.enabled','submissions.min_checkin_streak','submissions.min_completed_episodes',
                'submissions.min_watch_minutes','kpi.weights','kpi.tiers','playback.shortcut_guard',
                'limits.comment_interval_seconds','limits.comment_per_hour','limits.comment_per_day',
                'limits.submission_per_day','limits.fan_upload_per_hour','limits.fan_upload_per_day',
                'limits.new_account_wait_minutes',
                'community.comment_require_email','submissions.require_email',
                'community.posts_enabled','community.post_review_mode','community.post_require_email',
                'limits.post_per_day',
                'security.admin_mfa_required',
                'limits.max_active_uploads',
                'rewards.enabled','points.fanwork_publish_reward','points.fanwork_reward_daily_max',
                'seo.indexing_enabled','seo.ai_crawlers','seo.google_verification',
                'seo.baidu_verification','seo.site_description',
                'auth.login_google','auth.login_x','auth.login_facebook','auth.login_line','auth.login_discord',
                'auth.oauth_signup','profile.douyin_enabled',
                'profile.avatar_upload_enabled',
                'novels.enabled','novels.fan_publish_enabled','novels.review_mode',
                'novels.require_email','limits.novel_per_day')),
  value_json  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);
INSERT INTO site_settings_new SELECT key, value_json, version, updated_by, updated_at FROM site_settings;
DROP TABLE site_settings;
ALTER TABLE site_settings_new RENAME TO site_settings;
INSERT INTO site_settings (key, value_json, updated_at) VALUES
  ('novels.enabled', 'true', 0),
  ('novels.fan_publish_enabled', 'true', 0),
  ('novels.review_mode', '"pre_moderation"', 0),
  ('novels.require_email', 'false', 0),
  ('limits.novel_per_day', '5', 0);

-- 2. 小说主表
CREATE TABLE novels (
  id                  TEXT PRIMARY KEY,
  origin              TEXT NOT NULL CHECK (origin IN ('official','fan')),
  author_user_id      TEXT NOT NULL REFERENCES users(id),
  author_identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  author_pen_name     TEXT NOT NULL DEFAULT '' CHECK (length(author_pen_name) <= 40),
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  synopsis            TEXT NOT NULL DEFAULT '' CHECK (length(synopsis) <= 2000),
  category            TEXT NOT NULL DEFAULT 'sweet',
  tags_json           TEXT NOT NULL DEFAULT '[]',
  series_id           TEXT REFERENCES series(id),
  cover_key           TEXT,
  cover_mime          TEXT,
  cover_size          INTEGER,
  update_status       TEXT NOT NULL DEFAULT 'ongoing' CHECK (update_status IN ('ongoing','completed','paused')),
  publication_status  TEXT NOT NULL DEFAULT 'draft'
                        CHECK (publication_status IN ('draft','pending','published','rejected','suspended','archived')),
  reject_reason       TEXT,
  is_pinned           INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0,1)),
  is_featured         INTEGER NOT NULL DEFAULT 0 CHECK (is_featured IN (0,1)),
  chapter_count       INTEGER NOT NULL DEFAULT 0 CHECK (chapter_count >= 0),
  total_words         INTEGER NOT NULL DEFAULT 0 CHECK (total_words >= 0),
  view_count          INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
  like_count          INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  shelf_count         INTEGER NOT NULL DEFAULT 0 CHECK (shelf_count >= 0),
  last_chapter_no     INTEGER NOT NULL DEFAULT 0 CHECK (last_chapter_no >= 0),
  last_chapter_title  TEXT,
  last_chapter_at     INTEGER,
  published_at        INTEGER,
  version             INTEGER NOT NULL DEFAULT 1,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX novels_public ON novels(publication_status, is_pinned, is_featured, last_chapter_at, created_at);
CREATE INDEX novels_author ON novels(author_user_id, publication_status, created_at);

-- 3. 小说章节表
CREATE TABLE novel_chapters (
  id             TEXT PRIMARY KEY,
  novel_id       TEXT NOT NULL REFERENCES novels(id),
  chapter_no     INTEGER NOT NULL CHECK (chapter_no > 0),
  title          TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  body_text      TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 80000),
  author_note    TEXT NOT NULL DEFAULT '' CHECK (length(author_note) <= 500),
  word_count     INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','published','rejected','hidden')),
  reject_reason  TEXT,
  published_at   INTEGER,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (novel_id, chapter_no)
);
CREATE INDEX novel_chapters_list ON novel_chapters(novel_id, status, chapter_no);

-- 4. 书架、阅读进度、点赞、阅读去重计数
CREATE TABLE novel_bookshelf (
  user_id     TEXT NOT NULL REFERENCES users(id),
  novel_id    TEXT NOT NULL REFERENCES novels(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);
CREATE INDEX novel_bookshelf_user ON novel_bookshelf(user_id, created_at);

CREATE TABLE novel_read_progress (
  user_id       TEXT NOT NULL REFERENCES users(id),
  novel_id      TEXT NOT NULL REFERENCES novels(id),
  chapter_no    INTEGER NOT NULL CHECK (chapter_no > 0),
  chapter_id    TEXT NOT NULL REFERENCES novel_chapters(id),
  scroll_ratio  REAL NOT NULL DEFAULT 0 CHECK (scroll_ratio >= 0 AND scroll_ratio <= 1),
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);
CREATE INDEX novel_read_progress_user ON novel_read_progress(user_id, updated_at);

CREATE TABLE novel_likes (
  user_id     TEXT NOT NULL REFERENCES users(id),
  novel_id    TEXT NOT NULL REFERENCES novels(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);

CREATE TABLE novel_view_marks (
  novel_id       TEXT NOT NULL REFERENCES novels(id),
  business_date  TEXT NOT NULL,
  viewer_key     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (novel_id, business_date, viewer_key)
);

CREATE TRIGGER novel_likes_count_inc AFTER INSERT ON novel_likes BEGIN
  UPDATE novels SET like_count = like_count + 1 WHERE id = NEW.novel_id;
END;
CREATE TRIGGER novel_likes_count_dec AFTER DELETE ON novel_likes BEGIN
  UPDATE novels SET like_count = MAX(like_count - 1, 0) WHERE id = OLD.novel_id;
END;
CREATE TRIGGER novel_shelf_count_inc AFTER INSERT ON novel_bookshelf BEGIN
  UPDATE novels SET shelf_count = shelf_count + 1 WHERE id = NEW.novel_id;
END;
CREATE TRIGGER novel_shelf_count_dec AFTER DELETE ON novel_bookshelf BEGIN
  UPDATE novels SET shelf_count = MAX(shelf_count - 1, 0) WHERE id = OLD.novel_id;
END;

-- 5. 书评 / 章评
CREATE TABLE novel_comments (
  id                  TEXT PRIMARY KEY,
  novel_id            TEXT NOT NULL REFERENCES novels(id),
  chapter_no          INTEGER,
  author_identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  user_id             TEXT NOT NULL REFERENCES users(id),
  parent_id           TEXT REFERENCES novel_comments(id),
  root_id             TEXT REFERENCES novel_comments(id),
  body_text           TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 500),
  is_spoiler          INTEGER NOT NULL DEFAULT 0 CHECK (is_spoiler IN (0,1)),
  status              TEXT NOT NULL CHECK (status IN ('pending','published','rejected','hidden','deleted')),
  is_pinned           INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0,1)),
  reply_count         INTEGER NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  like_count          INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  CHECK ((parent_id IS NULL AND root_id IS NULL) OR (parent_id IS NOT NULL AND root_id IS NOT NULL))
);
CREATE INDEX novel_comments_novel ON novel_comments(novel_id, status, chapter_no, created_at, id);
CREATE INDEX novel_comments_status ON novel_comments(status, created_at);

CREATE TRIGGER novel_comments_same_novel BEFORE INSERT ON novel_comments
  WHEN NEW.parent_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM novel_comments p WHERE p.id = NEW.parent_id AND p.novel_id = NEW.novel_id)
    OR NOT EXISTS (SELECT 1 FROM novel_comments r WHERE r.id = NEW.root_id AND r.novel_id = NEW.novel_id AND r.root_id IS NULL))
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE novel_comment_likes (
  user_id     TEXT NOT NULL REFERENCES users(id),
  comment_id  TEXT NOT NULL REFERENCES novel_comments(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, comment_id)
);
CREATE TRIGGER novel_comment_likes_inc AFTER INSERT ON novel_comment_likes BEGIN
  UPDATE novel_comments SET like_count = like_count + 1 WHERE id = NEW.comment_id;
END;
CREATE TRIGGER novel_comment_likes_dec AFTER DELETE ON novel_comment_likes BEGIN
  UPDATE novel_comments SET like_count = MAX(like_count - 1, 0) WHERE id = OLD.comment_id;
END;

-- 6. 阅读器个人偏好云端同步（主题色调、护眼亮度/色温、字体、排版、翻页模式）
CREATE TABLE reader_preferences (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  prefs_json  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
