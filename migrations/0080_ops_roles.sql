-- 0080：新增岗位 活动运营 / 小说编辑 / 播客听书运营（重建 role_assignments、staff_invitations 的 CHECK）
CREATE TABLE roles80_saved_role_assignments AS SELECT * FROM role_assignments;

CREATE TABLE roles80_saved_role_scopes AS SELECT * FROM role_scopes;

DROP TABLE role_scopes;

DROP TABLE role_assignments;

CREATE TABLE role_assignments (
  id             TEXT PRIMARY KEY,
  membership_id  TEXT NOT NULL REFERENCES staff_memberships(id),
  role_key       TEXT NOT NULL CHECK (role_key IN
                   ('owner','superadmin','content_editor','reviewer','community_moderator','intake_reviewer','support','auditor','event_operator','novel_editor','podcast_operator')),
  scope_mode     TEXT NOT NULL DEFAULT 'all' CHECK (scope_mode IN ('all','series')),
  valid_from     INTEGER NOT NULL,
  valid_until    INTEGER,
  granted_by     TEXT REFERENCES users(id),     -- 仅一次性 Owner 初始化为空
  grant_reason   TEXT NOT NULL,
  revoked_at     INTEGER,
  revoked_by     TEXT REFERENCES users(id),
  revoke_reason  TEXT,
  created_at     INTEGER NOT NULL,
  CHECK (role_key NOT IN ('owner','superadmin','intake_reviewer') OR scope_mode = 'all'),
  CHECK (role_key != 'owner' OR valid_until IS NULL)
);

INSERT INTO role_assignments SELECT * FROM roles80_saved_role_assignments;

DROP TABLE roles80_saved_role_assignments;

CREATE TABLE role_scopes (
  assignment_id  TEXT NOT NULL REFERENCES role_assignments(id),
  series_id      TEXT NOT NULL REFERENCES series(id),
  PRIMARY KEY (assignment_id, series_id)
);

INSERT INTO role_scopes SELECT * FROM roles80_saved_role_scopes;

DROP TABLE roles80_saved_role_scopes;

CREATE INDEX role_assignments_membership ON role_assignments(membership_id, revoked_at);

CREATE UNIQUE INDEX role_assignments_active_unique ON role_assignments(membership_id, role_key) WHERE revoked_at IS NULL;

CREATE TABLE roles80_saved_staff_invitations AS SELECT * FROM staff_invitations;

CREATE TABLE roles80_saved_staff_invitation_scopes AS SELECT * FROM staff_invitation_scopes;

DROP TABLE staff_invitation_scopes;

DROP TABLE staff_invitations;

CREATE TABLE staff_invitations (
  id                  TEXT PRIMARY KEY,
  token_hash          TEXT NOT NULL UNIQUE,
  kind                TEXT NOT NULL CHECK (kind IN ('staff','owner_bootstrap')),
  note                TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 100),
  role_key            TEXT NOT NULL CHECK (role_key IN
                        ('owner','superadmin','content_editor','reviewer','community_moderator','intake_reviewer','support','auditor','event_operator','novel_editor','podcast_operator')),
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
  CHECK (role_key NOT IN ('owner','superadmin','intake_reviewer') OR scope_mode = 'all')
);

INSERT INTO staff_invitations SELECT * FROM roles80_saved_staff_invitations;

DROP TABLE roles80_saved_staff_invitations;

CREATE TABLE staff_invitation_scopes (
  invitation_id  TEXT NOT NULL REFERENCES staff_invitations(id),
  series_id      TEXT NOT NULL REFERENCES series(id),
  PRIMARY KEY (invitation_id, series_id)
);

INSERT INTO staff_invitation_scopes SELECT * FROM roles80_saved_staff_invitation_scopes;

DROP TABLE roles80_saved_staff_invitation_scopes;

CREATE INDEX staff_invitations_open ON staff_invitations(used_at, revoked_at, expires_at);

CREATE TRIGGER last_owner_on_role_revoke BEFORE UPDATE OF revoked_at ON role_assignments
  WHEN OLD.role_key = 'owner' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'LAST_OWNER_PROTECTED')
    WHERE EXISTS (SELECT 1 FROM effective_owners WHERE assignment_id = OLD.id)
      AND NOT EXISTS (SELECT 1 FROM effective_owners WHERE assignment_id != OLD.id);
  END;

CREATE TRIGGER role_assignments_no_delete BEFORE DELETE ON role_assignments
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

CREATE TRIGGER role_assignments_immutable BEFORE UPDATE OF membership_id, role_key, scope_mode, granted_by, valid_from ON role_assignments
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
