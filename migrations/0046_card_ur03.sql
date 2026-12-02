-- 0046 第一弹新增 UR「雪落之吻」（站主 2026-11-26 要求）：第三张 UR，限量 3 张，与另两张 UR 共享 0.2% 的 UR 概率
INSERT OR IGNORE INTO cards (id, series_id, code, rarity, title, episode_label, quote, story, supply, art_key, teaser_key, sort_order) VALUES
  ('s1-ur03', 's1', 'ur03', 'UR', '雪落之吻', '第18集', '我想这么干，很久了。', '礼盒还没合上，那个一米九的闷葫芦先低下了头。雪落在睫毛上，赵凯忘了骂人，也忘了呼吸。', 3, 'cards/s1/ur03.d4a26241b0.webp', 'cards/s1/ur03.t.webp', 41);
