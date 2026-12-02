CREATE TABLE member_levels_v2(user_id TEXT PRIMARY KEY REFERENCES users(id), level INTEGER NOT NULL CHECK(level BETWEEN 1 AND 20));
INSERT INTO member_levels_v2 SELECT user_id,level FROM member_level_overrides;
DROP TABLE member_level_overrides;
ALTER TABLE member_levels_v2 RENAME TO member_level_overrides;
