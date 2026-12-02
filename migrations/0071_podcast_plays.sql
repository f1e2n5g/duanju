-- 播客收听记录：同一位听众每天每期只算 1 次，用来算周榜（按近 7 天收听人次排序）
CREATE TABLE podcast_plays (
  podcast_id TEXT NOT NULL REFERENCES podcasts(id),
  viewer_key TEXT NOT NULL,
  business_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (podcast_id, viewer_key, business_date)
);
CREATE INDEX podcast_plays_date ON podcast_plays(business_date, podcast_id);
