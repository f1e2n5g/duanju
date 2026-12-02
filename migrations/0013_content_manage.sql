-- 0013 作品与集数管理（站主 2026-11-20 要求）：
--   1) 官方内容可在“正片”与“花絮/预告/幕后”之间改类型；花絮类细分 extra_type。
--   2) 站主/超管可彻底删除官方内容与整部作品（连同影片、评论、统计）。
--      审核记录、社区处置记录原为只追加；删除只在同一批次写入 purge_guard 后允许，
--      批次结束前清空 purge_guard，操作本身记入 audit_events（仍不可删）。

ALTER TABLE contents ADD COLUMN extra_type TEXT CHECK (extra_type IS NULL OR extra_type IN ('bloopers','trailer','behind'));
UPDATE contents SET extra_type = 'bloopers' WHERE kind = 'official_extra';

-- 来源仍不可改；类型只允许在官方正片 ↔ 官方花絮类之间切换
DROP TRIGGER contents_origin_immutable;
CREATE TRIGGER contents_origin_immutable BEFORE UPDATE OF origin, kind ON contents
  WHEN NEW.origin != OLD.origin
    OR (NEW.kind != OLD.kind AND NOT (OLD.kind IN ('official_episode','official_extra') AND NEW.kind IN ('official_episode','official_extra')))
  BEGIN SELECT RAISE(ABORT, 'INVALID_STATE_TRANSITION'); END;

CREATE TABLE purge_guard (
  id          TEXT PRIMARY KEY,
  target_id   TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

DROP TRIGGER review_records_no_delete;
CREATE TRIGGER review_records_no_delete BEFORE DELETE ON review_records
  WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;

DROP TRIGGER moderation_actions_no_delete;
CREATE TRIGGER moderation_actions_no_delete BEFORE DELETE ON moderation_actions
  WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
