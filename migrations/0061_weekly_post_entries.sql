-- 贴吧帖子报名每周必看（站主 2026-11-27）：发帖时可选择参加某一期；后台每期可设「贴吧榜只统计报名本期的帖子」。
-- 报名记录沿用 weekly_entries（content_id 唯一：每帖最多参加一期）。0 = 所有会员帖子都参加贴吧榜（原规则）。
ALTER TABLE weekly_issues ADD COLUMN post_entry_only INTEGER NOT NULL DEFAULT 0 CHECK (post_entry_only IN (0,1));
