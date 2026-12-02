-- 0002 内容、版本审核、发布、上传、媒体处理、播放会话、观看进度
-- 只新增对象。

-- ── 运营模式（单人运营模式；阶段 E 并入设置注册表） ──────────────
CREATE TABLE operation_modes (
  key         TEXT PRIMARY KEY CHECK (key IN ('staff.single_operator_mode')),
  enabled     INTEGER NOT NULL CHECK (enabled IN (0,1)),
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT REFERENCES users(id),
  reason      TEXT,
  updated_at  INTEGER NOT NULL
);
INSERT INTO operation_modes (key, enabled, version, updated_by, reason, updated_at)
  VALUES ('staff.single_operator_mode', 1, 1, NULL, '初始只有站主时默认开启', 0);

-- ── 媒体：上传、资产、版本、资源、任务 ───────────────────────────
CREATE TABLE upload_sessions (
  id                   TEXT PRIMARY KEY,
  uploader_user_id     TEXT NOT NULL REFERENCES users(id),
  purpose              TEXT NOT NULL CHECK (purpose IN ('official_video')),
  content_id           TEXT NOT NULL,
  series_id            TEXT REFERENCES series(id),
  declared_file_name   TEXT NOT NULL CHECK (length(declared_file_name) BETWEEN 1 AND 200),
  declared_mime        TEXT NOT NULL,
  declared_size        INTEGER NOT NULL CHECK (declared_size > 0),
  object_key           TEXT NOT NULL UNIQUE,
  upload_status        TEXT NOT NULL CHECK (upload_status IN
                         ('created','uploading','uploaded','validating','validated','rejected','failed','cancelled','expired')),
  multipart_upload_id  TEXT,
  part_size            INTEGER NOT NULL,
  part_count           INTEGER NOT NULL CHECK (part_count BETWEEN 1 AND 10000),
  actual_size          INTEGER,
  detected_format      TEXT,
  failure_reason       TEXT,
  expires_at           INTEGER NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX upload_sessions_user ON upload_sessions(uploader_user_id, upload_status);
CREATE INDEX upload_sessions_expiry ON upload_sessions(upload_status, expires_at);

CREATE TABLE upload_parts (
  upload_id    TEXT NOT NULL REFERENCES upload_sessions(id),
  part_number  INTEGER NOT NULL CHECK (part_number BETWEEN 1 AND 10000),
  etag         TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  uploaded_at  INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);

CREATE TABLE media_assets (
  id                 TEXT PRIMARY KEY,
  owner_user_id      TEXT NOT NULL REFERENCES users(id),
  purpose            TEXT NOT NULL CHECK (purpose IN ('official_video')),
  content_id         TEXT NOT NULL,
  series_id          TEXT REFERENCES series(id),
  source_upload_id   TEXT NOT NULL UNIQUE REFERENCES upload_sessions(id),
  storage_key        TEXT NOT NULL,
  original_name      TEXT NOT NULL,
  actual_format      TEXT NOT NULL,
  size_bytes         INTEGER NOT NULL,
  validation_status  TEXT NOT NULL CHECK (validation_status IN ('valid','invalid')),
  created_at         INTEGER NOT NULL
);
CREATE INDEX media_assets_content ON media_assets(content_id, created_at);

CREATE TABLE media_versions (
  id                       TEXT PRIMARY KEY,
  asset_id                 TEXT NOT NULL REFERENCES media_assets(id),
  job_id                   TEXT NOT NULL,
  recipe_key               TEXT NOT NULL,
  processing_status        TEXT NOT NULL CHECK (processing_status IN
                             ('not_required','queued','processing','validating','ready','failed','cancelled')),
  master_path              TEXT,
  duration_ms              INTEGER CHECK (duration_ms IS NULL OR duration_ms > 0),
  width                    INTEGER,
  height                   INTEGER,
  has_audio                INTEGER CHECK (has_audio IN (0,1)),
  qualities_json           TEXT NOT NULL DEFAULT '[]',
  protection_asset_status  TEXT NOT NULL DEFAULT 'none' CHECK (protection_asset_status IN ('none','ready')),
  failure_reason           TEXT,
  ready_at                 INTEGER,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
CREATE INDEX media_versions_asset ON media_versions(asset_id, created_at);
CREATE INDEX media_versions_job ON media_versions(job_id);
-- 已就绪版本不可改回其他状态，也不可改元数据（新处理输出必须新版本）
CREATE TRIGGER media_versions_ready_immutable BEFORE UPDATE ON media_versions
  WHEN OLD.processing_status = 'ready'
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE media_resources (
  id                TEXT PRIMARY KEY,
  media_version_id  TEXT NOT NULL REFERENCES media_versions(id),
  relative_path     TEXT NOT NULL CHECK (length(relative_path) BETWEEN 1 AND 200 AND relative_path NOT LIKE '%..%' AND substr(relative_path,1,1) != '/'),
  resource_type     TEXT NOT NULL CHECK (resource_type IN
                      ('master_playlist','variant_playlist','segment','init_segment','subtitle','key','poster','thumbnail')),
  storage_key       TEXT NOT NULL UNIQUE,
  mime              TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256            TEXT NOT NULL CHECK (length(sha256) = 64),
  uploaded_at       INTEGER,
  UNIQUE (media_version_id, relative_path)
);

CREATE TABLE service_principals (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  token_hash    TEXT NOT NULL UNIQUE,
  capabilities  TEXT NOT NULL,          -- JSON 数组，固定白名单：["media.process"]
  created_by    TEXT NOT NULL REFERENCES users(id),
  expires_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  revoked_by    TEXT REFERENCES users(id),
  last_used_at  INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE TABLE media_jobs (
  id                  TEXT PRIMARY KEY,
  asset_id            TEXT NOT NULL REFERENCES media_assets(id),
  recipe_key          TEXT NOT NULL CHECK (recipe_key IN ('hls_h264_v1')),
  status              TEXT NOT NULL CHECK (status IN
                        ('queued','claimed','uploading','validating','succeeded','failed','cancelled')),
  claimed_by          TEXT REFERENCES service_principals(id),
  lease_until         INTEGER,
  attempts            INTEGER NOT NULL DEFAULT 0,
  max_attempts        INTEGER NOT NULL DEFAULT 3,
  output_version_id   TEXT,
  progress_stage      TEXT,
  progress_percent    INTEGER CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  progress_reported_at INTEGER,
  error_code          TEXT,
  error_message       TEXT,
  requested_by        TEXT NOT NULL REFERENCES users(id),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX media_jobs_queue ON media_jobs(status, created_at);
CREATE INDEX media_jobs_asset ON media_jobs(asset_id, created_at);

-- ── 内容唯一主模型 ───────────────────────────────────────────
CREATE TABLE contents (
  id                     TEXT PRIMARY KEY,
  kind                   TEXT NOT NULL CHECK (kind IN ('official_episode','official_extra','fan_work','post')),
  origin                 TEXT NOT NULL CHECK (origin IN ('official','fan')),
  author_identity_id     TEXT NOT NULL REFERENCES public_identities(id),
  created_by             TEXT NOT NULL REFERENCES users(id),
  primary_series_id      TEXT REFERENCES series(id),
  publication_status     TEXT NOT NULL DEFAULT 'unpublished'
                           CHECK (publication_status IN ('unpublished','scheduled','published','suspended','archived')),
  published_revision_id  TEXT,
  published_at           INTEGER,
  is_demo                INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  CHECK (kind NOT IN ('official_episode','official_extra') OR origin = 'official'),
  CHECK (kind != 'fan_work' OR origin = 'fan'),
  CHECK (publication_status != 'published' OR published_revision_id IS NOT NULL),
  FOREIGN KEY (published_revision_id, id) REFERENCES content_revisions(id, content_id)
);
CREATE INDEX contents_listing ON contents(kind, publication_status, published_at, id);
CREATE INDEX contents_series ON contents(primary_series_id, kind);
-- 来源不能通过普通编辑修改
CREATE TRIGGER contents_origin_immutable BEFORE UPDATE OF origin, kind ON contents
  WHEN NEW.origin != OLD.origin OR NEW.kind != OLD.kind
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE episodes (
  id             TEXT PRIMARY KEY,
  content_id     TEXT NOT NULL UNIQUE REFERENCES contents(id),
  series_id      TEXT NOT NULL REFERENCES series(id),
  season_no      INTEGER NOT NULL DEFAULT 1 CHECK (season_no > 0),
  episode_no     INTEGER NOT NULL CHECK (episode_no > 0),
  display_title  TEXT CHECK (display_title IS NULL OR length(display_title) <= 60),
  created_at     INTEGER NOT NULL,
  UNIQUE (series_id, season_no, episode_no)
);
-- 集数只能指向官方正片，且主关联作品一致
CREATE TRIGGER episodes_kind_check BEFORE INSERT ON episodes
  WHEN NOT EXISTS (SELECT 1 FROM contents c WHERE c.id = NEW.content_id AND c.kind = 'official_episode' AND c.primary_series_id = NEW.series_id)
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER episodes_immutable BEFORE UPDATE OF content_id, series_id ON episodes
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE content_revisions (
  id                TEXT PRIMARY KEY,
  content_id        TEXT NOT NULL REFERENCES contents(id),
  revision_no       INTEGER NOT NULL CHECK (revision_no > 0),
  title             TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  synopsis          TEXT NOT NULL DEFAULT '' CHECK (length(synopsis) <= 500),
  body_text         TEXT NOT NULL DEFAULT '' CHECK (length(body_text) <= 5000),
  media_version_id  TEXT REFERENCES media_versions(id),
  access_mode       TEXT NOT NULL DEFAULT 'login' CHECK (access_mode IN ('public','login','member')),
  rights_source     TEXT NOT NULL DEFAULT 'undeclared' CHECK (rights_source IN ('undeclared','own_work','licensed')),
  ai_declaration    TEXT NOT NULL DEFAULT 'undeclared' CHECK (ai_declaration IN ('undeclared','none','ai_assisted','ai_generated')),
  review_status     TEXT NOT NULL DEFAULT 'draft'
                      CHECK (review_status IN ('draft','submitted','in_review','changes_requested','approved','rejected')),
  content_hash      TEXT,
  created_by        TEXT NOT NULL REFERENCES users(id),
  submitted_by      TEXT REFERENCES users(id),
  submitted_at      INTEGER,
  edit_version      INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (content_id, revision_no),
  UNIQUE (id, content_id)
);
-- 送审后内容字段不可原地修改（替换影片必须新版本并重新审核）
CREATE TRIGGER revisions_frozen_after_submit BEFORE UPDATE OF title, synopsis, body_text, media_version_id, access_mode, rights_source, ai_declaration ON content_revisions
  WHEN OLD.review_status != 'draft'
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE UNIQUE INDEX content_revisions_one_open ON content_revisions(content_id)
  WHERE review_status IN ('draft','submitted','in_review');

-- 参与编辑/提交该版本的人（防自审）
CREATE TABLE revision_participants (
  revision_id  TEXT NOT NULL REFERENCES content_revisions(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  role         TEXT NOT NULL CHECK (role IN ('creator','editor','submitter')),
  PRIMARY KEY (revision_id, user_id, role)
);

CREATE TABLE review_records (
  id             TEXT PRIMARY KEY,
  revision_id    TEXT NOT NULL REFERENCES content_revisions(id),
  decision       TEXT NOT NULL CHECK (decision IN ('approved','changes_requested','rejected')),
  reason         TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  reviewer_id    TEXT NOT NULL REFERENCES users(id),
  review_mode    TEXT NOT NULL CHECK (review_mode IN ('standard','single_operator')),
  content_hash   TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX review_records_revision ON review_records(revision_id, created_at);
CREATE TRIGGER review_records_no_update BEFORE UPDATE ON review_records BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER review_records_no_delete BEFORE DELETE ON review_records BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TABLE publication_jobs (
  id               TEXT PRIMARY KEY,
  content_id       TEXT NOT NULL REFERENCES contents(id),
  revision_id      TEXT NOT NULL REFERENCES content_revisions(id),
  publish_at       INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  lease_until      INTEGER,
  idempotency_key  TEXT NOT NULL UNIQUE,
  failure_code     TEXT,
  requested_by     TEXT NOT NULL REFERENCES users(id),
  reason           TEXT,
  executed_at      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  FOREIGN KEY (revision_id, content_id) REFERENCES content_revisions(id, content_id)
);
CREATE UNIQUE INDEX publication_jobs_one_pending ON publication_jobs(content_id) WHERE status IN ('pending','running');
CREATE INDEX publication_jobs_due ON publication_jobs(status, publish_at);

-- ── 播放 ─────────────────────────────────────────────────────
CREATE TABLE playback_sessions (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id),
  content_id         TEXT NOT NULL REFERENCES contents(id),
  revision_id        TEXT NOT NULL REFERENCES content_revisions(id),
  media_version_id   TEXT NOT NULL REFERENCES media_versions(id),
  purpose            TEXT NOT NULL CHECK (purpose IN ('watch','review_preview')),
  policy_version     INTEGER NOT NULL,
  protection_mode    TEXT NOT NULL CHECK (protection_mode IN ('basic_access','drm')),
  watermark_code     TEXT NOT NULL,
  current_expires_at INTEGER NOT NULL,
  refresh_count      INTEGER NOT NULL DEFAULT 0,
  revoked_at         INTEGER,
  revoke_reason      TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX playback_sessions_user ON playback_sessions(user_id, revoked_at, created_at);
CREATE INDEX playback_sessions_content ON playback_sessions(content_id, revoked_at);

CREATE TABLE watch_progress (
  user_id              TEXT NOT NULL REFERENCES users(id),
  content_id           TEXT NOT NULL REFERENCES contents(id),
  media_version_id     TEXT NOT NULL REFERENCES media_versions(id),
  position_ms          INTEGER NOT NULL CHECK (position_ms >= 0),
  duration_ms          INTEGER NOT NULL,
  playback_session_id  TEXT NOT NULL REFERENCES playback_sessions(id),
  session_created_at   INTEGER NOT NULL,
  sequence             INTEGER NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (user_id, content_id)
);
CREATE INDEX watch_progress_recent ON watch_progress(user_id, updated_at);
