-- Retire the role without erasing historical appointments or audit records.
CREATE TABLE retiring_intake_members AS
  SELECT DISTINCT membership_id FROM role_assignments
  WHERE role_key = 'intake_reviewer' AND revoked_at IS NULL;

INSERT INTO audit_events(id, action, target_type, target_id, reason, result, request_id, created_at)
SELECT 'aud_' || lower(hex(randomblob(16))), 'staff.role_revoked', 'staff_membership', membership_id,
       '站主要求撤销投稿审核员角色', 'success', 'migration_0035', unixepoch()*1000 FROM retiring_intake_members;

UPDATE sessions SET revoked_at=unixepoch()*1000, revoke_reason='role_changed'
WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM staff_memberships WHERE id IN (SELECT membership_id FROM retiring_intake_members));
UPDATE users SET auth_version=auth_version+1, updated_at=unixepoch()*1000
WHERE id IN (SELECT user_id FROM staff_memberships WHERE id IN (SELECT membership_id FROM retiring_intake_members));
UPDATE role_assignments SET revoked_at=unixepoch()*1000, revoke_reason='撤销投稿审核员角色'
WHERE role_key='intake_reviewer' AND revoked_at IS NULL;
UPDATE staff_memberships SET status=CASE WHEN EXISTS(
  SELECT 1 FROM role_assignments WHERE membership_id=staff_memberships.id AND revoked_at IS NULL
) THEN status ELSE 'removed' END, version=version+1, updated_at=unixepoch()*1000
WHERE id IN (SELECT membership_id FROM retiring_intake_members);
UPDATE staff_invitations SET revoked_at=unixepoch()*1000
WHERE role_key='intake_reviewer' AND used_at IS NULL AND revoked_at IS NULL;
DROP TABLE retiring_intake_members;

CREATE TRIGGER prevent_retired_intake_assignment BEFORE INSERT ON role_assignments
WHEN NEW.role_key='intake_reviewer' BEGIN SELECT RAISE(ABORT,'ROLE_RETIRED'); END;
CREATE TRIGGER prevent_retired_intake_invite BEFORE INSERT ON staff_invitations
WHEN NEW.role_key='intake_reviewer' BEGIN SELECT RAISE(ABORT,'ROLE_RETIRED'); END;
