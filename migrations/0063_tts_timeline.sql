-- 0063 听书文字同步（站主 2026-11-28）：记录整章 MP3 里每一段（约 600 字）的实际时长（毫秒，JSON 数组），
-- 阅读页据此算出每一句的开始时间，朗读到哪句就高亮哪句。旧记录为 NULL 时按整章时长按字数估算。
ALTER TABLE novel_chapter_audio ADD COLUMN parts_ms_json TEXT;
