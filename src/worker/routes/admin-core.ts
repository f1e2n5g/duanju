import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, decodeCursor, encodeCursor, ok, pageLimit, parseJson, runBatch } from "../lib/http";
import { decide, permissionSummary, requirePermission } from "../auth/authz";
import { requireStaff } from "../auth/session";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { SeriesCreate } from "../../shared/schemas";
import { providerStatuses, type ProviderStatus } from "../providers/registry";
import type { Env } from "../env";

/** 总览打开时实测两个 R2 桶能否读取（只列 1 个对象，不读内容） */
async function withStorageCheck(env: Env, list: ProviderStatus[]): Promise<ProviderStatus[]> {
  const s = list.find((x) => x.service === "storage");
  if (!s || s.configuration_status !== "configured") return list;
  try {
    await Promise.all([env.UPLOAD_BUCKET.list({ limit: 1 }), env.MEDIA_BUCKET.list({ limit: 1 })]);
    s.verification_status = "available";
  } catch {
    s.verification_status = "connection_failed";
  }
  return list;
}

export const adminCoreRoutes = new Hono<AppBindings>();

// ── 工作台：按权限裁剪的待办与真实服务状态 ──────────────────────
adminCoreRoutes.get("/dashboard", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const now = nowMs();
  const [owners, staffCount, openInvites, series] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM effective_owners`),
    db.prepare(`SELECT COUNT(*) AS n FROM staff_memberships WHERE status = 'active'`),
    db.prepare(`SELECT COUNT(*) AS n FROM staff_invitations WHERE kind = 'staff' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?1`).bind(now),
    db.prepare(`SELECT COUNT(*) AS n FROM series`),
  ]);
  const n = (r: D1Result | undefined) => (r?.results[0] as { n: number } | undefined)?.n ?? 0;
  const canStaff = decide(actor, "staff.invite").allowed || decide(actor, "staff.roles.manage").allowed;
  const reviewers = await db
    .prepare(
      `SELECT COUNT(DISTINCT sm.user_id) AS n FROM role_assignments ra JOIN staff_memberships sm ON sm.id = ra.membership_id
       WHERE ra.revoked_at IS NULL AND sm.status = 'active' AND ra.role_key IN ('reviewer','superadmin','owner') AND sm.user_id != ?1`,
    )
    .bind(actor.userId)
    .first<{ n: number }>();
  // 待办（站主 2026-11-28）：只统计这位工作人员有权限处理的队列；表还没建（其他功能未上线）时略过
  const allow = (p: Parameters<typeof decide>[1]) => decide(actor, p).allowed;
  const todoDefs: { key: string; label: string; to: string; ok: boolean; sql: string }[] = [
    { key: "official_review", label: "官方内容待审核", to: "/admin/reviews", ok: allow("content.review"),
      sql: `SELECT COUNT(*) AS n FROM content_revisions r JOIN contents c ON c.id = r.content_id WHERE c.origin = 'official' AND r.pending_asset_id IS NULL AND r.review_status IN ('submitted','in_review')` },
    { key: "fan_review", label: "二创待审核", to: "/admin/submissions", ok: allow("submission.review") || allow("fanwork.review_pending"),
      sql: `SELECT COUNT(*) AS n FROM content_revisions r JOIN contents c ON c.id = r.content_id WHERE c.kind = 'fan_work' AND r.review_status IN ('submitted','in_review')` },
    { key: "post_review", label: "贴吧帖子待审核", to: "/admin/community", ok: allow("community.moderate"),
      sql: `SELECT COUNT(*) AS n FROM content_revisions r JOIN contents c ON c.id = r.content_id WHERE c.kind = 'post' AND c.publication_status = 'unpublished' AND r.review_status IN ('submitted','in_review')` },
    { key: "comment_review", label: "评论待审核", to: "/admin/community", ok: allow("community.moderate"), sql: `SELECT COUNT(*) AS n FROM comments WHERE status = 'pending'` },
    { key: "reports", label: "举报待处理", to: "/admin/community", ok: allow("community.moderate"), sql: `SELECT COUNT(*) AS n FROM reports WHERE status = 'open'` },
    { key: "chat_reports", label: "聊天举报待处理", to: "/admin/chat", ok: allow("community.moderate"), sql: `SELECT COUNT(*) AS n FROM chat_reports WHERE status = 'open'` },
    { key: "novel_review", label: "小说 / 章节待审核", to: "/admin/novels", ok: allow("content.read_admin") || allow("submission.review") || allow("community.moderate"),
      sql: `SELECT (SELECT COUNT(*) FROM novels WHERE publication_status = 'pending') + (SELECT COUNT(*) FROM novel_chapters WHERE status = 'pending') AS n` },
    { key: "media_failed", label: "转码失败", to: "/admin/media", ok: allow("media.process") || allow("media.upload_official"), sql: `SELECT COUNT(*) AS n FROM media_jobs WHERE status = 'failed' AND updated_at > ${now - 30 * 86_400_000}` },
    { key: "support", label: "客服反馈待回复", to: "/admin/support", ok: allow("support.handle"), sql: `SELECT COUNT(*) AS n FROM support_tickets WHERE status IN ('open','processing')` },
  ];
  const todos = (await Promise.all(todoDefs.filter((t) => t.ok).map(async (t) => {
    try { return { key: t.key, label: t.label, to: t.to, count: (await db.prepare(t.sql).first<{ n: number }>())?.n ?? 0 }; } catch { return null; }
  }))).filter((x): x is { key: string; label: string; to: string; count: number } => !!x);
  return ok(c, {
    environment: c.env.APP_ENV,
    generated_at: iso(now),
    todos,
    staff: canStaff ? { effective_owners: n(owners), active_staff: n(staffCount), open_invitations: n(openInvites) } : null,
    content: { series_count: n(series), pending_review: null, processing_failed: null, scheduled: null },
    community: { open_reports: null },
    commerce: { payment_exceptions: null },
    // 单人运营：只有一位有效站主且没有其他可审核人员时，如实提示
    single_operator_mode_suggested: n(owners) === 1 && (reviewers?.n ?? 0) === 0,
    services: await withStorageCheck(c.env, providerStatuses(c.env)),
    notes: [],
  });
});

// ── 操作审计 ───────────────────────────────────────────────────
adminCoreRoutes.get("/audit-events", async (c) => {
  const actor = requireStaff(c);
  const d = requirePermission(actor, "audit.read", { modes: ["all", "own"] });
  const db = c.env.DB;
  const limit = pageLimit(c.req.query("limit"));
  const cursor = decodeCursor(c.req.query("cursor"));
  const action = c.req.query("action");
  if (action && !/^[a-z_.]{3,64}$/.test(action)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_action_filter" });
  const where: string[] = [];
  const params: unknown[] = [];
  if (d.mode === "own") {
    params.push(actor.userId);
    where.push(`ae.actor_user_id = ?${params.length}`);
  }
  if (action) {
    params.push(action);
    where.push(`ae.action = ?${params.length}`);
  }
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    where.push(`(ae.created_at < ?${params.length - 1} OR (ae.created_at = ?${params.length - 1} AND ae.id < ?${params.length}))`);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT ae.id, ae.actor_user_id, u.login_name AS actor_login, ae.actor_roles, ae.action, ae.target_type, ae.target_id,
              ae.before_json, ae.after_json, ae.reason, ae.result, ae.single_operator, ae.request_id, ae.created_at
       FROM audit_events ae LEFT JOIN users u ON u.id = ae.actor_user_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY ae.created_at DESC, ae.id DESC LIMIT ?${params.length}`,
    )
    .bind(...params)
    .all<Record<string, unknown> & { id: string; created_at: number }>();
  const items = rows.results.slice(0, limit);
  const next = rows.results.length > limit ? encodeCursor(items[items.length - 1]!.created_at, items[items.length - 1]!.id) : null;
  return ok(
    c,
    items.map((r) => ({
      id: r.id,
      actor_user_id: r.actor_user_id,
      actor_login: r.actor_login,
      actor_roles: JSON.parse(String(r.actor_roles)),
      action: r.action,
      target_type: r.target_type,
      target_id: r.target_id,
      before: r.before_json ? JSON.parse(String(r.before_json)) : null,
      after: r.after_json ? JSON.parse(String(r.after_json)) : null,
      reason: r.reason,
      result: r.result,
      single_operator: r.single_operator === 1,
      request_id: r.request_id,
      created_at: iso(r.created_at),
    })),
    200,
    { next_cursor: next },
  );
});

// ── 作品目录（阶段 A：用于角色范围；完整作品编辑在阶段 B） ──────
adminCoreRoutes.get("/series", async (c) => {
  const actor = requireStaff(c);
  const d = decide(actor, "content.read_admin");
  const canStaff = decide(actor, "staff.invite").allowed || decide(actor, "staff.roles.manage").allowed;
  if (!d.allowed && !canStaff) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const rows = await db
    .prepare(`SELECT id, slug, title, update_status, visibility, planned_episode_count, is_demo, version, created_at FROM series ORDER BY sort_order, created_at LIMIT 200`)
    .all<{ id: string; slug: string; title: string; update_status: string; visibility: string; planned_episode_count: number | null; is_demo: number; version: number; created_at: number }>();
  const visible = canStaff || d.seriesIds === null ? rows.results : rows.results.filter((r) => d.seriesIds!.includes(r.id));
  return ok(c, visible.map((r) => ({ ...r, is_demo: r.is_demo === 1, created_at: iso(r.created_at) })));
});

adminCoreRoutes.post("/series", async (c) => {
  const actor = requireStaff(c);
  // 新建作品需要全站范围的草稿权限（范围小编不能新建作品）
  const d = requirePermission(actor, "content.draft.write");
  if (d.seriesIds !== null) throw new AppError("PERMISSION_DENIED");
  const body = await parseJson(c, SeriesCreate);
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("ser");
  const exists = await db.prepare(`SELECT 1 FROM series WHERE slug = ?1`).bind(body.slug).first();
  if (exists) throw new AppError("VALIDATION_FAILED", { reason: "slug_taken" });
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO series (id, slug, title, synopsis, planned_episode_count, visibility, is_demo, created_by, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'hidden', 0, ?6, 1, ?7, ?7)`,
      )
      .bind(id, body.slug, body.title, body.synopsis, body.planned_episode_count, actor.userId, now),
    auditStmt(db, { actor, action: "series.create", targetType: "series", targetId: id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, ...body, visibility: "hidden", version: 1 }, 201);
});

// ── 当前工作人员的权限摘要（菜单使用同一注册表） ────────────────
adminCoreRoutes.get("/me/permissions", (c) => {
  const actor = requireStaff(c);
  return ok(c, { roles: actor.staff.roles.map((r) => ({ role_key: r.roleKey, scope_mode: r.scopeMode, series_ids: r.seriesIds })), permissions: permissionSummary(actor) });
});
