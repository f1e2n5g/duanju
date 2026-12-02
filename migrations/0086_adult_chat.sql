CREATE TABLE adult_chat_access (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  reviewer TEXT NOT NULL REFERENCES users(id),
  reviewed_at INTEGER NOT NULL
);
CREATE TABLE adult_chat_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id TEXT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE adult_chat_reports(
  seq INTEGER NOT NULL REFERENCES adult_chat_messages(seq),
  reporter TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  PRIMARY KEY(seq,reporter)
);
ALTER TABLE adult_chat_messages ADD COLUMN recalled_at INTEGER;
