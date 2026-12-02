-- Admission is attached to the account, including membership writes from invite and approval routes.
CREATE TRIGGER adult_group_insert_guard BEFORE INSERT ON chat_members
WHEN NEW.conv_id='cv_adult_verified' AND NEW.left_at IS NULL
AND NOT EXISTS(SELECT 1 FROM adult_chat_access WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'adult verification required'); END;
CREATE TRIGGER adult_group_update_guard BEFORE UPDATE ON chat_members
WHEN NEW.conv_id='cv_adult_verified' AND NEW.left_at IS NULL
AND NOT EXISTS(SELECT 1 FROM adult_chat_access WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'adult verification required'); END;
CREATE TRIGGER adult_group_revoke AFTER DELETE ON adult_chat_access BEGIN
 UPDATE chat_members SET left_at=unixepoch()*1000 WHERE conv_id='cv_adult_verified' AND user_id=OLD.user_id AND left_at IS NULL;
 UPDATE chat_conversations SET member_count=(SELECT count(*) FROM chat_members WHERE conv_id='cv_adult_verified' AND left_at IS NULL) WHERE id='cv_adult_verified';
END;
