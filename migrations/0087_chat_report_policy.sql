CREATE TABLE chat_report_policy(id INTEGER PRIMARY KEY CHECK(id=1),hide INTEGER NOT NULL,show_name INTEGER NOT NULL,threshold INTEGER NOT NULL,days INTEGER NOT NULL);
INSERT INTO chat_report_policy VALUES(1,1,1,3,3);
CREATE TABLE chat_report_strikes(message_key TEXT PRIMARY KEY,sender TEXT NOT NULL,created INTEGER NOT NULL);
CREATE INDEX chat_strikes_sender ON chat_report_strikes(sender);
ALTER TABLE chat_messages ADD COLUMN report_notice TEXT;
ALTER TABLE adult_chat_messages ADD COLUMN report_notice TEXT;
CREATE TABLE chat_report_mutes(sender TEXT PRIMARY KEY,until_ms INTEGER NOT NULL);
CREATE TABLE chat_patrol_cases(id TEXT PRIMARY KEY,room TEXT NOT NULL,seq INTEGER NOT NULL,note TEXT NOT NULL,created INTEGER NOT NULL,closed INTEGER,UNIQUE(room,seq));
CREATE TRIGGER chat_report_threshold AFTER INSERT ON chat_report_strikes
WHEN (SELECT threshold>0 AND (SELECT count(*) FROM chat_report_strikes WHERE sender=NEW.sender)%NULLIF(threshold,0)=0 FROM chat_report_policy)
BEGIN
 INSERT INTO chat_report_mutes VALUES(NEW.sender,NEW.created+86400000*(SELECT days FROM chat_report_policy)) ON CONFLICT(sender) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms);
END;
CREATE TRIGGER chat_report_received AFTER INSERT ON chat_reports BEGIN
 INSERT OR IGNORE INTO chat_report_strikes SELECT 'chat:'||id,sender_id,NEW.created_at FROM chat_messages WHERE id=NEW.message_id;
 UPDATE chat_messages SET recalled_at=NEW.created_at,report_notice=(SELECT CASE WHEN show_name THEN coalesce(p.display_name,'会员') ELSE '会员' END FROM chat_report_policy JOIN users u ON u.id=NEW.reporter_id LEFT JOIN public_identities p ON p.id=u.default_identity_id)
 WHERE id=NEW.message_id AND recalled_at IS NULL AND (SELECT hide FROM chat_report_policy);
 UPDATE chat_conversations SET last_preview='消息因举报已移除' WHERE id=NEW.conv_id AND last_seq=(SELECT seq FROM chat_messages WHERE id=NEW.message_id AND report_notice IS NOT NULL);
END;
CREATE TRIGGER adult_report_received AFTER INSERT ON adult_chat_reports BEGIN
 INSERT OR IGNORE INTO chat_report_strikes SELECT 'adult:'||seq,sender_id,unixepoch()*1000 FROM adult_chat_messages WHERE seq=NEW.seq;
 UPDATE adult_chat_messages SET recalled_at=unixepoch()*1000,report_notice=(SELECT CASE WHEN show_name THEN coalesce(p.display_name,'会员') ELSE '会员' END FROM chat_report_policy JOIN users u ON u.id=NEW.reporter LEFT JOIN public_identities p ON p.id=u.default_identity_id)
 WHERE seq=NEW.seq AND recalled_at IS NULL AND (SELECT hide FROM chat_report_policy);
END;
