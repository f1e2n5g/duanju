-- Restore new appointments only; revoked assignments and invitations stay revoked.
DROP TRIGGER prevent_retired_intake_assignment;
DROP TRIGGER prevent_retired_intake_invite;
