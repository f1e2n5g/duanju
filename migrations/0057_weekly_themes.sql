-- 每周必看改为后台排期（站主 2026-11-27）：每一期可设主题、说明、统计开始时间与结算时间；
-- 结算时间一到自动结算、公布并发积分。投稿二创时可选择参加某一期主题（weekly_entries）。
-- status：planned = 已排期未结算；published = 已结算公布。planned 的 settled_at 为 0、published_at 为 NULL；publish_at 即结算时间。
ALTER TABLE weekly_issues ADD COLUMN status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('planned','published'));
ALTER TABLE weekly_issues ADD COLUMN theme_title TEXT NOT NULL DEFAULT '' CHECK (length(theme_title) <= 30);
ALTER TABLE weekly_issues ADD COLUMN theme_desc TEXT NOT NULL DEFAULT '' CHECK (length(theme_desc) <= 300);
ALTER TABLE weekly_issues ADD COLUMN start_at INTEGER;
ALTER TABLE weekly_issues ADD COLUMN theme_only INTEGER NOT NULL DEFAULT 0 CHECK (theme_only IN (0,1));
ALTER TABLE weekly_issues ADD COLUMN created_by TEXT;
CREATE INDEX weekly_issues_status ON weekly_issues(status, publish_at);

-- 旧规则下“已结算待公告”的期改回排期，到结算时间按新规则重新结算
DELETE FROM weekly_issue_items WHERE issue_id IN (SELECT id FROM weekly_issues WHERE published_at IS NULL);
UPDATE weekly_issues SET status = 'planned', settled_at = 0, item_count = 0 WHERE published_at IS NULL;
UPDATE weekly_issues SET start_at = publish_at - 7 * 86400000 WHERE start_at IS NULL;

-- 作品报名主题：每件作品最多参加一期
CREATE TABLE weekly_entries (
  content_id  TEXT PRIMARY KEY,
  issue_id    TEXT NOT NULL REFERENCES weekly_issues(id),
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX weekly_entries_issue ON weekly_entries(issue_id);

-- 结算前由工作人员标记“不参加本期”（如刷量）
CREATE TABLE weekly_exclusions (
  issue_id     TEXT NOT NULL REFERENCES weekly_issues(id),
  content_id   TEXT NOT NULL,
  reason       TEXT NOT NULL,
  excluded_by  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (issue_id, content_id)
);
