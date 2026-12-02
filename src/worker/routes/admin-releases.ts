import { Hono } from "hono";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requireStaff } from "../auth/session";
import { requireAnyPermission, requirePermission } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { newId } from "../lib/ids";
import { iso, nowMs } from "../lib/time";
import { finishRelease, holdStmt, loadTarget, resolveMember, type ReleaseRow, type ReleaseType } from "../services/releases";

/**
 * 排程发布（贴图包 / 播客 / 小说）：
 *   GET  /admin/releases                 待执行与最近 50 笔
 *   POST /admin/releases                 建立；publish_at 为空或已过 = 立即发布
 *   POST /admin/releases/:id/cancel      取消待执行的排程（作品保持未公开）
 *   GET  /admin/releases/member?q=       按登录名 / 昵称 / 主页 ID 找会员（代发用）
 */
export const adminReleaseRoutes = new Hono<AppBindings>();

export function requireReleasePerm(actor: Actor, type: ReleaseType) {
  if (type === "novel") requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  else if (type === "podcast") requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  else requirePermission(actor, "rewards.manage", { modes: ["all", "addon"] });
}

const view = (r: ReleaseRow) => ({
  id: r.id, target_type: r.target_type, target_id: r.target_id, title: r.title, publish_at: iso(r.publish_at),
  push_group: !!r.push_group, notify_all: !!r.notify_all, notify_title: r.notify_title, notify_body: r.notify_body,
  status: r.status, result: r.result_json ? JSON.parse(r.result_json) : null, error: r.error,
  created_at: iso(r.created_at), done_at: iso(r.done_at),
});

adminReleaseRoutes.get("/releases", async (c) => {
  requireStaff(c);
  const type = c.req.query("type") ?? "";
  const tid = c.req.query("target_id") ?? "";
  const rows = await c.env.DB.prepare(`SELECT * FROM scheduled_releases WHERE (?1 = '' OR target_type = ?1) AND (?2 = '' OR target_id = ?2)
      ORDER BY status IN ('pending','running') DESC, CASE WHEN status IN ('pending','running') THEN publish_at END ASC, updated_at DESC LIMIT 80`)
    .bind(type, tid).all<ReleaseRow>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.results.map(view));
});

const CreateBody = z.object({
  target_type: z.enum(["novel", "podcast", "reward"]),
  target_id: z.string().trim().min(3).max(60),
  publish_at: z.string().datetime({ offset: true }).nullable().default(null),
  push_group: z.boolean().default(true),
  notify_all: z.boolean().default(false),
  notify_title: z.string().trim().max(60).default(""),
  notify_body: z.string().trim().max(200).default(""),
}).strict();

adminReleaseRoutes.post("/releases", async (c) => {
  const actor = requireStaff(c);
  const body = await parseJson(c, CreateBody);
  requireReleasePerm(actor, body.target_type);
  const db = c.env.DB;
  const t = await loadTarget(db, body.target_type, body.target_id);
  const now = nowMs();
  const at = body.publish_at ? Date.parse(body.publish_at) : now;
  if (at > now + 60 * 24 * 3600_000) throw new AppError("VALIDATION_FAILED", [{ path: "publish_at", message: "排程最多设到 60 天后", code: "too_big" }]);
  const immediate = at <= now + 30_000;
  if (t.live && !immediate) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_live", user_message: "这个作品已经公开了，要排程请先下架" });
  const pending = await db.prepare(`SELECT id FROM scheduled_releases WHERE target_type = ?1 AND target_id = ?2 AND status IN ('pending','running')`).bind(body.target_type, body.target_id).first();
  if (pending) throw new AppError("INVALID_STATE_TRANSITION", { reason: "release_exists", user_message: "这个作品已有待执行的排程，请先取消" });
  const id = newId("rel");
  await db.batch([
    db.prepare(`INSERT INTO scheduled_releases (id, target_type, target_id, title, publish_at, push_group, notify_all, notify_title, notify_body, status, created_by, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)`)
      .bind(id, body.target_type, body.target_id, t.title, Math.max(at, now), body.push_group ? 1 : 0, body.notify_all ? 1 : 0, body.notify_title, body.notify_body, immediate ? "running" : "pending", actor.userId, now),
    ...(immediate ? [] : [holdStmt(db, body.target_type, body.target_id, now)]),
    auditStmt(db, { actor, action: immediate ? "release.published" : "release.scheduled", targetType: body.target_type, targetId: body.target_id, after: { publish_at: iso(at), push_group: body.push_group, notify_all: body.notify_all }, requestId: c.get("requestId"), at: now }),
  ]);
  const row = (await db.prepare(`SELECT * FROM scheduled_releases WHERE id = ?1`).bind(id).first<ReleaseRow>())!;
  if (immediate) {
    const res = await finishRelease(c.env, row, now);
    if (!res) throw new AppError("INVALID_STATE_TRANSITION", { reason: "release_failed", user_message: "发布失败，请检查作品状态后重试" });
  }
  return ok(c, view((await db.prepare(`SELECT * FROM scheduled_releases WHERE id = ?1`).bind(id).first<ReleaseRow>())!), 201);
});

adminReleaseRoutes.post("/releases/:id/cancel", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const r = await db.prepare(`SELECT * FROM scheduled_releases WHERE id = ?1`).bind(c.req.param("id")).first<ReleaseRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  requireReleasePerm(actor, r.target_type);
  const now = nowMs();
  const res = await db.prepare(`UPDATE scheduled_releases SET status = 'canceled', updated_at = ?2 WHERE id = ?1 AND status = 'pending'`).bind(r.id, now).run();
  if (!res.meta.changes) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_pending", user_message: "只能取消还没执行的排程" });
  await auditStmt(db, { actor, action: "release.canceled", targetType: r.target_type, targetId: r.target_id, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { id: r.id, status: "canceled" });
});

adminReleaseRoutes.get("/releases/member", async (c) => {
  requireStaff(c);
  const m = await resolveMember(c.env.DB, (c.req.query("q") ?? "").slice(0, 64));
  return ok(c, { user_id: m.user_id, identity_id: m.identity_id, name: m.name, login_name: m.login_name });
});

/** 作者设定：member（登录名 / 昵称 / 主页 ID）或 name（外部作者名称），二选一 */
export const AuthorBody = z.object({
  member: z.string().trim().max(64).default(""),
  name: z.string().trim().max(40).default(""),
}).strict().refine((b) => !!b.member !== !!b.name, { message: "会员和作者名称二选一", path: ["member"] });
