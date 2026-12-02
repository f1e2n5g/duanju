-- 0020 微信表情商品：上传表情素材包（main-640 / banner / thumb-50）时自动拆包（站主 2026-11-21 确认方案）
--   sticker_keys：表情原图（JSON 数组，R2 键）。兑换后会员在“表情页”逐张查看、长按保存 / 一键存相册；
--   原图只通过有时效签名的网址提供，只发给已兑换且未作废的本人。
ALTER TABLE rewards ADD COLUMN sticker_keys TEXT NOT NULL DEFAULT '[]';
