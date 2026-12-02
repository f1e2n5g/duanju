import { growthSql, overrideSql, memberGrowth } from "../services/member-growth";
import { Hono, type Context } from "hono";
import { avatarUrl } from "../../shared/avatars";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, decodeCursor, encodeCursor, guardChanged, ok, pageLimit, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { DAY, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { loadSettings, viewerAccess } from "../services/settings";
import { recordEventStmts } from "../services/stats";
import { enforceMemberLimits, requireVerifiedEmail } from "../services/limits";
import { sha256Hex } from "../lib/crypto";
import { clientIp } from "../lib/client-info";
import { awardLikeReceived, awardPostReply, commentMentionNotifyStmt, mentionInsertStmts, resolveMentions } from "../services/engagement";

export const communityRoutes = new Hono<AppBindings>();
export const adminCommunityRoutes = new Hono<AppBindings>();

/** 内容可互动：已发布且所属作品可见 */
async function assertInteractable(db: D1Database, contentId: string) {
  const c = await db
    .prepare(`SELECT c.id FROM contents c LEFT JOIN series s ON s.id = c.primary_series_id WHERE c.id = ?1 AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')`)
    .bind(contentId)
    .first();
  if (!c) throw new AppError("RESOURCE_NOT_FOUND");
}

function targetStmt(db: D1Database, type: "content" | "comment", id: string, now: number) {
  return type === "content"
    ? db.prepare(`INSERT OR IGNORE INTO interaction_targets (id, target_type, content_id, created_at) VALUES (?1, 'content', ?2, ?3)`).bind(newId("tg"), id, now)
    : db.prepare(`INSERT OR IGNORE INTO interaction_targets (id, target_type, comment_id, created_at) VALUES (?1, 'comment', ?2, ?3)`).bind(newId("tg"), id, now);
}

function assertNotMuted(actor: Actor, mutedUntil: number | null) {
  if (mutedUntil && mutedUntil > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(mutedUntil) });
  void actor;
}

// ── 点赞：添加 / 取消分别为 PUT / DELETE（天然幂等） ─────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function setLike(c: Context<AppBindings, any>, type: "content" | "comment", id: string, on: boolean) {
  const actor = requireUser(c);
  const db = c.env.DB;
  const now = nowMs();
  if (type === "content") await assertInteractable(db, id);
  else {
    const cm = await db.prepare(`SELECT content_id FROM comments WHERE id = ?1 AND status = 'published'`).bind(id).first<{ content_id: string }>();
    if (!cm) throw new AppError("RESOURCE_NOT_FOUND");
    await assertInteractable(db, cm.content_id);
  }
  await rateLimit(db, `like:${actor.userId}`, 120, 60_000);
  const col = type === "content" ? "content_id" : "comment_id";
  await runBatch(db, [
    targetStmt(db, type, id, now),
    on
      ? db.prepare(`INSERT OR IGNORE INTO likes (user_id, target_id, created_at) SELECT ?1, id, ?2 FROM interaction_targets WHERE ${col} = ?3`).bind(actor.userId, now, id)
      : db.prepare(`DELETE FROM likes WHERE user_id = ?1 AND target_id = (SELECT id FROM interaction_targets WHERE ${col} = ?2)`).bind(actor.userId, id),
    ...(on && type === "content" ? [db.prepare(
      `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
       SELECT ?1, c.created_by, 'system', pi.display_name || ' 给你的投稿点了红心', r.title,
              CASE c.kind WHEN 'post' THEN '/community/p/' ELSE '/posts/' END || c.id, ?2, ?3
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       JOIN public_identities pi ON pi.id = ?4
       WHERE c.id = ?5 AND c.origin = 'fan' AND c.kind IN ('fan_work', 'post') AND c.created_by != ?6`
    ).bind(newId("ntf"), `submission-like:${id}:${actor.userId}`, now, actor.identityId, id, actor.userId)] : []),
  ]);
  const t = await db.prepare(`SELECT like_count FROM interaction_targets WHERE ${col} = ?1`).bind(id).first<{ like_count: number }>();
  if (on) await awardLikeReceived(c.env, type, id, actor.userId).catch(() => false);
  return ok(c, { liked: on, like_count: t?.like_count ?? 0 });
}
communityRoutes.put("/contents/:id/like", (c) => setLike(c, "content", c.req.param("id"), true));
communityRoutes.delete("/contents/:id/like", (c) => setLike(c, "content", c.req.param("id"), false));
communityRoutes.put("/comments/:id/like", (c) => setLike(c, "comment", c.req.param("id"), true));
communityRoutes.delete("/comments/:id/like", (c) => setLike(c, "comment", c.req.param("id"), false));

// ── 追剧 ───────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function setFollow(c: Context<AppBindings, any>, on: boolean) {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id") as string;
  const s = await db.prepare(`SELECT id FROM series WHERE id = ?1 AND visibility = 'visible'`).bind(id).first();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  // 可选：从哪件二创发起的追剧（计入该作品 KPI）
  let source: string | null = null;
  const raw = on ? await c.req.text() : "";
  if (raw) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new AppError("VALIDATION_FAILED"); }
    const p = z.object({ source_content_id: z.string().min(4).max(64).optional() }).strict().safeParse(parsed);
    if (!p.success) throw new AppError("VALIDATION_FAILED");
    if (p.data.source_content_id) {
      const fw = await db.prepare(`SELECT id FROM contents WHERE id = ?1 AND kind = 'fan_work' AND publication_status = 'published' AND primary_series_id = ?2`).bind(p.data.source_content_id, id).first<{ id: string }>();
      source = fw?.id ?? null;
    }
  }
  if (on) await db.prepare(`INSERT OR IGNORE INTO series_follows (user_id, series_id, created_at, source_content_id) VALUES (?1, ?2, ?3, ?4)`).bind(actor.userId, id, nowMs(), source).run();
  else await db.prepare(`DELETE FROM series_follows WHERE user_id = ?1 AND series_id = ?2`).bind(actor.userId, id).run();
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM series_follows WHERE series_id = ?1`).bind(id).first<{ n: number }>();
  return ok(c, { following: on, follower_count: n?.n ?? 0 });
}
communityRoutes.put("/series/:id/follow", (c) => setFollow(c, true));
communityRoutes.delete("/series/:id/follow", (c) => setFollow(c, false));

communityRoutes.get("/me/following", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT s.id, s.slug, s.title, s.update_status, s.planned_episode_count, f.created_at,
            (SELECT COUNT(*) FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published') AS published_count,
            (SELECT MAX(e.episode_no) FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published') AS latest_episode_no,
            (SELECT e.id FROM watch_progress wp JOIN episodes e ON e.content_id = wp.content_id WHERE wp.user_id = ?1 AND e.series_id = s.id ORDER BY wp.updated_at DESC LIMIT 1) AS last_episode_id,
            (SELECT e.episode_no FROM watch_progress wp JOIN episodes e ON e.content_id = wp.content_id WHERE wp.user_id = ?1 AND e.series_id = s.id ORDER BY wp.updated_at DESC LIMIT 1) AS last_episode_no,
            -- 封面：最近看过的一支 → 第一集 → 最新的花絮
            COALESCE(
              (SELECT wp.content_id FROM watch_progress wp JOIN contents c ON c.id = wp.content_id AND c.publication_status = 'published' WHERE wp.user_id = ?1 AND c.primary_series_id = s.id ORDER BY wp.updated_at DESC LIMIT 1),
              (SELECT e.content_id FROM episodes e JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published' WHERE e.series_id = s.id ORDER BY e.season_no, e.episode_no LIMIT 1),
              (SELECT c.id FROM contents c WHERE c.primary_series_id = s.id AND c.kind = 'official_extra' AND c.publication_status = 'published' ORDER BY c.published_at DESC LIMIT 1)
            ) AS cover_content_id
     FROM series_follows f JOIN series s ON s.id = f.series_id AND s.visibility = 'visible'
     WHERE f.user_id = ?1 ORDER BY f.created_at DESC LIMIT 100`,
  )
    .bind(actor.userId)
    .all<{ created_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at) })));
});

// ── 分享计数（每人每天每内容计一次） ─────────────────────────────
communityRoutes.post("/contents/:id/shares", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  await assertInteractable(db, id);
  const anonCookie = c.req.header("Cookie")?.match(/(?:__Host-)?wkkw_anon=([A-Za-z0-9_-]+)/)?.[1] ?? clientIp(c) ?? "anon";
  const key = actor ? `u:${actor.userId}` : `a:${await sha256Hex(anonCookie)}`;
  await rateLimit(db, `share:${key}`, 60, 3600_000);
  const r = await db.batch(recordEventStmts(db, id, "share", key, nowMs()));
  // 每人每天每内容只计一次：counted 告诉前端这次是否让计数 +1
  return ok(c, { shared: true, counted: r[1]?.meta.changes === 1 });
});

// ── 评论 ───────────────────────────────────────────────────────
const CommentCreate = z
  .object({ body_text: z.string().trim().min(1, "请输入评论内容"), is_spoiler: z.boolean().default(false), parent_id: z.string().min(4).max(64).nullable().default(null) })
  .strict()
  .refine((b) => [...b.body_text].length <= 500, { message: "评论最多 500 字", path: ["body_text"] });

interface CommentRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  root_id: string | null;
  body_text: string;
  is_spoiler: number;
  status: string;
  is_pinned: number;
  reply_count: number;
  created_at: number;
  growth_points: number; manual_level: number | null;
  display_name: string;
  avatar_asset_id: string | null;
  like_count: number;
  liked: number;
  is_official: number;
}

const COMMENT_SELECT = `
  SELECT cm.id, cm.user_id, cm.parent_id, cm.root_id, cm.body_text, cm.is_spoiler, cm.status, cm.is_pinned, cm.reply_count, cm.created_at,
         ${growthSql} AS growth_points, ${overrideSql} AS manual_level, pi.display_name, pi.avatar_asset_id, COALESCE(t.like_count, 0) AS like_count,
         EXISTS (SELECT 1 FROM likes l WHERE l.target_id = t.id AND l.user_id = ?1) AS liked,
         EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = cm.author_identity_id AND b.revoked_at IS NULL) AS is_official
  FROM comments cm JOIN public_identities pi ON pi.id = cm.author_identity_id
  LEFT JOIN interaction_targets t ON t.comment_id = cm.id`;

function commentView(r: CommentRow, viewerId: string | null) {
  const visibleText = r.status === "published" || (r.status === "pending" && r.user_id === viewerId);
  return {
    id: r.id,
    parent_id: r.parent_id,
    root_id: r.root_id,
    author: { level: r.status === "deleted" ? null : memberGrowth(r.growth_points, r.manual_level).level, display_name: r.status === "deleted" ? "" : r.display_name, is_official: r.is_official === 1, avatar_url: r.status === "deleted" ? null : avatarUrl(r.avatar_asset_id) },
    body_text: visibleText ? r.body_text : r.status === "deleted" ? "该评论已删除" : "该评论已隐藏",
    is_spoiler: r.is_spoiler === 1,
    status: r.status,
    is_mine: r.user_id === viewerId,
    is_pinned: r.is_pinned === 1,
    reply_count: r.reply_count,
    like_count: r.like_count,
    liked: r.liked === 1,
    created_at: iso(r.created_at),
  };
}

communityRoutes.get("/contents/:id/comments", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const contentId = c.req.param("id");
  await assertInteractable(db, contentId);
  const sort = c.req.query("sort") === "popular" ? "popular" : "newest";
  const limit = pageLimit(c.req.query("limit"));
  const cursor = decodeCursor(c.req.query("cursor"));
  const viewer = actor?.userId ?? "";
  // 主评论：公开评论 + 本人待审评论（他人的待审/隐藏文本不返回）
  const order = sort === "popular" ? "cm.is_pinned DESC, like_count DESC, cm.created_at DESC, cm.id DESC" : "cm.is_pinned DESC, cm.created_at DESC, cm.id DESC";
  const params: unknown[] = [viewer, contentId];
  let cur = "";
  if (cursor && sort === "newest") {
    params.push(cursor[0], cursor[1]);
    cur = `AND cm.is_pinned = 0 AND (cm.created_at < ?3 OR (cm.created_at = ?3 AND cm.id < ?4))`;
  }
  // 「最热」按点赞排序，无法用时间游标，改用 offset 翻页
  const offsetRaw = Number(c.req.query("offset") ?? 0);
  const offset = sort === "popular" && Number.isInteger(offsetRaw) && offsetRaw > 0 ? Math.min(offsetRaw, 10000) : 0;
  params.push(limit + 1);
  const tops = await db
    .prepare(
      `${COMMENT_SELECT} WHERE cm.content_id = ?2 AND cm.root_id IS NULL
         AND (cm.status = 'published' OR (cm.status = 'pending' AND cm.user_id = ?1) OR (cm.status = 'deleted' AND cm.reply_count > 0))
         ${cur} ORDER BY ${order} LIMIT ?${params.length} OFFSET ${offset}`,
    )
    .bind(...params)
    .all<CommentRow>();
  const items = tops.results.slice(0, limit);
  const out = [];
  for (const t of items) {
    const replies = await db
      .prepare(`${COMMENT_SELECT} WHERE cm.root_id = ?2 AND (cm.status = 'published' OR (cm.status = 'pending' AND cm.user_id = ?1)) ORDER BY cm.created_at LIMIT 20`)
      .bind(viewer, t.id)
      .all<CommentRow>();
    out.push({ ...commentView(t, actor?.userId ?? null), replies: replies.results.map((r) => commentView(r, actor?.userId ?? null)) });
  }
  const last = items[items.length - 1];
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM comments WHERE content_id = ?1 AND status = 'published'`).bind(contentId).first<{ n: number }>();
  const more = tops.results.length > limit && !!last;
  return ok(c, { items: out, total: total?.n ?? 0 }, 200, {
    next_cursor: more && sort === "newest" ? encodeCursor(last.created_at, last.id) : null,
    next_offset: more && sort === "popular" ? offset + limit : null,
  });
});

communityRoutes.post("/contents/:id/comments", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const contentId = c.req.param("id");
  const body = await parseJson(c, CommentCreate);
  const { values: s } = await loadSettings(db);
  if (!s["community.comments_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "comments_disabled" });
  await assertInteractable(db, contentId);
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  assertNotMuted(actor, u?.muted_until ?? null);
  await requireVerifiedEmail(db, actor, "comment", s);
  await enforceMemberLimits(db, actor, "comment", s);
  const now = nowMs();
  let rootId: string | null = null;
  let parentAuthor: string | null = null;
  if (body.parent_id) {
    const p = await db.prepare(`SELECT id, root_id, user_id, status FROM comments WHERE id = ?1 AND content_id = ?2`).bind(body.parent_id, contentId).first<{ id: string; root_id: string | null; user_id: string; status: string }>();
    if (!p || p.status !== "published") throw new AppError("RESOURCE_NOT_FOUND");
    rootId = p.root_id ?? p.id;
    parentAuthor = p.user_id;
  }
  const status = s["community.comment_review_mode"] === "pre_moderation" ? "pending" : "published";
  const id = newId("cm");
  const stmts = [
    db
      .prepare(
        `INSERT INTO comments (id, content_id, author_identity_id, user_id, parent_id, root_id, body_text, is_spoiler, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
      )
      .bind(id, contentId, actor.identityId, actor.userId, body.parent_id, rootId, body.body_text, body.is_spoiler ? 1 : 0, status, now),
    db.prepare(`INSERT INTO comment_revisions (id, comment_id, revision_no, body_text, is_spoiler, editor_id, created_at) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6)`).bind(newId("cmr"), id, body.body_text, body.is_spoiler ? 1 : 0, actor.userId, now),
    ...mentionInsertStmts(db, "comment", id, await resolveMentions(db, body.body_text, actor.userId), now),
  ];
  if (status === "published") stmts.push(...publishSideEffects(db, { id, rootId, parentAuthor, authorId: actor.userId, contentId }, now));
  await runBatch(db, stmts);
  if (status === "published") await awardPostReply(c.env, id).catch(() => false);
  return ok(c, { comment_id: id, status, message: status === "pending" ? "评论已提交，审核通过后公开显示" : "评论已发布" }, 201);
});

/** 评论公开时的副作用：根评论回复数、回复通知（去重键防重复） */
function publishSideEffects(db: D1Database, cm: { id: string; rootId: string | null; parentAuthor: string | null; authorId: string; contentId: string }, now: number) {
  const out: D1PreparedStatement[] = [];
  if (cm.rootId) out.push(db.prepare(`UPDATE comments SET reply_count = reply_count + 1 WHERE id = ?1`).bind(cm.rootId));
  if (cm.parentAuthor && cm.parentAuthor !== cm.authorId) {
    out.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
           VALUES (?1, ?2, 'comment_reply', (SELECT pi.display_name || ' 回复了你的评论' FROM comments reply JOIN public_identities pi ON pi.id = reply.author_identity_id WHERE reply.id = ?6), '', COALESCE((SELECT '/watch/' || e.id FROM episodes e WHERE e.content_id = ?5), (SELECT '/community/p/' || c.id FROM contents c WHERE c.id = ?5 AND c.kind = 'post'), '/posts/' || ?5), ?3, ?4)`,
        )
        .bind(newId("ntf"), cm.parentAuthor, `reply:${cm.id}`, now, cm.contentId, cm.id),
    );
  }
  out.push(db.prepare(
    `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
     SELECT ?1, c.created_by, 'system', pi.display_name || ' 评论了你的投稿', r.title,
            CASE c.kind WHEN 'post' THEN '/community/p/' ELSE '/posts/' END || c.id, ?2, ?3
     FROM comments cm JOIN contents c ON c.id = cm.content_id
     JOIN content_revisions r ON r.id = c.published_revision_id JOIN public_identities pi ON pi.id = cm.author_identity_id
     WHERE cm.id = ?4 AND cm.status = 'published' AND c.origin = 'fan' AND c.kind IN ('fan_work', 'post')
       AND c.created_by != cm.user_id AND c.created_by IS NOT ?5
       AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.source_type = 'comment' AND m.source_id = cm.id AND m.user_id = c.created_by)`
  ).bind(newId("ntf"), `submission-comment:${cm.id}`, now, cm.id, cm.parentAuthor));
  out.push(commentMentionNotifyStmt(db, cm.id, now));
  return out;
}

communityRoutes.delete("/comments/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const cm = await db.prepare(`SELECT id, user_id, status, root_id FROM comments WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; user_id: string; status: string; root_id: string | null }>();
  if (!cm || cm.user_id !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (cm.status === "deleted") return ok(c, { comment_id: cm.id, status: "deleted" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE comments SET status = 'deleted', updated_at = ?2, version = version + 1 WHERE id = ?1 AND status != 'deleted'`).bind(cm.id, now),
    ...(cm.status === "published" && cm.root_id ? [db.prepare(`UPDATE comments SET reply_count = MAX(reply_count - 1, 0) WHERE id = ?1`).bind(cm.root_id)] : []),
  ]);
  return ok(c, { comment_id: cm.id, status: "deleted" });
});

// ── 举报 ───────────────────────────────────────────────────────
const ReportCreate = z
  .object({ target_type: z.enum(["content", "comment"]), target_id: z.string().min(4).max(64), reason_code: z.enum(["infringement", "harassment", "spam", "spoiler", "other"]), detail_text: z.string().trim().max(500).default("") })
  .strict();

communityRoutes.post("/reports", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, ReportCreate);
  await rateLimit(db, `report:${actor.userId}`, 20, 3600_000);
  const now = nowMs();
  let snapshot: string | null = null;
  if (body.target_type === "comment") {
    const cm = await db.prepare(`SELECT body_text, status FROM comments WHERE id = ?1`).bind(body.target_id).first<{ body_text: string; status: string }>();
    if (!cm || !["published", "pending"].includes(cm.status)) throw new AppError("RESOURCE_NOT_FOUND");
    snapshot = cm.body_text;
  } else await assertInteractable(db, body.target_id);
  const col = body.target_type === "content" ? "content_id" : "comment_id";
  const id = newId("rpt");
  try {
    await runBatch(db, [
      targetStmt(db, body.target_type, body.target_id, now),
      db
        .prepare(`INSERT INTO reports (id, reporter_id, target_id, reason_code, detail_text, snapshot_text, created_at) SELECT ?1, ?2, id, ?3, ?4, ?5, ?6 FROM interaction_targets WHERE ${col} = ?7`)
        .bind(id, actor.userId, body.reason_code, body.detail_text, snapshot, now, body.target_id),
    ]);
  } catch (e) {
    if (String((e as Error).message).includes("UNIQUE")) return ok(c, { report_id: null, status: "already_reported", message: "你已举报过，正在处理中" });
    throw e;
  }
  return ok(c, { report_id: id, status: "open", message: "举报已提交，我们会尽快处理" }, 201);
});

// ── 站内通知 ───────────────────────────────────────────────────
communityRoutes.get("/notifications", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`SELECT id, template, title, body, link_path, read_at, created_at FROM notifications WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 50`)
    .bind(actor.userId)
    .all<{ read_at: number | null; created_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, read_at: iso(r.read_at), created_at: iso(r.created_at) })));
});
communityRoutes.get("/notifications/unread-count", async (c) => {
  const actor = requireUser(c);
  const r = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?1 AND read_at IS NULL`).bind(actor.userId).first<{ n: number }>();
  return ok(c, { count: r?.n ?? 0 });
});

/** @提及候选：按昵称前缀（其次包含）找会员，最多 8 个 */
communityRoutes.get("/mentions/suggest", async (c) => {
  const actor = requireUser(c);
  const q = (c.req.query("q") ?? "").trim().slice(0, 30);
  if (!q) return ok(c, []);
  await rateLimit(c.env.DB, `mention-suggest:${actor.userId}`, 120, 60_000);
  const like = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const rows = await c.env.DB.prepare(
    `SELECT pi.id, pi.display_name, pi.avatar_asset_id FROM public_identities pi JOIN users u ON u.id = pi.owner_user_id
     WHERE pi.kind = 'personal' AND pi.status = 'active' AND u.status = 'active' AND pi.owner_user_id != ?3 AND pi.display_name LIKE ?2 ESCAPE '\\'
     ORDER BY (pi.display_name LIKE ?1 ESCAPE '\\') DESC, length(pi.display_name), pi.display_name LIMIT 8`,
  )
    .bind(`${like}%`, `%${like}%`, actor.userId)
    .all<{ id: string; display_name: string; avatar_asset_id: string | null }>();
  return ok(c, rows.results.map((r) => ({ identity_id: r.id, display_name: r.display_name, avatar_url: avatarUrl(r.avatar_asset_id) })));
});

communityRoutes.put("/notifications/:id/read", async (c) => {
  const actor = requireUser(c);
  await c.env.DB.prepare(`UPDATE notifications SET read_at = ?3 WHERE id = ?1 AND user_id = ?2 AND read_at IS NULL`).bind(c.req.param("id"), actor.userId, nowMs()).run();
  return ok(c, { id: c.req.param("id"), read: true });
});
communityRoutes.post("/notifications/read-all", async (c) => {
  const actor = requireUser(c);
  await c.env.DB.prepare(`UPDATE notifications SET read_at = ?2 WHERE user_id = ?1 AND read_at IS NULL`).bind(actor.userId, nowMs()).run();
  return ok(c, { read: true });
});

// ── 后台：评论审核、举报处理、禁言 ─────────────────────────────────
adminCommunityRoutes.get("/comments", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon", "readonly"] });
  const status = c.req.query("status") ?? "pending";
  if (!["pending", "published", "hidden", "rejected"].includes(status)) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `SELECT cm.id, cm.body_text, cm.is_spoiler, cm.status, cm.is_pinned, cm.created_at, cm.parent_id, pi.display_name, u.login_name, u.muted_until, u.id AS user_id,
            r.title AS content_title, e.episode_no, e.id AS episode_id
     FROM comments cm JOIN public_identities pi ON pi.id = cm.author_identity_id JOIN users u ON u.id = cm.user_id
     JOIN contents c ON c.id = cm.content_id LEFT JOIN content_revisions r ON r.id = c.published_revision_id LEFT JOIN episodes e ON e.content_id = c.id
     WHERE cm.status = ?1 ORDER BY cm.created_at ${status === "pending" ? "ASC" : "DESC"} LIMIT 100`,
  )
    .bind(status)
    .all<{ created_at: number; muted_until: number | null } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at), muted_until: iso(r.muted_until) })));
});

const Moderate = z.object({ action: z.enum(["approve", "reject", "hide", "restore", "pin", "unpin"]), reason: z.string().trim().min(1).max(200) }).strict();
const TRANSITIONS: Record<string, { from: string[]; to: string | null; act: string }> = {
  approve: { from: ["pending"], to: "published", act: "approve_comment" },
  reject: { from: ["pending"], to: "rejected", act: "reject_comment" },
  hide: { from: ["published"], to: "hidden", act: "hide_comment" },
  restore: { from: ["hidden", "rejected"], to: "published", act: "restore_comment" },
  pin: { from: ["published"], to: null, act: "pin_comment" },
  unpin: { from: ["published"], to: null, act: "unpin_comment" },
};

adminCommunityRoutes.post("/comments/:id/moderation", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, Moderate);
  const cm = await db.prepare(`SELECT id, status, user_id, root_id, parent_id, content_id FROM comments WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; status: string; user_id: string; root_id: string | null; parent_id: string | null; content_id: string }>();
  if (!cm) throw new AppError("RESOURCE_NOT_FOUND");
  const tr = TRANSITIONS[body.action]!;
  if (!tr.from.includes(cm.status)) throw new AppError("INVALID_STATE_TRANSITION");
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [];
  if (tr.to) {
    stmts.push(db.prepare(`UPDATE comments SET status = ?2, version = version + 1, updated_at = ?3 WHERE id = ?1 AND status = ?4`).bind(cm.id, tr.to, now, cm.status), guardChanged(db, "VERSION_CONFLICT"));
    if (tr.to === "published") {
      const parentAuthor = cm.parent_id ? (await db.prepare(`SELECT user_id FROM comments WHERE id = ?1`).bind(cm.parent_id).first<{ user_id: string }>())?.user_id ?? null : null;
      stmts.push(...publishSideEffects(db, { id: cm.id, rootId: cm.root_id, parentAuthor, authorId: cm.user_id, contentId: cm.content_id }, now));
    }
    if (cm.status === "published" && cm.root_id) stmts.push(db.prepare(`UPDATE comments SET reply_count = MAX(reply_count - 1, 0) WHERE id = ?1`).bind(cm.root_id));
    if (body.action === "reject") {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at) VALUES (?1, ?2, 'comment_rejected', '你的评论未通过审核', ?3, ?4, ?5)`).bind(newId("ntf"), cm.user_id, `原因：${body.reason}`, `rejected:${cm.id}`, now),
      );
    }
  } else {
    stmts.push(db.prepare(`UPDATE comments SET is_pinned = ?2, updated_at = ?3 WHERE id = ?1`).bind(cm.id, body.action === "pin" ? 1 : 0, now));
  }
  stmts.push(
    db.prepare(`INSERT INTO moderation_actions (id, action, comment_id, affected_user_id, reason, actor_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(newId("mod"), tr.act, cm.id, cm.user_id, body.reason, actor.userId, now),
    auditStmt(db, { actor, action: `community.${tr.act}`, targetType: "comment", targetId: cm.id, before: { status: cm.status }, after: { status: tr.to ?? cm.status }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  if (tr.to === "published") await awardPostReply(c.env, cm.id).catch(() => false);
  return ok(c, { comment_id: cm.id, status: tr.to ?? cm.status });
});

adminCommunityRoutes.get("/reports", async (c) => {
  const actor = requireStaff(c);
  const fanOnly = c.req.query("kind") === "fan_work";
  requirePermission(actor, fanOnly && decide(actor, "fanwork.moderate").allowed ? "fanwork.moderate" : "community.moderate", { modes: ["all", "addon", "readonly"] });
  const status = c.req.query("status") ?? "open";
  if (!["open", "actioned", "dismissed"].includes(status)) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `WITH counted AS (SELECT reports.*, COUNT(*) OVER (PARTITION BY target_id) AS report_count FROM reports WHERE status = ?1)
     SELECT rp.report_count, rp.id, rp.reason_code, rp.detail_text, rp.snapshot_text, rp.status, rp.created_at, rp.resolution, u.login_name AS reporter,
            t.target_type, t.content_id, t.comment_id, cm.status AS comment_status, cm.body_text AS comment_text,
            tc.kind AS content_kind, tc.publication_status AS content_status,
            (SELECT r.title FROM content_revisions r WHERE r.content_id = tc.id ORDER BY r.revision_no DESC LIMIT 1) AS content_title,
            (SELECT substr(r.body_text, 1, 300) FROM content_revisions r WHERE r.content_id = tc.id ORDER BY r.revision_no DESC LIMIT 1) AS content_excerpt
     FROM counted rp JOIN users u ON u.id = rp.reporter_id JOIN interaction_targets t ON t.id = rp.target_id
     LEFT JOIN comments cm ON cm.id = t.comment_id
     LEFT JOIN contents tc ON tc.id = t.content_id
     ${fanOnly ? "WHERE tc.kind = 'fan_work' AND tc.origin = 'fan' AND t.target_type = 'content'" : ""}
     ORDER BY ${status === "open" ? "(rp.report_count >= 3) DESC," : ""} rp.created_at ${status === "open" ? "ASC" : "DESC"} LIMIT 100`,
  )
    .bind(status)
    .all<{ created_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at) })));
});

const ReportResolve = z.object({ action: z.enum(["hide_comment", "hide_post", "hide_fan_work", "dismiss"]), reason: z.string().trim().min(1).max(200) }).strict();
adminCommunityRoutes.post("/reports/:id/resolve", async (c) => {
  const actor = requireStaff(c);
  const fanOnly = c.req.query("kind") === "fan_work";
  requirePermission(actor, fanOnly && decide(actor, "fanwork.moderate").allowed ? "fanwork.moderate" : "community.moderate", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, ReportResolve);
  const rp = await db
    .prepare(
      `SELECT rp.id, rp.status, rp.reporter_id, t.comment_id, t.content_id, tc.kind AS content_kind, tc.origin AS content_origin
       FROM reports rp JOIN interaction_targets t ON t.id = rp.target_id LEFT JOIN contents tc ON tc.id = t.content_id WHERE rp.id = ?1`,
    )
    .bind(c.req.param("id"))
    .first<{ id: string; status: string; reporter_id: string; comment_id: string | null; content_id: string | null; content_kind: string | null; content_origin: string | null }>();
  if (fanOnly && (!rp || rp.content_kind !== "fan_work" || rp.content_origin !== "fan" || !["hide_fan_work", "dismiss"].includes(body.action))) throw new AppError("PERMISSION_DENIED");
  if (!rp) throw new AppError("RESOURCE_NOT_FOUND");
  if (rp.status !== "open") throw new AppError("INVALID_STATE_TRANSITION");
  if (body.action === "hide_comment" && !rp.comment_id) throw new AppError("VALIDATION_FAILED", { reason: "not_a_comment" });
  if (body.action === "hide_fan_work" && (rp.content_kind !== "fan_work" || rp.content_origin !== "fan")) throw new AppError("VALIDATION_FAILED");
  if (body.action === "hide_post" && rp.content_kind !== "post") throw new AppError("VALIDATION_FAILED", { reason: "not_a_post" });
  if (body.action === "hide_post" && rp.content_origin === "official" && !decide(actor, "community.post_official").allowed) throw new AppError("PERMISSION_DENIED");
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE reports SET status = ?2, handled_by = ?3, handled_at = ?4, resolution = ?5 WHERE id = ?1 AND status = 'open'`).bind(rp.id, body.action === "dismiss" ? "dismissed" : "actioned", actor.userId, now, body.reason),
    guardChanged(db, "VERSION_CONFLICT"),
  ];
  if (body.action === "hide_comment") {
    stmts.push(
      db.prepare(`UPDATE comments SET status = 'hidden', version = version + 1, updated_at = ?2 WHERE id = ?1 AND status IN ('published','pending')`).bind(rp.comment_id, now),
      db.prepare(`UPDATE reports SET status = 'actioned', handled_by = ?2, handled_at = ?3, resolution = ?4 WHERE status = 'open' AND target_id = (SELECT id FROM interaction_targets WHERE comment_id = ?1)`).bind(rp.comment_id, actor.userId, now, body.reason),
    );
  }
  const hideContent = body.action === "hide_post" || body.action === "hide_fan_work";
  if (body.action === "hide_fan_work") stmts.push(db.prepare(`UPDATE playback_sessions SET revoked_at = ?2, revoke_reason = 'content_suspended', updated_at = ?2 WHERE content_id = ?1 AND revoked_at IS NULL`).bind(rp.content_id, now));
  if (hideContent) {
    stmts.push(
      db.prepare(`UPDATE contents SET publication_status = 'suspended', pinned_at = NULL, version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'published'`).bind(rp.content_id, now),
      db.prepare(`UPDATE reports SET status = 'actioned', handled_by = ?2, handled_at = ?3, resolution = ?4 WHERE status = 'open' AND target_id = (SELECT id FROM interaction_targets WHERE content_id = ?1)`).bind(rp.content_id, actor.userId, now, body.reason),
    );
  }
  stmts.push(
    // moderation_actions 的动作枚举只覆盖评论；隐藏帖子记在审计里
    ...(hideContent ? [] : [db.prepare(`INSERT INTO moderation_actions (id, action, comment_id, report_id, reason, actor_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(newId("mod"), body.action === "dismiss" ? "dismiss_report" : "hide_comment", rp.comment_id, rp.id, body.reason, actor.userId, now)]),
    ...(hideContent ? [db.prepare(
      `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at)
       SELECT 'ntf_' || lower(hex(randomblob(16))), reporter_id, 'report_handled', '你的举报已处理', '相关内容已处理', 'report:' || id, ?2
       FROM reports WHERE target_id = (SELECT target_id FROM reports WHERE id = ?1)
         AND status = 'actioned' AND handled_at = ?2 AND handled_by = ?3`
    ).bind(rp.id, now, actor.userId)] : [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at) VALUES (?1, ?2, 'report_handled', '你的举报已处理', ?3, ?4, ?5)`).bind(newId("ntf"), rp.reporter_id, body.action === "dismiss" ? "经核查未发现违规" : "相关内容已处理", `report:${rp.id}`, now)]),
    auditStmt(db, { actor, action: "community.report_resolved", targetType: "report", targetId: rp.id, after: { action: body.action }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  return ok(c, { report_id: rp.id, status: body.action === "dismiss" ? "dismissed" : "actioned" });
});

const MuteBody = z.object({ days: z.number().int().min(0).max(30), reason: z.string().trim().min(1).max(200) }).strict();
adminCommunityRoutes.post("/users/:id/mute", async (c) => {
  const actor = requireStaff(c);
  const d = requirePermission(actor, "user.mute", { modes: ["all", "limited"] });
  const body = await parseJson(c, MuteBody);
  if (d.mode === "limited" && body.days > 7) throw new AppError("PERMISSION_DENIED", { reason: "moderator_max_7_days" });
  const db = c.env.DB;
  const target = await db.prepare(`SELECT u.id, EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active') AS is_staff FROM users u WHERE u.id = ?1`).bind(c.req.param("id")).first<{ id: string; is_staff: number }>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  // 工作人员不能通过普通用户禁言处理
  if (target.is_staff === 1) throw new AppError("PERMISSION_DENIED", { reason: "target_is_staff" });
  const now = nowMs();
  const until = body.days === 0 ? null : now + body.days * DAY;
  await runBatch(db, [
    db.prepare(`UPDATE users SET muted_until = ?2, updated_at = ?3 WHERE id = ?1`).bind(target.id, until, now),
    db.prepare(`INSERT INTO moderation_actions (id, action, affected_user_id, reason, actor_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(newId("mod"), until ? "mute_user" : "unmute_user", target.id, body.reason, actor.userId, until, now),
    auditStmt(db, { actor, action: until ? "community.mute_user" : "community.unmute_user", targetType: "user", targetId: target.id, after: { muted_until: iso(until) }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { user_id: target.id, muted_until: iso(until) });
});

export { decide };
