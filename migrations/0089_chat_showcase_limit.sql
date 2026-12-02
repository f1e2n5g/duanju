-- Count sent card messages, including recalls and forwards, across all conversations.
CREATE INDEX chat_showcase_sender_time ON chat_messages(sender_id,created_at)
WHERE kind='share' AND json_extract(meta_json,'$.share.type')='card';

CREATE TRIGGER chat_showcase_daily_limit BEFORE INSERT ON chat_messages
WHEN NEW.kind='share' AND json_extract(NEW.meta_json,'$.share.type')='card'
AND (SELECT count(*) FROM chat_messages WHERE sender_id=NEW.sender_id
 AND kind='share' AND json_extract(meta_json,'$.share.type')='card'
 AND created_at >= ((NEW.created_at+28800000)/86400000)*86400000-28800000
 AND created_at < ((NEW.created_at+28800000)/86400000+1)*86400000-28800000) >= 3
BEGIN SELECT RAISE(ABORT,'showcase_daily_limit'); END;
