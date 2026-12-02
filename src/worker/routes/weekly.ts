import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, requireAnyPermission, requirePermission } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { newId } from "../lib/ids";
import { DAY, iso, nowMs } from "../lib/time";
import { loadSettings, viewerAccess, type SiteSettings } from "../services/settings";
import { insertPlanStmts, openPostIssues, openThemes, periodOf, rankIssue, rankPosts, renumberPlannedStmts, rankPodcasts, rewardForPodcastRank, rewardForPostRank, rewardForRank, settlePostTrack, type IssueRow, type RankedPodcast, type RankedPost } from "../services/weekly";

export const weeklyRoutes = new Hono<AppBindings>();
export const adminWeeklyRoutes = new Hono<AppBindings>();

const ISSUE_ID = /^(\d{4}-\d{2}-\d{2}|wk_[a-z0-9]{10,40})$/;
const CONTENT_ID = /^(ct|pc)_[a-z0-9]{10,40}$/;

interface ItemRow { content_id: string; rank: number; title: string; author_name: string; views: number; watch_seconds: number; likes: number; comments: number; points: number; available: number }

const rules = (s: SiteSettings) => ({
  size: s["weekly.size"],
  min_views: s["weekly.min_views"],
  max_per_author: s["weekly.max_per_author"],
  rewards: { rank1: s["weekly.reward_rank1"], rank2_3: s["weekly.reward_rank2_3"], rank4_10: s["weekly.reward_rank4_10"], rank11_plus: s["weekly.reward_rank11_plus"] },
  posts: {
    enabled: s["weekly.posts_enabled"],
    size: s["weekly.post_size"],
    min_engaged: s["weekly.post_min_engaged"],
    max_per_author: s["weekly.post_max_per_author"],
    rewards: { rank1: s["weekly.post_reward_rank1"], rank2_3: s["weekly.post_reward_rank2_3"], rank4_10: s["weekly.post_reward_rank4_10"], rank11_plus: s["weekly.post_reward_rank11_plus"] },
  },
  podcasts: {
    enabled: s["weekly.podcasts_enabled"],
    size: s["weekly.podcast_size"],
    min_plays: s["weekly.podcast_min_plays"],
    max_per_author: s["weekly.podcast_max_per_author"],
    rewards: { rank1: s["weekly.podcast_reward_rank1"], rank2_3: s["weekly.podcast_reward_rank2_3"], rank4_10: s["weekly.podcast_reward_rank4_10"], rank11_plus: s["weekly.podcast_reward_rank11_plus"] },
  },
});
/** 播客榜条目（已结算 / 实时预览统一格式） */
interface PodcastItem { podcast_id: string; rank: number; title: string; author_name: string; plays: number; points: number; available: boolean; has_cover: boolean }
async function podcastItems(db: D1Database, issueId: string): Promise<PodcastItem[]> {
  const r = await db
    .prepare(`SELECT i.podcast_id, i.rank, i.title, i.author_name, i.plays, i.points, (p.status = 'published') AS available, (p.cover_key IS NOT NULL) AS has_cover
              FROM weekly_podcast_items i LEFT JOIN podcasts p ON p.id = i.podcast_id WHERE i.issue_id = ?1 ORDER BY i.rank`)
    .bind(issueId)
    .all<{ podcast_id: string; rank: number; title: string; author_name: string; plays: number; points: number; available: number | null; has_cover: number | null }>();
  return r.results.map((x) => ({ ...x, available: x.available === 1, has_cover: x.has_cover === 1 }));
}
async function podcastPreview(db: D1Database, s: SiteSettings, list: RankedPodcast[]): Promise<PodcastItem[]> {
  if (!list.length) return [];
  const covers = new Set((await db.prepare(`SELECT id FROM podcasts WHERE cover_key IS NOT NULL AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(list.map((x) => x.podcast_id))).all<{ id: string }>()).results.map((x) => x.id));
  return list.map((p, i) => ({ podcast_id: p.podcast_id, rank: i + 1, title: p.title, author_name: p.author_name, plays: p.plays, points: rewardForPodcastRank(s, i + 1), available: true, has_cover: covers.has(p.podcast_id) }));
}
const issueView = (r: IssueRow) => ({
  id: r.id, issue_no: r.issue_no, status: r.status,
  theme_title: r.theme_title, theme_desc: r.theme_desc, theme_only: r.theme_only === 1,
  start_at: iso(r.start_at), end_at: iso(r.publish_at), period_start: r.period_start, period_end: r.period_end,
  published_at: iso(r.published_at), item_count: r.item_count,
  post_settled_at: iso(r.post_settled_at), post_item_count: r.post_item_count, post_entry_only: r.post_entry_only === 1,
  podcast_settled_at: iso(r.podcast_settled_at ?? null), podcast_item_count: r.podcast_item_count ?? 0,
});

async function issueItems(db: D1Database, issueId: string, track: "fan_work" | "post" = "fan_work") {
  const rows = await db
    .prepare(
      `SELECT i.content_id, i.rank, i.title, i.author_name, i.views, i.watch_seconds, i.likes, i.comments, i.points,
              EXISTS (SELECT 1 FROM contents c WHERE c.id = i.content_id AND c.publication_status = 'published') AS available
       FROM weekly_issue_items i WHERE i.issue_id = ?1 AND i.track = ?2 AND i.rank > 0 ORDER BY i.rank`,
    )
    .bind(issueId, track)
    .all<ItemRow>();
  return rows.results.map((r) => ({ ...r, available: r.available === 1 }));
}
type Item = Awaited<ReturnType<typeof issueItems>>[number];
/** 贴吧榜条目：views 列存的是互动人数（点赞或评论的不同会员） */
const postRow = ({ watch_seconds: _w, views, ...r }: Item) => ({ ...r, engaged: views });
const postPreviewRow = (s: SiteSettings, p: RankedPost, i: number) => ({
  rank: i + 1, content_id: p.content_id, title: p.title, author_name: p.author_name, engaged: p.engaged, likes: p.likes, comments: p.comments, points: rewardForPostRank(s, i + 1), available: true,
});
/** 贴吧榜预览图：每帖前 4 张已发帖图片（按帖子内顺序）与图片总数 */
async function withPostImages<T extends { content_id: string }>(db: D1Database, rows: T[]): Promise<Array<T & { image_ids: string[]; image_count: number }>> {
  if (rows.length === 0) return [];
  const r = await db
    .prepare(
      `SELECT content_id, id, sort_order FROM post_media
       WHERE status = 'attached' AND kind = 'image' AND content_id IN (SELECT value FROM json_each(?1))
       ORDER BY content_id, sort_order, id`,
    )
    .bind(JSON.stringify(rows.map((x) => x.content_id)))
    .all<{ content_id: string; id: string }>();
  const by = new Map<string, string[]>();
  for (const m of r.results) by.set(m.content_id, [...(by.get(m.content_id) ?? []), m.id]);
  return rows.map((x) => {
    const all = by.get(x.content_id) ?? [];
    return { ...x, image_ids: all.slice(0, 4), image_count: all.length };
  });
}
async function exclusionsOf(db: D1Database, issueId: string) {
  const r = await db
    .prepare(`SELECT x.content_id, x.reason, x.created_at, COALESCE(r.title, pc.title) AS title, COALESCE(c.kind, CASE WHEN pc.id IS NOT NULL THEN 'podcast' END) AS kind FROM weekly_exclusions x LEFT JOIN contents c ON c.id = x.content_id LEFT JOIN content_revisions r ON r.id = c.published_revision_id LEFT JOIN podcasts pc ON pc.id = x.content_id WHERE x.issue_id = ?1 ORDER BY x.created_at`)
    .bind(issueId)
    .all<{ content_id: string; reason: string; created_at: number; title: string | null; kind: string | null }>();
  return r.results.map((x) => ({ ...x, created_at: iso(x.created_at) }));
}

// ── 前台 ─────────────────────────────────────────────────────────
weeklyRoutes.get("/weekly", async (c) => {
  await viewerAccess(c);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  const [published, upcoming] = await Promise.all([
    db.prepare(`SELECT * FROM weekly_issues WHERE status = 'published' ORDER BY issue_no DESC LIMIT 104`).all<IssueRow>(),
    db.prepare(`SELECT * FROM weekly_issues WHERE status = 'planned' AND publish_at > ?1 ORDER BY publish_at, id LIMIT 10`).bind(now).all<IssueRow>(),
  ]);
  const counts = await db
    .prepare(`SELECT issue_id, COUNT(*) AS n FROM weekly_entries WHERE issue_id IN (SELECT id FROM weekly_issues WHERE status = 'planned') GROUP BY issue_id`)
    .all<{ issue_id: string; n: number }>();
  const entryCount = new Map(counts.results.map((r) => [r.issue_id, r.n]));
  return ok(c, {
    enabled: s["weekly.enabled"],
    rules: rules(s),
    upcoming: s["weekly.enabled"] ? upcoming.results.map((r) => ({ ...issueView(r), entry_count: entryCount.get(r.id) ?? 0 })) : [],
    issues: published.results.map(issueView),
  });
});

/** 投稿页：可报名的主题 */
weeklyRoutes.get("/weekly/themes", async (c) => {
  requireUser(c);
  const { values: s } = await loadSettings(c.env.DB);
  if (!s["weekly.enabled"]) return ok(c, { items: [] });
  const items = await openThemes(c.env.DB, nowMs());
  return ok(c, { items: items.map((t) => ({ id: t.id, issue_no: t.issue_no, theme_title: t.theme_title, theme_desc: t.theme_desc, theme_only: t.theme_only === 1, start_at: iso(t.start_at), end_at: iso(t.publish_at) })) });
});

/** 发帖页：帖子可报名的期（所有未结算的排期） */
weeklyRoutes.get("/weekly/post-issues", async (c) => {
  requireUser(c);
  const { values: s } = await loadSettings(c.env.DB);
  if (!s["weekly.enabled"] || !s["weekly.posts_enabled"]) return ok(c, { items: [] });
  const items = await openPostIssues(c.env.DB, nowMs());
  return ok(c, { items: items.map((t) => ({ id: t.id, issue_no: t.issue_no, theme_title: t.theme_title, theme_desc: t.theme_desc, theme_only: t.post_entry_only === 1, start_at: iso(t.start_at), end_at: iso(t.publish_at) })) });
});

weeklyRoutes.get("/weekly/:id", async (c) => {
  await viewerAccess(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  if (id !== "latest" && !ISSUE_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const issue = await db
    .prepare(`SELECT * FROM weekly_issues WHERE status = 'published' AND (?1 = 'latest' OR id = ?1) ORDER BY issue_no DESC LIMIT 1`)
    .bind(id)
    .first<IssueRow>();
  if (!issue) throw new AppError("RESOURCE_NOT_FOUND");
  const [items, posts] = await Promise.all([issueItems(db, issue.id), issueItems(db, issue.id, "post")]);
  return ok(c, { issue: issueView(issue), items: items.map(({ watch_seconds: _w, ...r }) => r), post_items: await withPostImages(db, posts.map(postRow)), podcast_items: await podcastItems(db, issue.id) });
});

/** 站点启动信息用：最新一期（前台导航「每周必看」的新期红点） */
export async function latestWeekly(db: D1Database, s: SiteSettings) {
  if (!s["weekly.enabled"]) return { enabled: false, latest_id: null, latest_issue_no: null };
  const r = await db.prepare(`SELECT id, issue_no FROM weekly_issues WHERE status = 'published' ORDER BY issue_no DESC LIMIT 1`).first<{ id: string; issue_no: number }>();
  return { enabled: true, latest_id: r?.id ?? null, latest_issue_no: r?.issue_no ?? null };
}

/** 报名每周必看：校验并返回要写入的语句（二创投稿与贴吧发帖、新建与编辑共用）；二创只能报名有主题的期，帖子可报名任何未结算的期 */
export async function weeklyEntryStmts(db: D1Database, contentId: string, userId: string, issueId: string | null, now: number, kind: "fan_work" | "post" = "fan_work"): Promise<D1PreparedStatement[]> {
  const cur = await db.prepare(`SELECT e.issue_id, w.status FROM weekly_entries e JOIN weekly_issues w ON w.id = e.issue_id WHERE e.content_id = ?1`).bind(contentId).first<{ issue_id: string; status: string }>();
  if ((cur?.issue_id ?? null) === issueId) return [];
  if (cur && cur.status !== "planned") throw new AppError("INVALID_STATE_TRANSITION", { reason: "weekly_settled", user_message: kind === "post" ? "这篇帖子参加的那一期已经结算，不能再更换" : "这件作品参加的那一期已经结算，不能再更换主题" });
  if (issueId) {
    const ok_ = await db.prepare(`SELECT 1 FROM weekly_issues WHERE id = ?1 AND status = 'planned' AND (?3 = 'post' OR theme_title != '') AND publish_at > ?2`).bind(issueId, now, kind).first();
    if (!ok_) throw new AppError("VALIDATION_FAILED", [{ path: "weekly_issue_id", message: "这一期已截止或不存在，请重新选择", code: "invalid" }]);
    // 只收本期开始之后的新投稿（站主 2026-11-29）：旧作品/旧帖子不能再报名
    if (!cur || cur.issue_id !== issueId) {
      const old = await db.prepare(`SELECT 1 FROM contents c JOIN weekly_issues w ON w.id = ?2 WHERE c.id = ?1 AND c.created_at < w.start_at`).bind(contentId, issueId).first();
      if (old) throw new AppError("VALIDATION_FAILED", [{ path: "weekly_issue_id", message: kind === "post" ? "每周必看只收本期开始后发表的新帖子，旧帖子不能参加" : "每周必看只收本期开始后投稿的新作品，旧作品不能参加", code: "not_new" }]);
    }
  }
  return [
    db.prepare(`DELETE FROM weekly_entries WHERE content_id = ?1`).bind(contentId),
    ...(issueId ? [db.prepare(`INSERT INTO weekly_entries (content_id, issue_id, user_id, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(contentId, issueId, userId, now)] : []),
  ];
}

// ── 后台 ─────────────────────────────────────────────────────────
const canView = { modes: ["all", "scope", "addon"] as ("all" | "scope" | "addon")[] };
const canManage = { modes: ["all", "addon"] as ("all" | "addon")[] };

adminWeeklyRoutes.get("/weekly", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canView);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const rows = await db.prepare(`SELECT * FROM weekly_issues ORDER BY status = 'published', CASE WHEN status = 'planned' THEN publish_at ELSE -issue_no END LIMIT 80`).all<IssueRow>();
  const counts = await db.prepare(`SELECT issue_id, COUNT(*) AS n FROM weekly_entries GROUP BY issue_id`).all<{ issue_id: string; n: number }>();
  const entryCount = new Map(counts.results.map((r) => [r.issue_id, r.n]));
  return ok(c, { enabled: s["weekly.enabled"], rules: rules(s), issues: rows.results.map((r) => ({ ...issueView(r), entry_count: entryCount.get(r.id) ?? 0 })) });
});

adminWeeklyRoutes.get("/weekly/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canView);
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!ISSUE_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const issue = await db.prepare(`SELECT * FROM weekly_issues WHERE id = ?1`).bind(id).first<IssueRow>();
  if (!issue) throw new AppError("RESOURCE_NOT_FOUND");
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  if (issue.status === "published") {
    // 贴吧榜上线前公布的期：贴吧榜未结算，显示按原统计区间的预览，可在此调整名单后补结算
    const postPending = issue.post_settled_at == null;
    const [items, posts, ex] = await Promise.all([
      issueItems(db, id),
      postPending ? rankPosts(db, s, issue, issue.start_at, issue.publish_at).then((l) => l.map((p, i) => postPreviewRow(s, p, i))) : issueItems(db, id, "post").then((l) => l.map(postRow)),
      postPending ? exclusionsOf(db, id) : Promise.resolve([]),
    ]);
    return ok(c, { issue: issueView(issue), items, exclusions: ex, entries: [], post_pending: postPending, post_items: await withPostImages(db, posts), podcast_items: await podcastItems(db, id) });
  }
  const { periodStart, periodEnd } = periodOf(issue.start_at, Math.min(issue.publish_at, now + 1));
  const preview = issue.start_at < now ? await rankIssue(db, s, issue, periodStart, periodEnd, issue.publish_at) : [];
  const postPreview = issue.start_at < now && s["weekly.posts_enabled"] ? await rankPosts(db, s, issue, issue.start_at, Math.min(issue.publish_at, now + 1)) : [];
  const podPreview = issue.start_at < now && s["weekly.podcasts_enabled"] ? await rankPodcasts(db, s, issue.id, issue.start_at, Math.min(issue.publish_at, now + 1)) : [];
  const [ex, en] = await Promise.all([
    exclusionsOf(db, id),
    db.prepare(`SELECT e.content_id, COALESCE(r.title, r2.title) AS title, pi.display_name AS author_name, c.publication_status, c.kind FROM weekly_entries e JOIN contents c ON c.id = e.content_id JOIN public_identities pi ON pi.id = c.author_identity_id LEFT JOIN content_revisions r ON r.id = c.published_revision_id LEFT JOIN content_revisions r2 ON r2.content_id = c.id AND r2.revision_no = 1 WHERE e.issue_id = ?1 ORDER BY e.created_at DESC LIMIT 300`).bind(id).all<{ content_id: string; title: string; author_name: string; publication_status: string; kind: string }>(),
  ]);
  return ok(c, {
    issue: issueView(issue),
    data_until: periodEnd,
    items: preview.map((p, i) => ({ rank: i + 1, content_id: p.content_id, title: p.title, author_name: p.author_name, views: p.views, watch_seconds: p.watch_seconds, likes: p.likes, points: rewardForRank(s, i + 1), available: true })),
    exclusions: ex,
    entries: en.results,
    post_pending: true,
    post_items: await withPostImages(db, postPreview.map((p, i) => postPreviewRow(s, p, i))),
    podcast_items: await podcastPreview(db, s, podPreview),
  });
});

const PlanBody = z
  .object({
    theme_title: z.string().trim().max(30, "主题最多 30 字").default(""),
    theme_desc: z.string().trim().max(300, "说明最多 300 字").default(""),
    theme_only: z.boolean().default(false),
    post_entry_only: z.boolean().optional(),
    start_at: z.string().datetime({ offset: true }),
    end_at: z.string().datetime({ offset: true }),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();

function checkPlan(b: z.infer<typeof PlanBody>, now: number, allowPastStart: boolean) {
  const start = Date.parse(b.start_at);
  const end = Date.parse(b.end_at);
  if (/[<>]/.test(b.theme_title + b.theme_desc)) throw new AppError("VALIDATION_FAILED", [{ path: "theme_title", message: "不能包含 < 或 >", code: "invalid" }]);
  if (end <= now + 5 * 60_000) throw new AppError("VALIDATION_FAILED", [{ path: "end_at", message: "结算时间要晚于现在至少 5 分钟", code: "invalid" }]);
  if (start >= end) throw new AppError("VALIDATION_FAILED", [{ path: "start_at", message: "开始时间要早于结算时间", code: "invalid" }]);
  if (end - start > 62 * DAY) throw new AppError("VALIDATION_FAILED", [{ path: "start_at", message: "一期最长 62 天", code: "invalid" }]);
  if (!allowPastStart && start < now - 62 * DAY) throw new AppError("VALIDATION_FAILED", [{ path: "start_at", message: "开始时间太早", code: "invalid" }]);
  if (b.theme_only && !b.theme_title) throw new AppError("VALIDATION_FAILED", [{ path: "theme_title", message: "只统计报名作品时必须设主题", code: "invalid" }]);
  return { theme_title: b.theme_title, theme_desc: b.theme_desc, theme_only: b.theme_only, post_entry_only: b.post_entry_only, start_at: start, end_at: end };
}

/** 安排新一期 */
adminWeeklyRoutes.post("/weekly", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canManage);
  const db = c.env.DB;
  const now = nowMs();
  const p = checkPlan(await parseJson(c, PlanBody), now, false);
  const id = newId("wk");
  await db.batch([
    ...insertPlanStmts(db, id, p, actor.userId),
    auditStmt(db, { actor, action: "weekly.planned", targetType: "weekly_issue", targetId: id, after: { ...p, start_at: iso(p.start_at), end_at: iso(p.end_at) }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id }, 201);
});

async function plannedIssue(db: D1Database, id: string) {
  if (!ISSUE_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const issue = await db.prepare(`SELECT * FROM weekly_issues WHERE id = ?1`).bind(id).first<IssueRow>();
  if (!issue) throw new AppError("RESOURCE_NOT_FOUND");
  if (issue.status !== "planned") throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_published", user_message: "这一期已经结算公布，不能再修改" });
  return issue;
}

/** 修改排期（主题、说明、统计区间、结算时间） */
adminWeeklyRoutes.patch("/weekly/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canManage);
  const db = c.env.DB;
  const issue = await plannedIssue(db, c.req.param("id"));
  const now = nowMs();
  const p = checkPlan(await parseJson(c, PlanBody), now, true);
  const { periodStart, periodEnd } = periodOf(p.start_at, p.end_at);
  await db.batch([
    db
      .prepare(`UPDATE weekly_issues SET theme_title = ?2, theme_desc = ?3, theme_only = ?4, start_at = ?5, publish_at = ?6, period_start = ?7, period_end = ?8, post_entry_only = ?9 WHERE id = ?1 AND status = 'planned'`)
      .bind(issue.id, p.theme_title, p.theme_desc, p.theme_only ? 1 : 0, p.start_at, p.end_at, periodStart, periodEnd, (p.post_entry_only ?? issue.post_entry_only === 1) ? 1 : 0),
    ...renumberPlannedStmts(db),
    auditStmt(db, { actor, action: "weekly.plan_updated", targetType: "weekly_issue", targetId: issue.id, before: { theme_title: issue.theme_title, start_at: iso(issue.start_at), end_at: iso(issue.publish_at), theme_only: issue.theme_only === 1 }, after: { ...p, start_at: iso(p.start_at), end_at: iso(p.end_at) }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: issue.id });
});

/** 取消排期：报名记录一起清除（作品本身不受影响） */
adminWeeklyRoutes.delete("/weekly/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canManage);
  const db = c.env.DB;
  const issue = await plannedIssue(db, c.req.param("id"));
  const now = nowMs();
  await db.batch([
    db.prepare(`DELETE FROM weekly_entries WHERE issue_id = ?1`).bind(issue.id),
    db.prepare(`DELETE FROM weekly_exclusions WHERE issue_id = ?1`).bind(issue.id),
    db.prepare(`DELETE FROM weekly_issues WHERE id = ?1 AND status = 'planned'`).bind(issue.id),
    ...renumberPlannedStmts(db),
    auditStmt(db, { actor, action: "weekly.plan_deleted", targetType: "weekly_issue", targetId: issue.id, before: { theme_title: issue.theme_title, end_at: iso(issue.publish_at) }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { deleted: true });
});

const ExcludeBody = z.object({ content_id: z.string().regex(CONTENT_ID), reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();

/** 结算前把作品标记为“不参加本期”（如刷量） */
/** 可调整「不参加本期」名单的期：未结算的排期；或已公布但贴吧榜还没补结算的期（只限帖子） */
async function excludableIssue(db: D1Database, id: string, contentId: string) {
  if (!ISSUE_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const issue = await db.prepare(`SELECT * FROM weekly_issues WHERE id = ?1`).bind(id).first<IssueRow>();
  if (!issue) throw new AppError("RESOURCE_NOT_FOUND");
  if (issue.status === "planned") return issue;
  if (issue.post_settled_at == null && (await db.prepare(`SELECT kind FROM contents WHERE id = ?1`).bind(contentId).first<string>("kind")) === "post") return issue;
  throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_published", user_message: "这一期已经结算公布，不能再修改" });
}

/** 调整「不参加本期」：站主/超管/活动运营/二创审核可处理全部；投稿审核员只能处理报名本期的二创（判断是否切题） */
async function requireExcludeRight(db: D1Database, actor: ReturnType<typeof requireStaff>, issueId: string, contentId: string) {
  if (decide(actor, "submission.review").allowed || decide(actor, "weekly.manage").allowed) {
    requireAnyPermission(actor, ["submission.review", "weekly.manage"], canManage);
    return;
  }
  requirePermission(actor, "fanwork.review_pending");
  const entered = await db.prepare(`SELECT 1 FROM weekly_entries e JOIN contents c ON c.id = e.content_id AND c.kind = 'fan_work' WHERE e.content_id = ?1 AND e.issue_id = ?2`).bind(contentId, issueId).first();
  if (!entered) throw new AppError("PERMISSION_DENIED", { reason: "not_fan_entry", user_message: "投稿审核员只能处理报名本期主题的二创" });
}

adminWeeklyRoutes.post("/weekly/:id/exclusions", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const body = await parseJson(c, ExcludeBody);
  const issue = await excludableIssue(db, c.req.param("id"), body.content_id);
  await requireExcludeRight(db, actor, issue.id, body.content_id);
  const now = nowMs();
  const ct = await db
    .prepare(`SELECT c.created_by, c.kind, COALESCE(r.title, r2.title) AS title FROM contents c LEFT JOIN content_revisions r ON r.id = c.published_revision_id LEFT JOIN content_revisions r2 ON r2.content_id = c.id AND r2.revision_no = (SELECT MAX(revision_no) FROM content_revisions r3 WHERE r3.content_id = c.id) WHERE c.id = ?1`)
    .bind(body.content_id)
    .first<{ created_by: string; kind: string; title: string | null }>();
  const entered = await db.prepare(`SELECT 1 FROM weekly_entries WHERE content_id = ?1 AND issue_id = ?2`).bind(body.content_id, issue.id).first();
  await db.batch([
    db.prepare(`INSERT OR REPLACE INTO weekly_exclusions (issue_id, content_id, reason, excluded_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(issue.id, body.content_id, body.reason, actor.userId, now),
    auditStmt(db, { actor, action: "weekly.item_excluded", targetType: "weekly_issue", targetId: issue.id, after: { content_id: body.content_id }, reason: body.reason, requestId: c.get("requestId"), at: now }),
    // 报名作品被判定不切题：通知作者（作品本身照常公开）
    ...(ct && entered
      ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
          .bind(newId("ntf"), ct.created_by, `作品未列入每周必看第 ${issue.issue_no} 期`, `你的${ct.kind === "post" ? "帖子" : "作品"}「${ct.title ?? ""}」经审核不符合本期主题「${issue.theme_title}」，不参加本期排名，作品照常公开。原因：${body.reason}`, ct.kind === "post" ? `/community/p/${body.content_id}` : `/posts/${body.content_id}`, `weekly-ex:${issue.id}:${body.content_id}:${now}`, now)]
      : []),
  ]);
  return ok(c, { excluded: true });
});

adminWeeklyRoutes.delete("/weekly/:id/exclusions/:contentId", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const contentId = c.req.param("contentId");
  if (!CONTENT_ID.test(contentId)) throw new AppError("RESOURCE_NOT_FOUND");
  await requireExcludeRight(db, actor, c.req.param("id"), contentId);
  const issue = await excludableIssue(db, c.req.param("id"), contentId);
  const now = nowMs();
  await db.batch([
    db.prepare(`DELETE FROM weekly_exclusions WHERE issue_id = ?1 AND content_id = ?2`).bind(issue.id, contentId),
    auditStmt(db, { actor, action: "weekly.item_restored", targetType: "weekly_issue", targetId: issue.id, after: { content_id: contentId }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { restored: true });
});

const SettlePostsBody = z.object({ reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();

/** 补结算贴吧热帖榜：贴吧榜上线前已公布的期，按该期原本的统计区间与现行贴吧榜规则排名、发积分和通知（每期只能一次） */
adminWeeklyRoutes.post("/weekly/:id/settle-posts", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["submission.review", "weekly.manage"], canManage);
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!ISSUE_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, SettlePostsBody);
  const issue = await db.prepare(`SELECT * FROM weekly_issues WHERE id = ?1`).bind(id).first<IssueRow>();
  if (!issue) throw new AppError("RESOURCE_NOT_FOUND");
  if (issue.status !== "published") throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_published", user_message: "这一期还没结算，到结算时间会和二创榜一起结算" });
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  const r = await settlePostTrack(db, s, issue, now);
  await auditStmt(db, { actor, action: "weekly.posts_settled", targetType: "weekly_issue", targetId: issue.id, after: r, reason: body.reason, requestId: c.get("requestId"), at: now }).run();
  return ok(c, r);
});
