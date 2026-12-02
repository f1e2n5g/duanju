import type { Env } from "../env";
import { DAY } from "../lib/time";

/**
 * 即时在线人数（站主 2026-11-21）
 * - 正在观看：有效的观看会话（每 30 秒续签，令牌 60 秒到期；到期未续签 = 已离开）。同一人开多个分页只算一次。
 * - 在线：最近 PRESENCE_WINDOW_MS 内回报过的页面访客，加上正在观看的人（去重）。
 */
export const PRESENCE_WINDOW_MS = 150_000; // 页面每 60 秒回报一次，留一次漏报的余量
export const PRESENCE_PING_MS = 60_000;

/** 观看会话归属的访客键（与 presence.visitor_key 同一口径） */
const VIEWER_KEY = `CASE WHEN ps.user_id IS NOT NULL THEN 'u:' || ps.user_id ELSE 'a:' || ps.anon_key END`;
/** 必须与 0025 的部分索引条件一致，才能只扫有效会话 */
const LIVE_WHERE = `ps.revoked_at IS NULL AND ps.purpose = 'watch' AND ps.current_expires_at > ?1`;

export interface LiveCounts {
  content: number;
  series: number;
}

/** 某一集（及所属作品）此刻正在观看的人数 */
export async function liveForContent(db: D1Database, contentId: string, now: number): Promise<LiveCounts> {
  const r = await db
    .prepare(
      `SELECT
         (SELECT COUNT(DISTINCT ${VIEWER_KEY}) FROM playback_sessions ps WHERE ${LIVE_WHERE} AND ps.content_id = ?2) AS content,
         (SELECT COUNT(DISTINCT ${VIEWER_KEY}) FROM playback_sessions ps JOIN contents c ON c.id = ps.content_id
           WHERE ${LIVE_WHERE} AND c.kind IN ('official_episode','official_extra')
             AND c.primary_series_id = (SELECT primary_series_id FROM contents WHERE id = ?2)) AS series`,
    )
    .bind(now, contentId)
    .first<{ content: number; series: number | null }>();
  return { content: r?.content ?? 0, series: r?.series ?? r?.content ?? 0 };
}

/** 一部作品此刻正在观看的人数，以及每一集的人数 */
export async function liveForSeries(db: D1Database, seriesId: string, now: number) {
  const rows = await db
    .prepare(
      `SELECT ps.content_id, COUNT(DISTINCT ${VIEWER_KEY}) AS n, GROUP_CONCAT(DISTINCT ${VIEWER_KEY}) AS keys
       FROM playback_sessions ps JOIN contents c ON c.id = ps.content_id
       WHERE ${LIVE_WHERE} AND c.kind IN ('official_episode','official_extra') AND c.primary_series_id = ?2 GROUP BY ps.content_id`,
    )
    .bind(now, seriesId)
    .all<{ content_id: string; n: number; keys: string | null }>();
  const people = new Set<string>();
  const contents: Record<string, number> = {};
  for (const r of rows.results) {
    contents[r.content_id] = r.n;
    for (const k of (r.keys ?? "").split(",")) if (k) people.add(k);
  }
  return { watching: people.size, contents };
}

/** 后台：全站此刻在线 */
export async function liveOverview(db: D1Database, now: number) {
  const since = now - PRESENCE_WINDOW_MS;
  const [totals, pages, watching] = await db.batch([
    db
      .prepare(
        `WITH v AS (
           SELECT visitor_key AS k FROM presence WHERE last_seen > ?2
           UNION SELECT ${VIEWER_KEY} FROM playback_sessions ps WHERE ${LIVE_WHERE}
         ),
         w AS (SELECT DISTINCT ${VIEWER_KEY} AS k FROM playback_sessions ps WHERE ${LIVE_WHERE})
         SELECT (SELECT COUNT(*) FROM v) AS online,
                (SELECT COUNT(*) FROM v WHERE k LIKE 'u:%') AS members,
                (SELECT COUNT(*) FROM w) AS watching,
                (SELECT COUNT(*) FROM v JOIN staff_memberships m ON 'u:' || m.user_id = v.k WHERE m.status = 'active') AS staff`,
      )
      .bind(now, since),
    // 不在看剧的访客停在哪一类页面
    db
      .prepare(
        `SELECT p.page, COUNT(*) AS n FROM presence p
         WHERE p.last_seen > ?2 AND NOT EXISTS (
           SELECT 1 FROM playback_sessions ps WHERE ${LIVE_WHERE} AND (${VIEWER_KEY}) = p.visitor_key)
         GROUP BY p.page ORDER BY n DESC`,
      )
      .bind(now, since),
    db
      .prepare(
        `SELECT ps.content_id, c.kind, c.extra_type, c.primary_series_id AS series_id, s.title AS series_title, e.episode_no, cr.title,
                COUNT(DISTINCT ${VIEWER_KEY}) AS n
         FROM playback_sessions ps JOIN contents c ON c.id = ps.content_id
         LEFT JOIN series s ON s.id = c.primary_series_id
         LEFT JOIN episodes e ON e.content_id = c.id
         LEFT JOIN content_revisions cr ON cr.id = c.published_revision_id
         WHERE ${LIVE_WHERE}
         GROUP BY ps.content_id ORDER BY n DESC LIMIT 50`,
      )
      .bind(now),
  ]);
  return {
    totals: (totals!.results[0] ?? { online: 0, members: 0, watching: 0, staff: 0 }) as { online: number; members: number; watching: number; staff: number },
    pages: pages!.results as Array<{ page: string; n: number }>,
    watching: watching!.results as Array<{ content_id: string; kind: string; extra_type: string | null; series_id: string | null; series_title: string | null; episode_no: number | null; title: string | null; n: number }>,
  };
}

/** 定时任务：记一笔在线样本，清理过期回报与 30 天前的样本 */
export async function sampleOnline(env: Env, now: number) {
  const db = env.DB;
  const o = await liveOverview(db, now);
  await db.batch([
    db.prepare(`INSERT OR REPLACE INTO online_samples (sampled_at, online, members, watching) VALUES (?1, ?2, ?3, ?4)`)
      .bind(Math.floor(now / 60_000) * 60_000, o.totals.online, o.totals.members, o.totals.watching),
    db.prepare(`DELETE FROM presence WHERE last_seen < ?1`).bind(now - 30 * 60_000),
    db.prepare(`DELETE FROM online_samples WHERE sampled_at < ?1`).bind(now - 30 * DAY),
  ]);
  return o.totals.online;
}
