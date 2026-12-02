import type { Env } from "../env";
import { AppError, guardChanged } from "../lib/http";
import { newId } from "../lib/ids";
import { DAY, HOUR, businessDate } from "../lib/time";
import { loadSettings, type SiteSettings } from "./settings";

/**
 * 「wkkw 每周必看」：每一期是一条排期（weekly_issues，status = planned），可设主题、统计开始时间与结算时间。
 * - 结算时间一到（定时任务每 5 分钟检查），按统计区间内的观看人数排名，同时公布、发积分、发通知。
 * - 设了「只限报名作品」的期：只统计投稿时报名这一期主题的二创；否则统计全部二创。
 * - 观看人数 = content_event_marks 里每位观众每天一次的观看，作者本人（u:<作者 ID>）不计；按北京日期统计，含开始日与结算日。
 * - 没有任何排期时，自动补一期「每周五 18:00 结算、不限主题」的默认期，保证每周照常更新。
 * 幂等：结算批次以「status planned → published」为守卫，失败整批回滚；积分流水唯一来源键、通知唯一事件键。
 */
const OFFSET = 8 * HOUR;
export const DEFAULT_PUBLISH_HOUR = 18;

export interface IssueRow {
  id: string;
  issue_no: number;
  status: "planned" | "published";
  theme_title: string;
  theme_desc: string;
  theme_only: number;
  start_at: number;
  publish_at: number;
  period_start: string;
  period_end: string;
  settled_at: number;
  published_at: number | null;
  item_count: number;
  /** 贴吧热帖榜结算时间；NULL = 还没结算贴吧榜 */
  post_settled_at: number | null;
  post_item_count: number;
  /** 1 = 贴吧榜只统计报名本期的帖子 */
  post_entry_only: number;
  /** 播客热播榜结算时间；NULL = 没有播客榜（功能上线前的期，或当时关闭） */
  podcast_settled_at?: number | null;
  podcast_item_count?: number;
}

/** 统计区间（北京日期，含首尾）：开始时间所在日 至 结算时间前一刻所在日 */
export function periodOf(startAt: number, endAt: number) {
  return { periodStart: businessDate(startAt), periodEnd: businessDate(endAt - 1) };
}

/** now 之后最近的一个周五 18:00（北京时间） */
export function nextDefaultEnd(now: number): number {
  const dayIdx = Math.floor((now + OFFSET) / DAY);
  const weekday = new Date(dayIdx * DAY).getUTCDay(); // 北京日期的星期，5 = 周五
  let ahead = (5 - weekday + 7) % 7;
  let end = (dayIdx + ahead) * DAY - OFFSET + DEFAULT_PUBLISH_HOUR * HOUR;
  if (end <= now) { ahead += 7; end += 7 * DAY; }
  return end;
}

export interface RankedWork {
  content_id: string;
  author_user_id: string;
  title: string;
  author_name: string;
  views: number;
  watch_seconds: number;
  likes: number;
  published_at: number;
}

/** 某一期的排名（已过滤门槛、报名、排除名单与每位作者上限，最多 size 件）；asOf 之后发布的作品不计 */
export async function rankIssue(db: D1Database, s: SiteSettings, issue: Pick<IssueRow, "id" | "theme_only">, periodStart: string, periodEnd: string, asOf: number): Promise<RankedWork[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM (
         SELECT c.id AS content_id, c.created_by AS author_user_id, r.title, pi.display_name AS author_name, c.published_at,
                (SELECT COUNT(*) FROM content_event_marks m WHERE m.content_id = c.id AND m.event = 'view'
                   AND m.business_date >= ?1 AND m.business_date <= ?2 AND m.viewer_key != 'u:' || c.created_by) AS views,
                COALESCE((SELECT SUM(w.watch_seconds) FROM content_watch_daily w WHERE w.content_id = c.id AND w.business_date >= ?1 AND w.business_date <= ?2), 0) AS watch_seconds,
                COALESCE(t.like_count, 0) AS likes
         FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
         JOIN public_identities pi ON pi.id = c.author_identity_id
         JOIN users u ON u.id = c.created_by AND u.status = 'active'
         LEFT JOIN series s ON s.id = c.primary_series_id
         LEFT JOIN interaction_targets t ON t.content_id = c.id
         WHERE c.kind = 'fan_work' AND c.publication_status = 'published' AND c.is_demo = 0
           AND (s.id IS NULL OR s.visibility = 'visible') AND c.published_at < ?3
           AND (?5 = 0 OR EXISTS (SELECT 1 FROM weekly_entries e WHERE e.content_id = c.id AND e.issue_id = ?6))
           AND NOT EXISTS (SELECT 1 FROM weekly_exclusions x WHERE x.issue_id = ?6 AND x.content_id = c.id)
       ) WHERE views >= ?4
       ORDER BY views DESC, watch_seconds DESC, likes DESC, published_at ASC LIMIT 1000`,
    )
    .bind(periodStart, periodEnd, asOf, Math.max(1, s["weekly.min_views"]), issue.theme_only ? 1 : 0, issue.id)
    .all<RankedWork>();
  const perAuthor = new Map<string, number>();
  const out: RankedWork[] = [];
  for (const r of rows.results) {
    const n = perAuthor.get(r.author_user_id) ?? 0;
    if (n >= s["weekly.max_per_author"]) continue;
    perAuthor.set(r.author_user_id, n + 1);
    out.push(r);
    if (out.length >= s["weekly.size"]) break;
  }
  return out;
}

export function rewardForRank(s: SiteSettings, rank: number): number {
  if (rank < 1) return 0;
  if (rank === 1) return s["weekly.reward_rank1"];
  if (rank <= 3) return s["weekly.reward_rank2_3"];
  if (rank <= 10) return s["weekly.reward_rank4_10"];
  return s["weekly.reward_rank11_plus"];
}

export function rewardForPostRank(s: SiteSettings, rank: number): number {
  if (rank < 1) return 0;
  if (rank === 1) return s["weekly.post_reward_rank1"];
  if (rank <= 3) return s["weekly.post_reward_rank2_3"];
  if (rank <= 10) return s["weekly.post_reward_rank4_10"];
  return s["weekly.post_reward_rank11_plus"];
}

export interface RankedPost {
  content_id: string;
  author_user_id: string;
  title: string;
  author_name: string;
  /** 互动人数：统计期内点赞或发表公开评论的不同会员（作者本人不计） */
  engaged: number;
  likes: number;
  comments: number;
  published_at: number;
}

/**
 * 贴吧热帖榜：会员发的贴吧帖子（官方动态不参加），按 [startAt, endAt) 内的互动人数排名；
 * 人数相同比评论数、点赞数，再比发帖先后。点赞、评论都有精确时间，往期也能按原始记录补算。
 */
export async function rankPosts(db: D1Database, s: SiteSettings, issue: Pick<IssueRow, "id" | "post_entry_only">, startAt: number, endAt: number): Promise<RankedPost[]> {
  const issueId = issue.id;
  const rows = await db
    .prepare(
      `SELECT * FROM (
         SELECT c.id AS content_id, c.created_by AS author_user_id, r.title, pi.display_name AS author_name, c.published_at,
                (SELECT COUNT(*) FROM (
                   SELECT l.user_id FROM likes l JOIN interaction_targets t ON t.id = l.target_id
                    WHERE t.content_id = c.id AND l.created_at >= ?1 AND l.created_at < ?2 AND l.user_id != c.created_by
                   UNION
                   SELECT cm.user_id FROM comments cm
                    WHERE cm.content_id = c.id AND cm.status = 'published' AND cm.created_at >= ?1 AND cm.created_at < ?2 AND cm.user_id != c.created_by
                 )) AS engaged,
                (SELECT COUNT(*) FROM likes l JOIN interaction_targets t ON t.id = l.target_id
                  WHERE t.content_id = c.id AND l.created_at >= ?1 AND l.created_at < ?2 AND l.user_id != c.created_by) AS likes,
                (SELECT COUNT(*) FROM comments cm
                  WHERE cm.content_id = c.id AND cm.status = 'published' AND cm.created_at >= ?1 AND cm.created_at < ?2 AND cm.user_id != c.created_by) AS comments
         FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
         JOIN public_identities pi ON pi.id = c.author_identity_id
         JOIN users u ON u.id = c.created_by AND u.status = 'active'
         WHERE c.kind = 'post' AND c.origin = 'fan' AND c.publication_status = 'published' AND c.is_demo = 0 AND c.published_at < ?2
           AND NOT EXISTS (SELECT 1 FROM weekly_exclusions x WHERE x.issue_id = ?4 AND x.content_id = c.id)
           AND (?5 = 0 OR NOT EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = c.created_by AND sm.status = 'active'))
           AND (?6 = 0 OR EXISTS (SELECT 1 FROM weekly_entries e WHERE e.content_id = c.id AND e.issue_id = ?4))
       ) WHERE engaged >= ?3
       ORDER BY engaged DESC, comments DESC, likes DESC, published_at ASC LIMIT 1000`,
    )
    .bind(startAt, endAt, Math.max(1, s["weekly.post_min_engaged"]), issueId, s["weekly.post_exclude_staff"] ? 1 : 0, issue.post_entry_only ? 1 : 0)
    .all<RankedPost>();
  const perAuthor = new Map<string, number>();
  const out: RankedPost[] = [];
  for (const r of rows.results) {
    const n = perAuthor.get(r.author_user_id) ?? 0;
    if (n >= s["weekly.post_max_per_author"]) continue;
    perAuthor.set(r.author_user_id, n + 1);
    out.push(r);
    if (out.length >= s["weekly.post_size"]) break;
  }
  return out;
}

/** 贴吧榜结算语句：写入榜单 → 发积分 → 发通知；以 post_settled_at IS NULL 为守卫（重复结算整批回滚） */
function postSettleStmts(db: D1Database, s: SiteSettings, issue: Pick<IssueRow, "id" | "issue_no">, items: RankedPost[], now: number): D1PreparedStatement[] {
  const n = `'第 ${Math.trunc(issue.issue_no)} 期'`;
  return [
    db.prepare(`UPDATE weekly_issues SET post_settled_at = ?2, post_item_count = ?3 WHERE id = ?1 AND status = 'published' AND post_settled_at IS NULL`).bind(issue.id, now, items.length),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...items.map((it, i) =>
      db
        .prepare(
          `INSERT INTO weekly_issue_items (issue_id, content_id, rank, author_user_id, title, author_name, views, watch_seconds, likes, comments, points, track)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, 'post')`,
        )
        .bind(issue.id, it.content_id, i + 1, it.author_user_id, it.title, it.author_name, it.engaged, it.likes, it.comments, rewardForPostRank(s, i + 1)),
    ),
    db
      .prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) SELECT DISTINCT author_user_id, 0, ?2 FROM weekly_issue_items WHERE issue_id = ?1 AND track = 'post' AND points > 0`)
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at)
         SELECT 'pl_' || lower(hex(randomblob(13))), i.author_user_id, i.points, 'activity_reward', 'weekly:' || i.issue_id || ':' || i.content_id,
                '每周必看' || ${n} || '贴吧热帖榜第 ' || i.rank || ' 名：《' || i.title || '》', ?2
         FROM weekly_issue_items i WHERE i.issue_id = ?1 AND i.track = 'post' AND i.points > 0`,
      )
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(12))), i.author_user_id, 'points',
                '上榜「每周必看」' || ${n} || '贴吧热帖榜' || CASE WHEN i.points > 0 THEN ' +' || i.points || ' 积分' ELSE '' END,
                '你的帖子《' || i.title || '》排第 ' || i.rank || ' 名（' || i.views || ' 位会员点赞或评论）',
                '/weekly/' || i.issue_id || '?tab=posts', 'weekly:' || i.issue_id || ':' || i.content_id, ?2
         FROM weekly_issue_items i WHERE i.issue_id = ?1 AND i.track = 'post'`,
      )
      .bind(issue.id, now),
  ];
}

export function rewardForPodcastRank(s: SiteSettings, rank: number): number {
  if (rank < 1) return 0;
  if (rank === 1) return s["weekly.podcast_reward_rank1"];
  if (rank <= 3) return s["weekly.podcast_reward_rank2_3"];
  if (rank <= 10) return s["weekly.podcast_reward_rank4_10"];
  return s["weekly.podcast_reward_rank11_plus"];
}

export interface RankedPodcast { podcast_id: string; author_user_id: string; title: string; author_name: string; plays: number; play_count: number; created_at: number }

/**
 * 播客热播榜（不限主题）：[startAt, endAt) 内的收听人次（podcast_plays：同一听众每天每期 1 次），作者本人的收听不计。
 * 同分比总播放数，再比发表先后。
 */
export async function rankPodcasts(db: D1Database, s: SiteSettings, issueId: string, startAt: number, endAt: number): Promise<RankedPodcast[]> {
  const rows = await db
    .prepare(
      `SELECT p.id AS podcast_id, p.owner_user_id AS author_user_id, p.title, COALESCE(pi.display_name, '会员') AS author_name, p.play_count, p.created_at, w.n AS plays
       FROM (SELECT pp.podcast_id, COUNT(*) AS n FROM podcast_plays pp JOIN podcasts q ON q.id = pp.podcast_id
              WHERE pp.created_at >= ?1 AND pp.created_at < ?2 AND pp.viewer_key != 'u:' || q.owner_user_id GROUP BY pp.podcast_id) w
       JOIN podcasts p ON p.id = w.podcast_id AND p.status = 'published'
       JOIN users u ON u.id = p.owner_user_id AND u.status = 'active'
       LEFT JOIN public_identities pi ON pi.id = p.author_identity_id
       WHERE w.n >= ?3
         AND NOT EXISTS (SELECT 1 FROM weekly_exclusions x WHERE x.issue_id = ?4 AND x.content_id = p.id)
         AND (?5 = 0 OR NOT EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = p.owner_user_id AND sm.status = 'active'))
       ORDER BY w.n DESC, p.play_count DESC, p.created_at ASC LIMIT 1000`,
    )
    .bind(startAt, endAt, Math.max(1, s["weekly.podcast_min_plays"]), issueId, s["weekly.podcast_exclude_staff"] ? 1 : 0)
    .all<RankedPodcast>();
  const perAuthor = new Map<string, number>();
  const out: RankedPodcast[] = [];
  for (const r of rows.results) {
    const n = perAuthor.get(r.author_user_id) ?? 0;
    if (n >= s["weekly.podcast_max_per_author"]) continue;
    perAuthor.set(r.author_user_id, n + 1);
    out.push(r);
    if (out.length >= s["weekly.podcast_size"]) break;
  }
  return out;
}

/** 播客榜结算语句：写入榜单 → 发积分 → 发通知；以 podcast_settled_at IS NULL 为守卫 */
export function podcastSettleStmts(db: D1Database, s: SiteSettings, issue: Pick<IssueRow, "id" | "issue_no">, items: RankedPodcast[], now: number): D1PreparedStatement[] {
  const n = `'第 ${Math.trunc(issue.issue_no)} 期'`;
  return [
    db.prepare(`UPDATE weekly_issues SET podcast_settled_at = ?2, podcast_item_count = ?3 WHERE id = ?1 AND podcast_settled_at IS NULL`).bind(issue.id, now, items.length),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...items.map((it, i) =>
      db
        .prepare(`INSERT INTO weekly_podcast_items (issue_id, podcast_id, rank, author_user_id, title, author_name, plays, points) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
        .bind(issue.id, it.podcast_id, i + 1, it.author_user_id, it.title, it.author_name, it.plays, rewardForPodcastRank(s, i + 1)),
    ),
    db
      .prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) SELECT DISTINCT author_user_id, 0, ?2 FROM weekly_podcast_items WHERE issue_id = ?1 AND points > 0`)
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at)
         SELECT 'pl_' || lower(hex(randomblob(13))), i.author_user_id, i.points, 'activity_reward', 'weekly:' || i.issue_id || ':' || i.podcast_id,
                '每周必看' || ${n} || '播客热播榜第 ' || i.rank || ' 名：《' || i.title || '》', ?2
         FROM weekly_podcast_items i WHERE i.issue_id = ?1 AND i.points > 0`,
      )
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(12))), i.author_user_id, 'points',
                '上榜「每周必看」' || ${n} || '播客热播榜' || CASE WHEN i.points > 0 THEN ' +' || i.points || ' 积分' ELSE '' END,
                '你的播客《' || i.title || '》排第 ' || i.rank || ' 名（' || i.plays || ' 人次收听）',
                '/weekly/' || i.issue_id || '?tab=podcasts', 'weekly:' || i.issue_id || ':' || i.podcast_id, ?2
         FROM weekly_podcast_items i WHERE i.issue_id = ?1`,
      )
      .bind(issue.id, now),
  ];
}

/** 补结算贴吧榜：给已公布、但当时还没有贴吧榜的期（按该期原本的统计区间与现行规则） */
export async function settlePostTrack(db: D1Database, s: SiteSettings, issue: IssueRow, now: number): Promise<{ items: number; rewarded: number }> {
  if (issue.status !== "published" || issue.post_settled_at != null) throw new AppError("INVALID_STATE_TRANSITION", { reason: "post_track_settled", user_message: "这一期的贴吧榜已经结算过" });
  const items = await rankPosts(db, s, issue, issue.start_at, issue.publish_at);
  await db.batch(postSettleStmts(db, s, issue, items, now));
  return { items: items.length, rewarded: items.filter((_, i) => rewardForPostRank(s, i + 1) > 0).length };
}

/** 排期的期号：已公布的期之后，按结算时间先后连续编号（新增、改期、删除排期后调用） */
export function renumberPlannedStmts(db: D1Database): D1PreparedStatement[] {
  return [
    // 先挪到大数避免唯一键冲突（issue_no 有 >= 1 的约束，不能用负数）
    db.prepare(`UPDATE weekly_issues SET issue_no = issue_no + 1000000 WHERE status = 'planned'`),
    db.prepare(
      `UPDATE weekly_issues SET issue_no =
         COALESCE((SELECT MAX(p.issue_no) FROM weekly_issues p WHERE p.status = 'published'), 0)
         + (SELECT COUNT(*) FROM weekly_issues q WHERE q.status = 'planned' AND (q.publish_at < weekly_issues.publish_at OR (q.publish_at = weekly_issues.publish_at AND q.id <= weekly_issues.id)))
       WHERE status = 'planned'`,
    ),
  ];
}

export interface PlanInput { theme_title: string; theme_desc: string; theme_only: boolean; post_entry_only?: boolean; start_at: number; end_at: number }

export function insertPlanStmts(db: D1Database, id: string, p: PlanInput, createdBy: string | null): D1PreparedStatement[] {
  const { periodStart, periodEnd } = periodOf(p.start_at, p.end_at);
  return [
    db
      .prepare(
        `INSERT INTO weekly_issues (id, issue_no, status, theme_title, theme_desc, theme_only, start_at, publish_at, period_start, period_end, settled_at, item_count, created_by, post_entry_only)
         VALUES (?1, (SELECT COUNT(*) FROM weekly_issues) + 5000000, 'planned', ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 0, ?9, ?10)`,
      )
      .bind(id, p.theme_title, p.theme_desc, p.theme_only ? 1 : 0, p.start_at, p.end_at, periodStart, periodEnd, createdBy, p.post_entry_only ? 1 : 0),
    ...renumberPlannedStmts(db),
  ];
}

/** 没有任何排期时补一期默认期：接着上一期的结算时间，到下一个周五 18:00 */
export async function ensureDefaultPlan(db: D1Database, now: number): Promise<boolean> {
  if (await db.prepare(`SELECT 1 FROM weekly_issues WHERE status = 'planned' LIMIT 1`).first()) return false;
  const end = nextDefaultEnd(now);
  const last = await db.prepare(`SELECT MAX(publish_at) AS t FROM weekly_issues WHERE status = 'published'`).first<number | null>("t");
  const start = last && last < end && end - last <= 14 * DAY ? last : end - 7 * DAY;
  await db.batch(insertPlanStmts(db, newId("wk"), { theme_title: "", theme_desc: "", theme_only: false, start_at: start, end_at: end }, null));
  return true;
}

/** 结算并公布一期：排名 → 写入榜单 → 发积分 → 发通知（同一 batch） */
export async function settleAndPublish(db: D1Database, s: SiteSettings, issue: IssueRow, now: number): Promise<number> {
  const { periodStart, periodEnd } = periodOf(issue.start_at, issue.publish_at);
  const items = await rankIssue(db, s, issue, periodStart, periodEnd, issue.publish_at);
  // 贴吧热帖榜与二创榜同一批结算（关闭时留空，之后可在后台补结算）
  const posts = s["weekly.posts_enabled"] ? await rankPosts(db, s, issue, issue.start_at, issue.publish_at) : null;
  const podcasts = s["weekly.podcasts_enabled"] ? await rankPodcasts(db, s, issue.id, issue.start_at, issue.publish_at) : null;
  const n = `'第 ${Math.trunc(issue.issue_no)} 期'`;
  await db.batch([
    db
      .prepare(`UPDATE weekly_issues SET status = 'published', settled_at = ?2, published_at = ?2, period_start = ?3, period_end = ?4, item_count = ?5 WHERE id = ?1 AND status = 'planned'`)
      .bind(issue.id, now, periodStart, periodEnd, items.length),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...items.map((it, i) =>
      db
        .prepare(
          `INSERT INTO weekly_issue_items (issue_id, content_id, rank, author_user_id, title, author_name, views, watch_seconds, likes, points)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        )
        .bind(issue.id, it.content_id, i + 1, it.author_user_id, it.title, it.author_name, it.views, it.watch_seconds, it.likes, rewardForRank(s, i + 1)),
    ),
    db
      .prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) SELECT DISTINCT author_user_id, 0, ?2 FROM weekly_issue_items WHERE issue_id = ?1 AND track = 'fan_work' AND points > 0`)
      .bind(issue.id, now),
    db
      .prepare(
        // 联合投稿：主投稿人拿 points - floor(points/2)，合作者拿 floor(points/2)
        `INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at)
         SELECT 'pl_' || lower(hex(randomblob(13))), i.author_user_id, i.points - CASE WHEN fc.user_id IS NULL THEN 0 ELSE i.points / 2 END, 'activity_reward', 'weekly:' || i.issue_id || ':' || i.content_id,
                '每周必看' || ${n} || '第 ' || i.rank || ' 名：《' || i.title || '》' || CASE WHEN fc.user_id IS NULL THEN '' ELSE '（联合投稿平分）' END, ?2
         FROM weekly_issue_items i LEFT JOIN fan_collaborators fc ON fc.content_id = i.content_id AND fc.status = 'accepted'
         WHERE i.issue_id = ?1 AND i.track = 'fan_work' AND i.points > 0`,
      )
      .bind(issue.id, now),
    db
      .prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) SELECT DISTINCT fc.user_id, 0, ?2 FROM weekly_issue_items i JOIN fan_collaborators fc ON fc.content_id = i.content_id AND fc.status = 'accepted' WHERE i.issue_id = ?1 AND i.track = 'fan_work' AND i.points / 2 > 0`)
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at)
         SELECT 'pl_' || lower(hex(randomblob(13))), fc.user_id, i.points / 2, 'activity_reward', 'weekly:' || i.issue_id || ':' || i.content_id || ':co',
                '每周必看' || ${n} || '第 ' || i.rank || ' 名：《' || i.title || '》（联合投稿平分）', ?2
         FROM weekly_issue_items i JOIN fan_collaborators fc ON fc.content_id = i.content_id AND fc.status = 'accepted'
         WHERE i.issue_id = ?1 AND i.track = 'fan_work' AND i.points / 2 > 0`,
      )
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(12))), fc.user_id, 'points',
                '上榜「每周必看」' || ${n} || CASE WHEN i.points / 2 > 0 THEN ' +' || (i.points / 2) || ' 积分' ELSE '' END,
                '你参与联合投稿的二创《' || i.title || '》排第 ' || i.rank || ' 名（' || i.views || ' 人观看），奖励两人平分',
                '/weekly/' || i.issue_id, 'weekly:' || i.issue_id || ':' || i.content_id || ':co', ?2
         FROM weekly_issue_items i JOIN fan_collaborators fc ON fc.content_id = i.content_id AND fc.status = 'accepted'
         WHERE i.issue_id = ?1 AND i.track = 'fan_work'`,
      )
      .bind(issue.id, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(12))), i.author_user_id, 'points',
                '上榜「每周必看」' || ${n} || CASE WHEN i.points > 0 THEN ' +' || (i.points - CASE WHEN fc.user_id IS NULL THEN 0 ELSE i.points / 2 END) || ' 积分' ELSE '' END,
                '你的二创《' || i.title || '》排第 ' || i.rank || ' 名（' || i.views || ' 人观看）' || CASE WHEN fc.user_id IS NULL THEN '' ELSE '，联合投稿奖励两人平分' END,
                '/weekly/' || i.issue_id, 'weekly:' || i.issue_id || ':' || i.content_id, ?2
         FROM weekly_issue_items i LEFT JOIN fan_collaborators fc ON fc.content_id = i.content_id AND fc.status = 'accepted'
         WHERE i.issue_id = ?1 AND i.track = 'fan_work'`,
      )
      .bind(issue.id, now),
    ...(posts ? postSettleStmts(db, s, issue, posts, now) : []),
    ...(podcasts ? podcastSettleStmts(db, s, issue, podcasts, now) : []),
    ...renumberPlannedStmts(db),
  ]);
  return items.filter((_, i) => rewardForRank(s, i + 1) > 0).length + (posts ?? []).filter((_, i) => rewardForPostRank(s, i + 1) > 0).length
    + (podcasts ?? []).filter((_, i) => rewardForPodcastRank(s, i + 1) > 0).length;
}

/** 定时任务入口：到期的排期逐一结算公布；然后确保有下一期排期 */
export async function runWeekly(env: Env, now: number): Promise<{ weekly_settled: number; weekly_rewarded: number }> {
  const db = env.DB;
  const result = { weekly_settled: 0, weekly_rewarded: 0 };
  const { values: s } = await loadSettings(db);
  if (!s["weekly.enabled"]) return result;
  const due = await db.prepare(`SELECT * FROM weekly_issues WHERE status = 'planned' AND publish_at <= ?1 ORDER BY publish_at, id LIMIT 3`).bind(now).all<IssueRow>();
  for (const issue of due.results) {
    try {
      result.weekly_rewarded += await settleAndPublish(db, s, issue, now);
      result.weekly_settled++;
    } catch (e) {
      // 另一个定时任务实例已先结算（守卫不通过）则跳过；其他错误下次重试
      const still = await db.prepare(`SELECT status FROM weekly_issues WHERE id = ?1`).bind(issue.id).first<string>("status");
      if (still === "planned") throw e;
    }
  }
  await ensureDefaultPlan(db, now);
  return result;
}

/** 前台「下一期 xx 公布」：最早到期的排期 */
export async function nextPlanned(db: D1Database): Promise<IssueRow | null> {
  return db.prepare(`SELECT * FROM weekly_issues WHERE status = 'planned' ORDER BY publish_at, id LIMIT 1`).first<IssueRow>();
}

/** 贴吧帖子可报名的期：所有还没到结算时间的排期（不要求主题） */
export async function openPostIssues(db: D1Database, now: number) {
  const r = await db
    .prepare(`SELECT id, issue_no, theme_title, theme_desc, post_entry_only, start_at, publish_at FROM weekly_issues WHERE status = 'planned' AND publish_at > ?1 ORDER BY publish_at, id`)
    .bind(now)
    .all<{ id: string; issue_no: number; theme_title: string; theme_desc: string; post_entry_only: number; start_at: number; publish_at: number }>();
  return r.results;
}

/** 可报名的主题：已排期、有主题、还没到结算时间 */
export async function openThemes(db: D1Database, now: number) {
  const r = await db
    .prepare(`SELECT id, issue_no, theme_title, theme_desc, theme_only, start_at, publish_at FROM weekly_issues WHERE status = 'planned' AND theme_title != '' AND publish_at > ?1 ORDER BY publish_at, id`)
    .bind(now)
    .all<{ id: string; issue_no: number; theme_title: string; theme_desc: string; theme_only: number; start_at: number; publish_at: number }>();
  return r.results;
}
