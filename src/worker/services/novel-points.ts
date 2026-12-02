import type { Env } from "../env";
import { businessDate, DAY, nowMs } from "../lib/time";
import { loadSettings } from "./settings";
import { COUNT_CAP, dayStartOf, grantActivityPoints } from "./engagement";

/**
 * 小说积分任务（站主 2026-11-26 核准）：
 * - 阅读：每天读满 N 章（每章打开满 30 秒且读到 80%）奖励一次。
 * - 书评：公开且至少 10 个字的书评，每条奖励，每天有上限。
 * - 同人小说章节：会员（fan）作品章节公开后奖励作者，每章一次，每天有上限，字数有下限。
 * 来源键 novel:read:/novel:comment:/novel:chapter: 保证同一件事只奖励一次；流水类型沿用 activity_reward。
 * 书评与章节奖励由定时任务补发（审核通过的也能拿到），只处理上线之后的新内容，不追溯旧内容。
 */
export const NOVEL_POINTS_START = Date.UTC(2026, 10, 26, 15, 0, 0); // 北京时间 2026-11-26 23:00
const READ_MIN_MS = 30_000;
const READ_MIN_RATIO = 0.8;
const COMMENT_MIN_CHARS = 10;

/** 打开章节时记一笔（只记第一次） */
export async function markChapterOpened(db: D1Database, userId: string, chapterId: string) {
  await db.prepare(`INSERT OR IGNORE INTO novel_chapter_reads (user_id, chapter_id, opened_at) VALUES (?1, ?2, ?3)`).bind(userId, chapterId, nowMs()).run();
}

/** 同步阅读进度时：满足条件就记为读完，并检查当天是否达到阅读奖励 */
export async function onReadProgress(env: Env, userId: string, chapterId: string, ratio: number): Promise<{ awarded: number } | null> {
  if (ratio < READ_MIN_RATIO) return null;
  const db = env.DB;
  const now = nowMs();
  const today = businessDate(now);
  const upd = await db
    .prepare(`UPDATE novel_chapter_reads SET completed_at = ?3, completed_date = ?4 WHERE user_id = ?1 AND chapter_id = ?2 AND completed_at IS NULL AND opened_at <= ?5`)
    .bind(userId, chapterId, now, today, now - READ_MIN_MS)
    .run();
  if (upd.meta.changes !== 1) return null;
  const { values: s } = await loadSettings(db);
  const pts = s["points.novel_read_reward"];
  const need = s["points.novel_read_chapters"];
  if (pts <= 0) return null;
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM novel_chapter_reads WHERE user_id = ?1 AND completed_date = ?2`).bind(userId, today).first<{ n: number }>();
  if ((n?.n ?? 0) < need) return null;
  const ok = await grantActivityPoints(env, {
    userId,
    points: pts,
    sourceKey: `novel:read:${userId}:${today}`,
    reason: `今日读满 ${need} 章`,
    cap: { sql: `1 = 1 OR ?2 IS NULL`, params: [userId] },
    notify: { title: `阅读奖励 +${pts} 积分`, body: `今天读满 ${need} 章，明天继续来看吧`, link: "/rewards" },
  });
  return ok ? { awarded: pts } : null;
}

/** 补发书评与同人章节奖励（定时任务每 5 分钟；发书评后也会立即针对该会员跑一次） */
export async function awardNovelActivity(env: Env, onlyUserId?: string): Promise<number> {
  const db = env.DB;
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  const since = Math.max(NOVEL_POINTS_START, now - 2 * DAY);
  const dayStart = dayStartOf(now);
  let awarded = 0;

  if (s["points.novel_comment_reward"] > 0) {
    const rows = await db
      .prepare(
        `SELECT cm.id, cm.user_id, n.title FROM novel_comments cm JOIN novels n ON n.id = cm.novel_id
         WHERE cm.status = 'published' AND cm.created_at >= ?1 AND length(trim(cm.body_text)) >= ?2 ${onlyUserId ? "AND cm.user_id = ?3" : ""}
           AND NOT EXISTS (SELECT 1 FROM points_ledger pl WHERE pl.source_key = 'novel:comment:' || cm.id)
         ORDER BY cm.created_at LIMIT 100`,
      )
      .bind(...(onlyUserId ? [since, COMMENT_MIN_CHARS, onlyUserId] : [since, COMMENT_MIN_CHARS]))
      .all<{ id: string; user_id: string; title: string }>();
    for (const r of rows.results) {
      const ok = await grantActivityPoints(env, {
        userId: r.user_id,
        points: s["points.novel_comment_reward"],
        sourceKey: `novel:comment:${r.id}`,
        reason: `书评《${r.title}》`,
        cap: { sql: COUNT_CAP, params: [r.user_id, "novel:comment:%", dayStart, s["points.novel_comment_daily_max"]] },
      });
      if (ok) awarded++;
    }
  }

  if (s["points.novel_chapter_reward"] > 0) {
    const rows = await db
      .prepare(
        `SELECT nc.id, nc.chapter_no, n.id AS novel_id, n.title, n.author_user_id FROM novel_chapters nc JOIN novels n ON n.id = nc.novel_id
         WHERE n.origin = 'fan' AND n.publication_status = 'published' AND nc.status = 'published' AND nc.published_at >= ?1
           AND length(nc.body_text) >= ?2 ${onlyUserId ? "AND n.author_user_id = ?3" : ""}
           AND NOT EXISTS (SELECT 1 FROM points_ledger pl WHERE pl.source_key = 'novel:chapter:' || nc.id)
         ORDER BY nc.published_at LIMIT 100`,
      )
      .bind(...(onlyUserId ? [since, s["points.novel_chapter_min_chars"], onlyUserId] : [since, s["points.novel_chapter_min_chars"]]))
      .all<{ id: string; chapter_no: number; novel_id: string; title: string; author_user_id: string }>();
    for (const r of rows.results) {
      const pts = s["points.novel_chapter_reward"];
      const ok = await grantActivityPoints(env, {
        userId: r.author_user_id,
        points: pts,
        sourceKey: `novel:chapter:${r.id}`,
        reason: `同人小说《${r.title}》第 ${r.chapter_no} 章公开`,
        cap: { sql: COUNT_CAP, params: [r.author_user_id, "novel:chapter:%", dayStart, s["points.novel_chapter_daily_max"]] },
        notify: { title: `创作奖励 +${pts} 积分`, body: `《${r.title}》第 ${r.chapter_no} 章已公开`, link: `/novels/${r.novel_id}` },
      });
      if (ok) awarded++;
    }
  }
  return awarded;
}
