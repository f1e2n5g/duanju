-- 0001 身份、会话、MFA、工作人员角色与范围、审计、幂等、限流
-- 时间字段：整数 UTC Unix 毫秒。ID：服务端生成的不透明字符串。
-- 本迁移只新增对象，不删除任何已有数据。

-- ── 通用批次守卫 ─────────────────────────────────────────────
-- D1 batch 是事务；但 UPDATE ... WHERE 影响 0 行不是错误。
-- 业务代码在关键条件写入后插入一行 batch_guard(code, ok)：ok=0 时触发器以固定错误码中止整个批次。
CREATE TABLE batch_guard (
  code TEXT NOT NULL,
  ok   INTEGER NOT NULL
);
CREATE TRIGGER batch_guard_version_conflict BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'VERSION_CONFLICT'
  BEGIN SELECT RAISE(ABORT, 'VERSION_CONFLICT'); END;
CREATE TRIGGER batch_guard_invalid_state BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'INVALID_STATE_TRANSITION'
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;
CREATE TRIGGER batch_guard_invitation_invalid BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'INVITATION_INVALID'
  BEGIN SELECT RAISE(ABORT, 'INVITATION_INVALID'); END;
CREATE TRIGGER batch_guard_owner_exists BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'OWNER_ALREADY_EXISTS'
  BEGIN SELECT RAISE(ABORT, 'OWNER_ALREADY_EXISTS'); END;
CREATE TRIGGER batch_guard_insufficient_points BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'INSUFFICIENT_POINTS'
  BEGIN SELECT RAISE(ABORT, 'INSUFFICIENT_POINTS'); END;
CREATE TRIGGER batch_guard_permission_denied BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code = 'PERMISSION_DENIED'
  BEGIN SELECT RAISE(ABORT, 'PERMISSION_DENIED'); END;
CREATE TRIGGER batch_guard_generic BEFORE INSERT ON batch_guard
  WHEN NEW.ok != 1 AND NEW.code NOT IN ('VERSION_CONFLICT','INVALID_STATE_TRANSITION','INVITATION_INVALID',
                                        'OWNER_ALREADY_EXISTS','INSUFFICIENT_POINTS','PERMISSION_DENIED')
  BEGIN SELECT RAISE(ABORT, 'GUARD_FAILED'); END;
CREATE TRIGGER batch_guard_cleanup AFTER INSERT ON batch_guard
  BEGIN DELETE FROM batch_guard; END;

-- ── 作品目录（角色范围需要真实外键，故先建立 series） ──────────
CREATE TABLE series (
  id                     TEXT PRIMARY KEY,
  slug                   TEXT NOT NULL UNIQUE CHECK (slug GLOB '[a-z0-9]*' AND length(slug) BETWEEN 1 AND 64),
  title                  TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  synopsis               TEXT NOT NULL DEFAULT '' CHECK (length(synopsis) <= 2000),
  cover_asset_id         TEXT,
  update_status          TEXT NOT NULL DEFAULT 'upcoming'
                           CHECK (update_status IN ('upcoming','ongoing','completed','paused')),
  planned_episode_count  INTEGER CHECK (planned_episode_count IS NULL OR planned_episode_count > 0),
  visibility             TEXT NOT NULL DEFAULT 'hidden' CHECK (visibility IN ('hidden','visible')),
  protection_override    TEXT NOT NULL DEFAULT 'inherit' CHECK (protection_override IN ('inherit','on','off')),
  sort_order             INTEGER NOT NULL DEFAULT 0,
  is_demo                INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  created_by             TEXT,
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

-- ── 普通用户身份 ─────────────────────────────────────────────
CREATE TABLE users (
  id                     TEXT PRIMARY KEY,
  login_name             TEXT NOT NULL,
  login_name_normalized  TEXT NOT NULL UNIQUE,
  password_hash          TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  auth_version           INTEGER NOT NULL DEFAULT 1,
  default_identity_id    TEXT,
  is_demo                INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE TABLE public_identities (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('personal','official_account')),
  owner_user_id    TEXT REFERENCES users(id),
  display_name     TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 30),
  avatar_asset_id  TEXT,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  version          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  CHECK ((kind = 'personal' AND owner_user_id IS NOT NULL) OR (kind = 'official_account' AND owner_user_id IS NULL))
);
CREATE UNIQUE INDEX public_identities_personal_owner ON public_identities(owner_user_id) WHERE kind = 'personal';

-- 公开官方徽章：与后台角色分离
CREATE TABLE official_badges (
  id                  TEXT PRIMARY KEY,
  public_identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  granted_by          TEXT NOT NULL REFERENCES users(id),
  grant_reason        TEXT NOT NULL CHECK (length(grant_reason) BETWEEN 1 AND 200),
  granted_at          INTEGER NOT NULL,
  revoked_by          TEXT REFERENCES users(id),
  revoke_reason       TEXT,
  revoked_at          INTEGER
);
CREATE UNIQUE INDEX official_badges_active ON official_badges(public_identity_id) WHERE revoked_at IS NULL;

-- 工作人员代理官方公开身份
CREATE TABLE identity_delegations (
  id                  TEXT PRIMARY KEY,
  staff_user_id       TEXT NOT NULL REFERENCES users(id),
  public_identity_id  TEXT NOT NULL REFERENCES public_identities(id),
  allowed_actions     TEXT NOT NULL,           -- 固定白名单的 JSON 数组，如 ["post.publish","comment.reply"]
  valid_from          INTEGER NOT NULL,
  valid_until         INTEGER,
  granted_by          TEXT NOT NULL REFERENCES users(id),
  revoked_at          INTEGER,
  created_at          INTEGER NOT NULL
);
CREATE INDEX identity_delegations_staff ON identity_delegations(staff_user_id, revoked_at);

-- ── 后台权限 ─────────────────────────────────────────────────
CREATE TABLE staff_memberships (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL UNIQUE REFERENCES users(id),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','removed')),
  joined_at   INTEGER NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE role_assignments (
  id             TEXT PRIMARY KEY,
  membership_id  TEXT NOT NULL REFERENCES staff_memberships(id),
  role_key       TEXT NOT NULL CHECK (role_key IN
                   ('owner','superadmin','content_editor','reviewer','community_moderator','support','auditor')),
  scope_mode     TEXT NOT NULL DEFAULT 'all' CHECK (scope_mode IN ('all','series')),
  valid_from     INTEGER NOT NULL,
  valid_until    INTEGER,
  granted_by     TEXT REFERENCES users(id),     -- 仅一次性 Owner 初始化为空
  grant_reason   TEXT NOT NULL,
  revoked_at     INTEGER,
  revoked_by     TEXT REFERENCES users(id),
  revoke_reason  TEXT,
  created_at     INTEGER NOT NULL,
  CHECK (role_key NOT IN ('owner','superadmin') OR scope_mode = 'all'),
  CHECK (role_key != 'owner' OR valid_until IS NULL)
);
CREATE INDEX role_assignments_membership ON role_assignments(membership_id, revoked_at);
CREATE UNIQUE INDEX role_assignments_active_unique ON role_assignments(membership_id, role_key) WHERE revoked_at IS NULL;

CREATE TABLE role_scopes (
  assignment_id  TEXT NOT NULL REFERENCES role_assignments(id),
  series_id      TEXT NOT NULL REFERENCES series(id),
  PRIMARY KEY (assignment_id, series_id)
);

CREATE TABLE permission_grants (
  id              TEXT PRIMARY KEY,
  membership_id   TEXT NOT NULL REFERENCES staff_memberships(id),
  permission_key  TEXT NOT NULL,
  scope_mode      TEXT NOT NULL DEFAULT 'all' CHECK (scope_mode IN ('all','series')),
  series_id       TEXT REFERENCES series(id),
  limit_value     INTEGER,
  valid_from      INTEGER NOT NULL,
  valid_until     INTEGER,
  granted_by      TEXT NOT NULL REFERENCES users(id),
  reason          TEXT NOT NULL,
  revoked_at      INTEGER,
  revoked_by      TEXT REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  CHECK ((scope_mode = 'all' AND series_id IS NULL) OR (scope_mode = 'series' AND series_id IS NOT NULL))
);
CREATE INDEX permission_grants_membership ON permission_grants(membership_id, revoked_at);

-- ── 邀请 ─────────────────────────────────────────────────────
CREATE TABLE staff_invitations (
  id                  TEXT PRIMARY KEY,
  token_hash          TEXT NOT NULL UNIQUE,
  kind                TEXT NOT NULL CHECK (kind IN ('staff','owner_bootstrap')),
  note                TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 100),
  role_key            TEXT NOT NULL CHECK (role_key IN
                        ('owner','superadmin','content_editor','reviewer','community_moderator','support','auditor')),
  scope_mode          TEXT NOT NULL DEFAULT 'all' CHECK (scope_mode IN ('all','series')),
  invited_by          TEXT REFERENCES users(id),
  expires_at          INTEGER NOT NULL,
  used_at             INTEGER,
  used_by_user_id     TEXT REFERENCES users(id),
  revoked_at          INTEGER,
  revoked_by          TEXT REFERENCES users(id),
  created_at          INTEGER NOT NULL,
  CHECK (kind != 'owner_bootstrap' OR (role_key = 'owner' AND invited_by IS NULL)),
  CHECK (kind != 'staff' OR invited_by IS NOT NULL),
  CHECK (role_key NOT IN ('owner','superadmin') OR scope_mode = 'all')
);
CREATE INDEX staff_invitations_open ON staff_invitations(used_at, revoked_at, expires_at);

CREATE TABLE staff_invitation_scopes (
  invitation_id  TEXT NOT NULL REFERENCES staff_invitations(id),
  series_id      TEXT NOT NULL REFERENCES series(id),
  PRIMARY KEY (invitation_id, series_id)
);

CREATE TABLE account_invitations (
  id                TEXT PRIMARY KEY,
  token_hash        TEXT NOT NULL UNIQUE,
  note              TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 100),
  invited_by        TEXT NOT NULL REFERENCES users(id),
  expires_at        INTEGER NOT NULL,
  used_at           INTEGER,
  used_by_user_id   TEXT REFERENCES users(id),
  revoked_at        INTEGER,
  is_demo           INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  created_at        INTEGER NOT NULL
);

-- ── 会话与 MFA ───────────────────────────────────────────────
CREATE TABLE sessions (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id),
  token_hash          TEXT NOT NULL UNIQUE,
  auth_level          TEXT NOT NULL CHECK (auth_level IN ('password','mfa')),
  auth_version        INTEGER NOT NULL,
  is_staff_session    INTEGER NOT NULL DEFAULT 0 CHECK (is_staff_session IN (0,1)),
  reauthenticated_at  INTEGER NOT NULL,
  created_at          INTEGER NOT NULL,
  last_seen_at        INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  revoked_at          INTEGER,
  revoke_reason       TEXT,
  device_summary      TEXT NOT NULL DEFAULT '' CHECK (length(device_summary) <= 120)
);
CREATE INDEX sessions_user ON sessions(user_id, revoked_at, expires_at);

CREATE TABLE mfa_credentials (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id),
  type               TEXT NOT NULL CHECK (type IN ('totp')),
  secret_ciphertext  TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending','confirmed','revoked')),
  last_used_step     INTEGER,
  confirmed_at       INTEGER,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX mfa_credentials_one_confirmed ON mfa_credentials(user_id) WHERE status = 'confirmed';

CREATE TABLE mfa_recovery_codes (
  id             TEXT PRIMARY KEY,
  credential_id  TEXT NOT NULL REFERENCES mfa_credentials(id),
  code_hash      TEXT NOT NULL UNIQUE,
  used_at        INTEGER
);

CREATE TABLE mfa_challenges (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  attempts     INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER,
  created_at   INTEGER NOT NULL
);

-- ── 有效 Owner 与最后 Owner 保护 ─────────────────────────────
-- 有效 Owner：未撤销的 owner 角色、在职工作人员、账号正常、已确认 MFA（具备后台登录资格）。
CREATE VIEW effective_owners AS
  SELECT ra.id AS assignment_id, sm.id AS membership_id, u.id AS user_id
  FROM role_assignments ra
  JOIN staff_memberships sm ON sm.id = ra.membership_id
  JOIN users u ON u.id = sm.user_id
  WHERE ra.role_key = 'owner'
    AND ra.revoked_at IS NULL
    AND sm.status = 'active'
    AND u.status = 'active'
    AND EXISTS (SELECT 1 FROM mfa_credentials m WHERE m.user_id = u.id AND m.status = 'confirmed');

CREATE TRIGGER last_owner_on_role_revoke BEFORE UPDATE OF revoked_at ON role_assignments
  WHEN OLD.role_key = 'owner' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'LAST_OWNER_PROTECTED')
    WHERE EXISTS (SELECT 1 FROM effective_owners WHERE assignment_id = OLD.id)
      AND NOT EXISTS (SELECT 1 FROM effective_owners WHERE assignment_id != OLD.id);
  END;

CREATE TRIGGER last_owner_on_membership_status BEFORE UPDATE OF status ON staff_memberships
  WHEN OLD.status = 'active' AND NEW.status != 'active'
  BEGIN
    SELECT RAISE(ABORT, 'LAST_OWNER_PROTECTED')
    WHERE EXISTS (SELECT 1 FROM effective_owners WHERE membership_id = OLD.id)
      AND NOT EXISTS (SELECT 1 FROM effective_owners WHERE membership_id != OLD.id);
  END;

CREATE TRIGGER last_owner_on_user_status BEFORE UPDATE OF status ON users
  WHEN OLD.status = 'active' AND NEW.status != 'active'
  BEGIN
    SELECT RAISE(ABORT, 'LAST_OWNER_PROTECTED')
    WHERE EXISTS (SELECT 1 FROM effective_owners WHERE user_id = OLD.id)
      AND NOT EXISTS (SELECT 1 FROM effective_owners WHERE user_id != OLD.id);
  END;

CREATE TRIGGER last_owner_on_mfa_revoke BEFORE UPDATE OF status ON mfa_credentials
  WHEN OLD.status = 'confirmed' AND NEW.status != 'confirmed'
  BEGIN
    SELECT RAISE(ABORT, 'LAST_OWNER_PROTECTED')
    WHERE EXISTS (SELECT 1 FROM effective_owners WHERE user_id = OLD.user_id)
      AND NOT EXISTS (SELECT 1 FROM effective_owners WHERE user_id != OLD.user_id);
  END;

-- 角色与成员记录保留历史：禁止物理删除
CREATE TRIGGER role_assignments_no_delete BEFORE DELETE ON role_assignments
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER staff_memberships_no_delete BEFORE DELETE ON staff_memberships
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER role_assignments_immutable BEFORE UPDATE OF membership_id, role_key, scope_mode, granted_by, valid_from ON role_assignments
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ── 审计（只追加） ───────────────────────────────────────────
CREATE TABLE audit_events (
  id                    TEXT PRIMARY KEY,
  actor_user_id         TEXT REFERENCES users(id),
  actor_principal_id    TEXT,
  actor_roles           TEXT NOT NULL DEFAULT '[]',
  action                TEXT NOT NULL,
  target_type           TEXT NOT NULL,
  target_id             TEXT,
  before_json           TEXT,
  after_json            TEXT,
  reason                TEXT,
  result                TEXT NOT NULL CHECK (result IN ('success','denied','failed')),
  single_operator       INTEGER NOT NULL DEFAULT 0 CHECK (single_operator IN (0,1)),
  request_id            TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX audit_events_time ON audit_events(created_at, id);
CREATE INDEX audit_events_actor ON audit_events(actor_user_id, created_at, id);
CREATE INDEX audit_events_target ON audit_events(target_type, target_id, created_at);
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

-- ── 幂等与限流 ───────────────────────────────────────────────
CREATE TABLE idempotency_records (
  actor_key        TEXT NOT NULL,
  operation        TEXT NOT NULL,
  idem_key         TEXT NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 128),
  request_hash     TEXT NOT NULL,
  resource_id      TEXT,
  response_status  INTEGER,
  response_body    TEXT,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  PRIMARY KEY (actor_key, operation, idem_key)
);

CREATE TABLE rate_limit_counters (
  bucket        TEXT NOT NULL,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
