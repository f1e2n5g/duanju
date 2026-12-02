-- 0044 弹幕（站主 2026-11-26 要求，对标哔哩哔哩）
--   正片、花絮、二创（所有 contents）都可发弹幕；按视频时间点出现，滚动 / 顶部 / 底部三种位置，可选颜色。
--   发送沿用评论规则：评论总开关、禁言、评论需验证邮箱；另有独立频率限制。
--   本人可删除自己的弹幕；工作人员（community.moderate）可隐藏任意弹幕，操作写入审计。

CREATE TABLE danmaku (
  id          TEXT PRIMARY KEY,
  content_id  TEXT NOT NULL REFERENCES contents(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  t_ms        INTEGER NOT NULL CHECK (t_ms >= 0 AND t_ms <= 86400000),
  body_text   TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 50),
  mode        INTEGER NOT NULL DEFAULT 0 CHECK (mode IN (0, 1, 2)),          -- 0 滚动 / 1 顶部 / 2 底部
  color       INTEGER NOT NULL DEFAULT 16777215 CHECK (color BETWEEN 0 AND 16777215),
  status      TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','deleted','hidden')),
  hidden_by   TEXT REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX danmaku_content ON danmaku(content_id, status, created_at);
CREATE INDEX danmaku_user ON danmaku(user_id, created_at);
CREATE INDEX danmaku_recent ON danmaku(status, created_at);
CREATE TRIGGER danmaku_no_delete BEFORE DELETE ON danmaku BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY'); END;
