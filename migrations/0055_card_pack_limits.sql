-- 0055 卡包活动限量（站主 2026-11-27 要求）
--   pack_limit：本弹累计最多卖几包（含活动前已卖出的包），NULL = 不限；卖满即对会员显示“已售完”
--   daily_user_limit：每位会员每天（北京时间）最多开几包，NULL = 不限
--   开包批次内用 batch_guard 再确认一次，并发也不会超卖
ALTER TABLE card_series ADD COLUMN pack_limit INTEGER CHECK (pack_limit IS NULL OR pack_limit BETWEEN 1 AND 10000000);
ALTER TABLE card_series ADD COLUMN daily_user_limit INTEGER CHECK (daily_user_limit IS NULL OR daily_user_limit BETWEEN 1 AND 1000);
CREATE INDEX IF NOT EXISTS card_packs_series_time ON card_packs(series_id, created_at);
