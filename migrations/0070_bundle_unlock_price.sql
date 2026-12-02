-- 组合包解锁后单买卡包的价格；表情的划线原价
ALTER TABLE card_series ADD COLUMN unlocked_pack_cost INTEGER;
ALTER TABLE rewards ADD COLUMN list_cost INTEGER;
