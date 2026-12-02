-- 0078 答题赏历届存档（站主 2026-11-30）：每届结束后把活动设定与总统计冻结成一笔，原始作答/签纸纪录永久保留不删
--   前台 /quiz/history 列出历届；会员可看自己每届的成绩与撕到的奖；答案页可按届查询

CREATE TABLE quiz_editions (
  event_id     TEXT PRIMARY KEY,
  edition      INTEGER NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  starts_at    TEXT NOT NULL,
  ends_at      TEXT NOT NULL,
  badge_name   TEXT,
  config_json  TEXT NOT NULL,               -- 当届规则（题数、每日次数、过关奖励、签箱配比）
  stats_json   TEXT NOT NULL,               -- 冻结时的统计
  archived_at  INTEGER NOT NULL
);

INSERT INTO quiz_editions (event_id, edition, title, starts_at, ends_at, badge_name, config_json, stats_json, archived_at)
SELECT 'quiz-ichiban-2611', 1, 'WKKW 正片知识大挑战 × 一番赏', '2026-11-27T12:00:00+08:00', '2026-11-29T21:00:00+08:00', '答题赏·第一届全对',
  '{"question_count":20,"attempts_per_day":3,"pass_points":50,"pass_tickets":5,"box":{"A":6,"B":34,"C":160}}',
  json_object(
    'players',   (SELECT COUNT(DISTINCT user_id) FROM quiz_attempts WHERE event_id = 'quiz-ichiban-2611'),
    'attempts',  (SELECT COUNT(*) FROM quiz_attempts WHERE event_id = 'quiz-ichiban-2611'),
    'passed',    (SELECT COUNT(*) FROM quiz_pass_rewards WHERE event_id = 'quiz-ichiban-2611'),
    'tickets',   (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = 'quiz-ichiban-2611'),
    'torn',      (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = 'quiz-ichiban-2611' AND status = 'torn'),
    'tier_a',    (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = 'quiz-ichiban-2611' AND tier = 'A'),
    'tier_b',    (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = 'quiz-ichiban-2611' AND tier = 'B'),
    'tier_c',    (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = 'quiz-ichiban-2611' AND tier = 'C'),
    'boxes',     (SELECT COUNT(*) FROM ichiban_boxes WHERE event_id = 'quiz-ichiban-2611')
  ),
  CAST(strftime('%s','now') AS INTEGER) * 1000;
