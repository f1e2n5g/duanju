-- 0021 签到加倍活动（站主 2026-11-21 要求：11/22–11/28 连续 7 天签到积分加倍）
--   活动期间（北京时间业务日期，起止都含）签到的每日积分与连续奖励都乘以倍数；同一天有多个活动时取最高倍数。
--   活动只能建立和取消，不改写已发放的签到记录。
CREATE TABLE checkin_boosts (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  start_date  TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  end_date    TEXT NOT NULL CHECK (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  multiplier  INTEGER NOT NULL CHECK (multiplier BETWEEN 2 AND 5),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  created_by  TEXT REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (end_date >= start_date)
);
CREATE INDEX checkin_boosts_dates ON checkin_boosts(status, start_date, end_date);

-- 签到记录注明当天适用的加倍活动（审计用）
ALTER TABLE check_ins ADD COLUMN boost_id TEXT REFERENCES checkin_boosts(id);
