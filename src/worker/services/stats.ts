import { businessDate } from "../lib/time";

/**
 * 计一次观看 / 分享：同一观众同一业务日对同一内容只计一次。
 * 返回三条语句，需放在同一 batch：确保统计行存在 → 尝试写入去重标记 → 按上一条实际插入行数（changes()）累加。
 */
export function recordEventStmts(db: D1Database, contentId: string, event: "view" | "share", viewerKey: string, now: number): D1PreparedStatement[] {
  const col = event === "view" ? "views" : "shares";
  return [
    db.prepare(`INSERT OR IGNORE INTO content_stats (content_id, views, shares, updated_at) VALUES (?1, 0, 0, ?2)`).bind(contentId, now),
    db.prepare(`INSERT OR IGNORE INTO content_event_marks (content_id, event, viewer_key, business_date) VALUES (?1, ?2, ?3, ?4)`).bind(contentId, event, viewerKey, businessDate(now)),
    db.prepare(`UPDATE content_stats SET ${col} = ${col} + changes(), updated_at = ?2 WHERE content_id = ?1`).bind(contentId, now),
  ];
}
