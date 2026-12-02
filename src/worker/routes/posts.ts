import { levelBonus } from "../services/member-growth";
import { growthSql, overrideSql, memberGrowth } from "../services/member-growth";
import { Hono } from "hono";
import { avatarUrl } from "../../shared/avatars";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, decodeCursor, encodeCursor, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireRecentAuth, requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { loadSettings, viewerAccess } from "../services/settings";
import { enforceMemberLimits, requireVerifiedEmail, hasUnlimitedUploads } from "../services/limits";
import { attachMediaStmts, loadPostMedia, mediaView, type PostMediaRow } from "./post-media";
import { pollIdOfPost, postPollStmts, PostPollInput } from "./polls";
import { purgeOfficial } from "../services/purge";
import { awardPostPublished, mentionInsertStmts, postMentionNotifyStmt, resolveMentions } from "../services/engagement";
import { weeklyEntryStmts } from "./weekly";

/**
 * 社区帖子（站主 2026-11-20 要求启用）。
 * - 官方动态：contents(kind='post', origin='official')，由有 community.post_official 的工作人员发布，直接公开。
 * - 会员讨论：contents(kind='post', origin='fan')，按“社区帖子审核方式”先审或先发后审。
 * 帖子正文是纯文本（React 渲染时转义，不解析 HTML），可附最多 9 张图片 + 1 段音频（贴吧，2026-11-20）；
 * 视频统一放二创区。评论（回复）、点赞、举报沿用既有接口。
 */
export const postRoutes = new Hono<AppBindings>();
export const adminPostRoutes = new Hono<AppBindings>();

const POST_ID = /^ct_[a-z0-9]{10,40}$/;
const PostCreate = z
  .object({
    title: z.string().trim().min(2, "标题至少 2 个字").max(60, "标题最多 60 字"),
    body_text: z.string().trim().max(2000, "内容最多 2000 字").default(""),
    series_id: z.string().min(4).max(64).nullable().default(null),
    media_ids: z.array(z.string().regex(/^pm_[a-z0-9]{10,40}$/)).max(10).default([]),
    /** 报名参加每周必看的某一期（贴吧热帖榜） */
    weekly_issue_id: z.string().max(64).nullable().optional(),
    /** 附一个简易投票（站主 2026-11-28） */
    poll: PostPollInput.nullable().optional(),
  })
  .strict()
  .refine((v) => v.body_text.length > 0 || v.media_ids.length > 0, { path: ["body_text"], message: "请填写内容，或附上图片 / 音频" });

interface PostRow {
  growth_points: number; manual_level: number | null;
  id: string;
  origin: "official" | "fan";
  created_by: string;
  identity_id: string;
  publication_status: string;
  published_at: number | null;
  pinned_at: number | null;
  created_at: number;
  title: string;
  body_text: string;
  review_status: string;
  display_name: string;
  avatar_asset_id: string | null;
  is_official_badge: number;
  series_id: string | null;
  series_title: string | null;
  series_slug: string | null;
  like_count: number;
  liked: number;
  comment_count: number;
  last_reply_at: number | null;
  has_poll: number;
}

// 以最新版本（公开时为公开版本）为准
const POST_SELECT = `
  SELECT c.id, c.origin, c.created_by, c.publication_status, c.published_at, c.pinned_at, c.created_at,
         r.title, r.body_text, r.review_status,
         ${growthSql} AS growth_points, ${overrideSql} AS manual_level, pi.display_name, pi.id AS identity_id, pi.avatar_asset_id,
         EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = c.author_identity_id AND b.revoked_at IS NULL) AS is_official_badge,
         s.id AS series_id, s.title AS series_title, s.slug AS series_slug,
         COALESCE(t.like_count, 0) AS like_count,
         EXISTS (SELECT 1 FROM likes l WHERE l.target_id = t.id AND l.user_id = ?1) AS liked,
         (SELECT COUNT(*) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS comment_count,
         (SELECT MAX(cm.created_at) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS last_reply_at,
         EXISTS (SELECT 1 FROM polls pl WHERE pl.post_id = c.id) AS has_poll
  FROM contents c
  JOIN content_revisions r ON r.id = COALESCE(c.published_revision_id, (SELECT r2.id FROM content_revisions r2 WHERE r2.content_id = c.id ORDER BY r2.revision_no DESC LIMIT 1))
  JOIN public_identities pi ON pi.id = c.author_identity_id
  LEFT JOIN series s ON s.id = c.primary_series_id
  LEFT JOIN interaction_targets t ON t.content_id = c.id`;

/** 作者可见的状态 */
function postState(r: PostRow): "published" | "pending" | "rejected" | "hidden" | "withdrawn" {
  if (r.publication_status === "published") return "published";
  if (r.publication_status === "archived") return "withdrawn";
  if (r.publication_status === "suspended") return "hidden";
  if (r.review_status === "rejected") return "rejected";
  return "pending";
}

function postView(r: PostRow, viewerId: string | null, full: boolean, media: PostMediaRow[] = []) {
  const body = full ? r.body_text : [...r.body_text].slice(0, 160).join("") + ([...r.body_text].length > 160 ? "…" : "");
  const images = media.filter((m) => m.kind === "image");
  return {
    id: r.id,
    kind: r.origin === "official" ? "official" : "discussion",
    title: r.title,
    body_text: body,
    author: { level: memberGrowth(r.growth_points, r.manual_level).level, display_name: r.display_name, is_official: r.origin === "official" || r.is_official_badge === 1, identity_id: r.origin === "official" ? null : r.identity_id, avatar_url: r.origin === "official" ? null : avatarUrl(r.avatar_asset_id) },
    series: r.series_id ? { id: r.series_id, title: r.series_title, slug: r.series_slug } : null,
    like_count: r.like_count,
    liked: r.liked === 1,
    comment_count: r.comment_count,
    // 列表只带前 3 张缩略图，详情带全部
    images: (full ? images : images.slice(0, 3)).map(mediaView),
    image_count: images.length,
    audio: media.filter((m) => m.kind === "audio").map(mediaView),
    last_reply_at: iso(r.last_reply_at),
    is_pinned: !!r.pinned_at,
    has_poll: r.has_poll === 1,
    is_mine: !!viewerId && r.created_by === viewerId,
    state: postState(r),
    published_at: iso(r.published_at),
    created_at: iso(r.created_at),
  };
}

async function assertSeries(db: D1Database, id: string | null) {
  if (!id) return;
  const s = await db.prepare(`SELECT id FROM series WHERE id = ?1 AND visibility = 'visible'`).bind(id).first();
  if (!s) throw new AppError("VALIDATION_FAILED", [{ path: "series_id", message: "关联的作品不存在", code: "invalid" }]);
}

function insertPostStmts(db: D1Database, a: { actor: Actor; origin: "official" | "fan"; body: z.infer<typeof PostCreate>; publish: boolean; now: number; contentId: string; revisionId: string }) {
  const { actor, origin, body, publish, now, contentId, revisionId } = a;
  return [
    db
      .prepare(`INSERT INTO contents (id, kind, origin, author_identity_id, created_by, primary_series_id, publication_status, version, created_at, updated_at) VALUES (?1, 'post', ?2, ?3, ?4, ?5, 'unpublished', 1, ?6, ?6)`)
      .bind(contentId, origin, actor.identityId, actor.userId, body.series_id, now),
    db
      .prepare(`INSERT INTO content_revisions (id, content_id, revision_no, title, synopsis, body_text, access_mode, rights_source, review_status, created_by, submitted_by, submitted_at, created_at, updated_at) VALUES (?1, ?2, 1, ?3, '', ?4, 'public', 'own_work', ?5, ?6, ?6, ?7, ?7, ?7)`)
      .bind(revisionId, contentId, body.title, body.body_text, publish ? "approved" : "submitted", actor.userId, now),
    db.prepare(`INSERT INTO revision_participants (revision_id, user_id, role) VALUES (?1, ?2, 'creator')`).bind(revisionId, actor.userId),
    ...(publish ? [db.prepare(`UPDATE contents SET publication_status = 'published', published_revision_id = ?2, published_at = ?3 WHERE id = ?1`).bind(contentId, revisionId, now)] : []),
  ];
}

// ── 公开：帖子列表 ─────────────────────────────────────────────
// 贴吧默认按“最后回复”排序（没有回复的按发帖时间），可切换“最新发布”；可筛选有图 / 有音频
postRoutes.get("/community/posts", async (c) => {
  const { actor } = await viewerAccess(c);
  const tab = c.req.query("tab") === "official" ? "official" : "discussion";
  const origin = tab === "official" ? "official" : "fan";
  const sort = tab === "discussion" ? (c.req.query("sort") ?? "reply") : "new";
  const filter = c.req.query("filter");
  const cursor = decodeCursor(c.req.query("cursor"));
  const limit = 20;
  const params: unknown[] = [actor?.userId ?? "", origin];
  const mediaCond =
    filter === "image" || filter === "audio"
      ? `AND EXISTS (SELECT 1 FROM post_media pm WHERE pm.content_id = q.id AND pm.status = 'attached' AND pm.kind = '${filter}')`
      : "";
  let cur = "";
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    cur = `AND q.pinned_at IS NULL AND (q.sort_at < ?3 OR (q.sort_at = ?3 AND q.id < ?4))`;
  }
  params.push((c.req.query("q")??"").trim().slice(0,100));
  const searchParam=params.length;
  params.push(limit + 1);
  const sortExpr = sort === "hot" ? "CAST(p.published_at + 86400000 * log2(1 + 4 * p.like_count + 6 * p.comment_count) AS INTEGER)" : sort === "reply" ? "MAX(COALESCE(p.last_reply_at, 0), p.published_at)" : "p.published_at";
  const rows = await c.env.DB.prepare(
    `SELECT * FROM (
       SELECT p.*, ${sortExpr} AS sort_at FROM (
         ${POST_SELECT}
         WHERE c.kind = 'post' AND c.origin = ?2 AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')
       ) p
     ) q
     WHERE instr(lower(q.title),lower(?${searchParam}))>0 ${mediaCond} ${cur}
     ORDER BY ${cursor ? "" : "q.pinned_at IS NULL, q.pinned_at DESC,"} q.sort_at DESC, q.id DESC LIMIT ?${params.length}`,
  )
    .bind(...params)
    .all<PostRow & { sort_at: number }>();
  const items = rows.results.slice(0, limit);
  const media = await loadPostMedia(c.env.DB, items.map((r) => r.id));
  const last = [...items].reverse().find((r) => !r.pinned_at);
  return ok(c, { items: items.map((r) => postView(r, actor?.userId ?? null, false, media.get(r.id))) }, 200, {
    next_cursor: rows.results.length > limit && last ? encodeCursor(last.sort_at, last.id) : null,
  });
});

// ── 公开：帖子详情（作者也能看自己待审 / 未通过的帖子） ──────────────
postRoutes.get("/community/posts/:id", async (c) => {
  const { actor } = await viewerAccess(c);
  const id = c.req.param("id");
  if (!POST_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await c.env.DB.prepare(`${POST_SELECT} WHERE c.id = ?2 AND c.kind = 'post' AND (s.id IS NULL OR s.visibility = 'visible')`).bind(actor?.userId ?? "", id).first<PostRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.publication_status !== "published" && r.created_by !== actor?.userId) throw new AppError("RESOURCE_NOT_FOUND");
  const media = await loadPostMedia(c.env.DB, [r.id]);
  return ok(c, { ...postView(r, actor?.userId ?? null, true, media.get(r.id)), poll_id: r.has_poll ? await pollIdOfPost(c.env.DB, r.id) : null });
});

// ── 会员发帖 ───────────────────────────────────────────────────
postRoutes.post("/community/posts", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, PostCreate);
  const { values: s } = await loadSettings(db);
  if (!s["community.posts_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "posts_disabled", user_message: "贴吧暂未开放发帖" });
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: `你已被禁言至 ${new Date(u.muted_until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}` });
  await requireVerifiedEmail(db, actor, "post", s);
  await assertSeries(db, body.series_id);
  const now = nowMs();
  const contentId = newId("ct");
  const revisionId = newId("cr");
  // 先核对附件，不合格的请求不计入发帖频率
  const attach = await attachMediaStmts(db, actor, body.media_ids, contentId, now);
  const exemptMediaPost = body.media_ids.length > 0 && hasUnlimitedUploads(actor);
  if (!exemptMediaPost) await enforceMemberLimits(db, actor, "post", s);
  if (!actor.staff && !exemptMediaPost) {
    const dayStart = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
    const today = await db.prepare(`SELECT COUNT(*) AS n FROM contents WHERE created_by = ?1 AND kind = 'post' AND created_at >= ?2`).bind(actor.userId, dayStart).first<{ n: number }>();
    const max = s["limits.post_per_day"] + 2 * await levelBonus(c.env.DB, actor.identityId);
    if ((today?.n ?? 0) >= max) throw new AppError("RATE_LIMITED", { reason: "daily_post_limit", max, user_message: `每人每天最多发 ${max} 篇帖子，明天再来吧` });
  }
  // 工作人员在讨论区发帖也直接公开；会员按审核方式
  const publish = !!actor.staff || s["community.post_review_mode"] === "post_moderation";
  const mentions = await resolveMentions(db, `${body.title}\n${body.body_text}`, actor.userId);
  const weekly = body.weekly_issue_id ? await weeklyEntryStmts(db, contentId, actor.userId, body.weekly_issue_id, now, "post") : [];
  if (body.poll && !actor.staff && !(s["polls.enabled"] && s["polls.member_post_polls"])) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "post_polls_disabled", user_message: "发帖附投票暂未开放" });
  const poll = body.poll ? await postPollStmts(db, actor, contentId, body.title, body.poll, now) : [];
  await runBatch(db, [
    ...insertPostStmts(db, { actor, origin: "fan", body, publish, now, contentId, revisionId }),
    ...attach.flatMap((st) => [st, guardChanged(db, "VERSION_CONFLICT")]),
    ...weekly,
    ...poll,
    ...mentionInsertStmts(db, "post", contentId, mentions, now),
    ...(publish ? [postMentionNotifyStmt(db, contentId, now)] : []),
    auditStmt(db, { actor, action: "community.post_create", targetType: "content", targetId: contentId, after: { title: body.title, published: publish, media: body.media_ids.length }, requestId: c.get("requestId"), at: now }),
  ]);
  if (publish) await awardPostPublished(c.env, contentId).catch(() => false);
  return ok(c, { post_id: contentId, state: publish ? "published" : "pending", message: publish ? "帖子已发布" : "帖子已提交，审核通过后公开显示" }, 201);
});

// ── 作者：报名 / 更换 / 退出每周必看（该期结算前） ─────────────────────
postRoutes.get("/community/posts/:id/weekly", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const own = await db.prepare(`SELECT 1 FROM contents WHERE id = ?1 AND created_by = ?2 AND kind = 'post' AND origin = 'fan'`).bind(c.req.param("id"), actor.userId).first();
  if (!own) throw new AppError("RESOURCE_NOT_FOUND");
  const cur = await db
    .prepare(`SELECT w.id, w.issue_no, w.theme_title, w.status, w.post_entry_only FROM weekly_entries e JOIN weekly_issues w ON w.id = e.issue_id WHERE e.content_id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; issue_no: number; theme_title: string; status: string; post_entry_only: number }>();
  return ok(c, { current: cur ? { ...cur, post_entry_only: cur.post_entry_only === 1 } : null });
});

postRoutes.put("/community/posts/:id/weekly", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  const body = await parseJson(c, z.object({ weekly_issue_id: z.string().max(64).nullable() }).strict());
  const own = await db.prepare(`SELECT 1 FROM contents WHERE id = ?1 AND created_by = ?2 AND kind = 'post' AND origin = 'fan' AND publication_status != 'archived'`).bind(id, actor.userId).first();
  if (!own) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  const stmts = await weeklyEntryStmts(db, id, actor.userId, body.weekly_issue_id, now, "post");
  if (stmts.length) {
    await runBatch(db, [
      ...stmts,
      auditStmt(db, { actor, action: "community.post_weekly_entry", targetType: "content", targetId: id, after: { weekly_issue_id: body.weekly_issue_id }, requestId: c.get("requestId"), at: now }),
    ]);
  }
  return ok(c, { weekly_issue_id: body.weekly_issue_id });
});

// ── 作者撤回 ───────────────────────────────────────────────────
postRoutes.delete("/community/posts/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const p = await db.prepare(`SELECT id, created_by, publication_status FROM contents WHERE id = ?1 AND kind = 'post'`).bind(c.req.param("id")).first<{ id: string; created_by: string; publication_status: string }>();
  if (!p || p.created_by !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (p.publication_status === "archived") return ok(c, { post_id: p.id, state: "withdrawn" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE contents SET publication_status = 'archived', pinned_at = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(p.id, now),
    // 未审核的版本一并撤回，避免继续留在审核队列
    db.prepare(`UPDATE content_revisions SET review_status = 'rejected', updated_at = ?2 WHERE content_id = ?1 AND review_status IN ('submitted','in_review')`).bind(p.id, now),
    auditStmt(db, { actor, action: "community.post_withdraw", targetType: "content", targetId: p.id, before: { status: p.publication_status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { post_id: p.id, state: "withdrawn" });
});

postRoutes.get("/me/posts", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`${POST_SELECT} WHERE c.kind = 'post' AND c.created_by = ?2 AND c.publication_status != 'archived' ORDER BY c.created_at DESC LIMIT 50`)
    .bind(actor.userId, actor.userId)
    .all<PostRow>();
  const media = await loadPostMedia(c.env.DB, rows.results.map((r) => r.id));
  return ok(c, rows.results.map((r) => postView(r, actor.userId, false, media.get(r.id))));
});

// ── 后台：帖子管理 ─────────────────────────────────────────────
adminPostRoutes.get("/community/posts", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon", "readonly"] });
  const status = c.req.query("status") ?? "pending";
  const where: Record<string, string> = {
    pending: `c.publication_status = 'unpublished' AND r.review_status IN ('submitted','in_review')`,
    published: `c.publication_status = 'published'`,
    hidden: `c.publication_status = 'suspended'`,
    rejected: `c.publication_status = 'unpublished' AND r.review_status = 'rejected'`,
  };
  if (!where[status]) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `SELECT q.*, u.login_name, u.muted_until, u.created_at AS user_created_at FROM (${POST_SELECT} WHERE c.kind = 'post' AND ${where[status]}) q
     JOIN users u ON u.id = q.created_by
     ORDER BY ${status === "pending" ? "q.created_at ASC" : "q.pinned_at IS NULL, q.created_at DESC"} LIMIT 100`,
  )
    .bind(actor.userId)
    .all<PostRow & { login_name: string; muted_until: number | null; user_created_at: number }>();
  const media = await loadPostMedia(c.env.DB, rows.results.map((r) => r.id));
  return ok(
    c,
    rows.results.map((r) => ({ ...postView(r, null, true, media.get(r.id)), user_id: r.created_by, login_name: r.login_name, muted_until: iso(r.muted_until), user_registered_at: iso(r.user_created_at) })),
  );
});

// 官方动态：直接公开
adminPostRoutes.post("/community/posts", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.post_official", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, PostCreate);
  await assertSeries(db, body.series_id);
  const now = nowMs();
  const contentId = newId("ct");
  const revisionId = newId("cr");
  const attach = await attachMediaStmts(db, actor, body.media_ids, contentId, now);
  await runBatch(db, [
    ...insertPostStmts(db, { actor, origin: "official", body, publish: true, now, contentId, revisionId }),
    ...attach.flatMap((st) => [st, guardChanged(db, "VERSION_CONFLICT")]),
    ...mentionInsertStmts(db, "post", contentId, await resolveMentions(db, `${body.title}\n${body.body_text}`, actor.userId), now),
    postMentionNotifyStmt(db, contentId, now),
    auditStmt(db, { actor, action: "community.official_post", targetType: "content", targetId: contentId, after: { title: body.title, media: body.media_ids.length }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { post_id: contentId, state: "published" }, 201);
});

const PostModerate = z.object({ action: z.enum(["approve", "reject", "hide", "restore", "pin", "unpin"]), reason: z.string().trim().min(1).max(200) }).strict();

adminPostRoutes.post("/community/posts/:id/moderation", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, PostModerate);
  const p = await db
    .prepare(
      `SELECT c.id, c.origin, c.created_by, c.publication_status, c.published_revision_id, c.pinned_at,
              (SELECT r.id FROM content_revisions r WHERE r.content_id = c.id ORDER BY r.revision_no DESC LIMIT 1) AS latest_revision_id,
              (SELECT r.review_status FROM content_revisions r WHERE r.content_id = c.id ORDER BY r.revision_no DESC LIMIT 1) AS latest_review_status
       FROM contents c WHERE c.id = ?1 AND c.kind = 'post'`,
    )
    .bind(c.req.param("id"))
    .first<{ id: string; origin: string; created_by: string; publication_status: string; published_revision_id: string | null; pinned_at: number | null; latest_revision_id: string; latest_review_status: string }>();
  if (!p) throw new AppError("RESOURCE_NOT_FOUND");
  // 官方动态只能由能发官方动态的人隐藏 / 恢复，避免社区管理员下架官方公告
  if (p.origin === "official" && ["hide", "restore"].includes(body.action) && !decide(actor, "community.post_official").allowed) throw new AppError("PERMISSION_DENIED");
  const now = nowMs();
  const pending = p.publication_status === "unpublished" && ["submitted", "in_review"].includes(p.latest_review_status);
  const stmts: D1PreparedStatement[] = [];
  let state: string;
  switch (body.action) {
    case "approve":
      if (!pending) throw new AppError("INVALID_STATE_TRANSITION");
      // 不能审核自己的帖子
      if (p.created_by === actor.userId) throw new AppError("PERMISSION_DENIED", { reason: "self_review", user_message: "不能审核自己发的帖子" });
      stmts.push(
        db.prepare(`UPDATE content_revisions SET review_status = 'approved', updated_at = ?2 WHERE id = ?1 AND review_status IN ('submitted','in_review')`).bind(p.latest_revision_id, now),
        guardChanged(db, "VERSION_CONFLICT"),
        db.prepare(`UPDATE contents SET publication_status = 'published', published_revision_id = ?2, published_at = ?3, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(p.id, p.latest_revision_id, now),
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你的帖子已通过审核', '', '/community/p/' || ?3, ?4, ?5)`).bind(newId("ntf"), p.created_by, p.id, `post-approved:${p.id}`, now),
        postMentionNotifyStmt(db, p.id, now),
      );
      state = "published";
      break;
    case "reject":
      if (!pending) throw new AppError("INVALID_STATE_TRANSITION");
      stmts.push(
        db.prepare(`UPDATE content_revisions SET review_status = 'rejected', updated_at = ?2 WHERE id = ?1 AND review_status IN ('submitted','in_review')`).bind(p.latest_revision_id, now),
        guardChanged(db, "VERSION_CONFLICT"),
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at) VALUES (?1, ?2, 'system', '你的帖子未通过审核', ?3, ?4, ?5)`).bind(newId("ntf"), p.created_by, `原因：${body.reason}`, `post-rejected:${p.id}`, now),
      );
      state = "rejected";
      break;
    case "hide":
      if (p.publication_status !== "published") throw new AppError("INVALID_STATE_TRANSITION");
      stmts.push(db.prepare(`UPDATE contents SET publication_status = 'suspended', pinned_at = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'published'`).bind(p.id, now), guardChanged(db, "VERSION_CONFLICT"));
      state = "hidden";
      break;
    case "restore":
      if (!(p.publication_status === "suspended" && p.published_revision_id) && p.latest_review_status !== "rejected") throw new AppError("INVALID_STATE_TRANSITION");
      if (p.publication_status === "suspended" && p.published_revision_id) {
        stmts.push(db.prepare(`UPDATE contents SET publication_status = 'published', version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'suspended'`).bind(p.id, now), guardChanged(db, "VERSION_CONFLICT"));
      } else {
        if (p.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "作者已撤回这篇帖子" });
        // 被拒绝后改判通过（审核记录不可改写，这里追加状态变更与审计）
        stmts.push(
          db.prepare(`UPDATE content_revisions SET review_status = 'approved', updated_at = ?2 WHERE id = ?1`).bind(p.latest_revision_id, now),
          db.prepare(`UPDATE contents SET publication_status = 'published', published_revision_id = ?2, published_at = ?3, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(p.id, p.latest_revision_id, now),
          postMentionNotifyStmt(db, p.id, now),
        );
      }
      state = "published";
      break;
    case "pin":
    case "unpin":
      if (p.publication_status !== "published") throw new AppError("INVALID_STATE_TRANSITION");
      stmts.push(db.prepare(`UPDATE contents SET pinned_at = ?2, updated_at = ?3 WHERE id = ?1`).bind(p.id, body.action === "pin" ? now : null, now));
      state = "published";
      break;
  }
  stmts.push(auditStmt(db, { actor, action: `community.post_${body.action}`, targetType: "content", targetId: p.id, before: { status: p.publication_status }, after: { state }, reason: body.reason, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  if (state === "published" && ["approve", "restore"].includes(body.action)) await awardPostPublished(c.env, p.id).catch(() => false);
  return ok(c, { post_id: p.id, state });
});

// ── 后台：彻底删除帖子（图片、音频、回复、点赞一起删除，操作记入审计；官方动态需能发官方动态的人） ──
const PostPurge = z.object({ reason: z.string().trim().min(1, "请填写删除原因").max(200) }).strict();
adminPostRoutes.post("/community/posts/:id/purge", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, PostPurge);
  const p = await db
    .prepare(`SELECT c.id, c.origin, c.created_by, c.publication_status, r.title FROM contents c LEFT JOIN content_revisions r ON r.id = (SELECT id FROM content_revisions WHERE content_id = c.id ORDER BY revision_no DESC LIMIT 1) WHERE c.id = ?1 AND c.kind = 'post'`)
    .bind(c.req.param("id"))
    .first<{ id: string; origin: string; created_by: string; publication_status: string; title: string }>();
  if (!p) throw new AppError("RESOURCE_NOT_FOUND");
  if (p.origin === "official" && !decide(actor, "community.post_official").allowed) throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  const r = await purgeOfficial(c.env, { actor, requestId: c.get("requestId"), contentIds: [p.id], reason: body.reason, snapshot: p, action: "community.post_purge" });
  return ok(c, r);
});