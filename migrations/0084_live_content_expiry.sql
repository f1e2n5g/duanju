CREATE INDEX IF NOT EXISTS playback_sessions_live_content_expiry ON playback_sessions(content_id,current_expires_at,user_id,anon_key) WHERE revoked_at IS NULL AND purpose='watch';
