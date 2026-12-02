CREATE TABLE night_media (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), post TEXT REFERENCES night_posts(id) ON DELETE SET NULL,
  mime TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL, position INTEGER,
  state TEXT NOT NULL CHECK(state IN ('uploading','pending','attached','discarded'))
);
CREATE INDEX night_media_post ON night_media(post,position);
CREATE INDEX night_media_owner ON night_media(owner,state,created);
CREATE TABLE night_unlocks(
  session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  member TEXT NOT NULL REFERENCES night_access(user_id) ON DELETE CASCADE,
  post TEXT NOT NULL REFERENCES night_posts(id) ON DELETE CASCADE,
  PRIMARY KEY(session,post)
);
CREATE TABLE night_comment_replies(comment TEXT PRIMARY KEY REFERENCES night_comments(id) ON DELETE CASCADE,parent TEXT REFERENCES night_comments(id) ON DELETE SET NULL);
CREATE TABLE night_comment_likes(comment TEXT NOT NULL REFERENCES night_comments(id) ON DELETE CASCADE,member TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(comment,member));
