CREATE TABLE night_access(user_id TEXT PRIMARY KEY REFERENCES users(id), adult_at INTEGER);
CREATE TABLE night_posts(id TEXT PRIMARY KEY, author TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, body TEXT NOT NULL, password_hash TEXT, expires INTEGER, created INTEGER NOT NULL);
CREATE INDEX night_expiry ON night_posts(expires);
CREATE TABLE night_comments(id TEXT PRIMARY KEY, post TEXT NOT NULL REFERENCES night_posts(id) ON DELETE CASCADE, author TEXT NOT NULL REFERENCES users(id), body TEXT NOT NULL);
CREATE TABLE night_likes(post TEXT NOT NULL REFERENCES night_posts(id) ON DELETE CASCADE, member TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(post,member));
CREATE TABLE night_reports(id TEXT PRIMARY KEY, post TEXT NOT NULL, member TEXT NOT NULL REFERENCES users(id), reason TEXT NOT NULL, snapshot TEXT NOT NULL, UNIQUE(post,member));
