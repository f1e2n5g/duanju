-- 0047 小说作者外部链接（站主 2026-11-26 要求）：点作者名跳到作者站外主页，并显示一句引导文字
ALTER TABLE novels ADD COLUMN author_link_url TEXT NOT NULL DEFAULT '' CHECK (length(author_link_url) <= 300);
ALTER TABLE novels ADD COLUMN author_link_note TEXT NOT NULL DEFAULT '' CHECK (length(author_link_note) <= 60);
UPDATE novels SET author_link_url = 'https://v.douyin.com/iByk3E4bco0/', author_link_note = '记得到塔老师的抖音页关注➕哟～'
 WHERE id = 'nv_y48fy1igbdcsmcla6lzkgkvhu9';
