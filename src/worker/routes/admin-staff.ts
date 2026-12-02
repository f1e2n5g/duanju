import { Hono } from "hono";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { z } from "zod";
import { AccountInvitationCreate, PermissionGrantCreate, StaffInvitationCreate, StaffPromotion, StaffRemoval, StaffRolesPatch, StaffSuspension, type RoleSpec } from "../../shared/schemas";
import { decide, hasRole, requirePermission } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { randomToken, sha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { HOUR, iso, nowMs } from "../lib/time";
import { auditDenied, auditStmt } from "../lib/audit";
import { withIdempotency } from "../lib/idempotency";
import { ROLE_LABELS, isGrantablePermission, roleMode, type PermissionKey, type RoleKey } from "../../shared/permissions";

export const adminStaffRoutes = new Hono<AppBindings>();

interface CurrentRole {
  id: string;
  role_key: RoleKey;
  scope_mode: "all" | "series";
  series_ids: string[];
}

async function loadMemberRoles(db: D1Database, membershipId: string): Promise<CurrentRole[]> {
  const rows = await db
    .prepare(
      `SELECT ra.id, ra.role_key, ra.scope_mode, group_concat(rs.series_id) AS series_ids
       FROM role_assignments ra LEFT JOIN role_scopes rs ON rs.assignment_id = ra.id
       WHERE ra.membership_id = ?1 AND ra.revoked_at IS NULL GROUP BY ra.id ORDER BY ra.created_at`,
    )
    .bind(membershipId)
    .all<{ id: string; role_key: RoleKey; scope_mode: "all" | "series"; series_ids: string | null }>();
  return rows.results.map((r) => ({ ...r, series_ids: r.series_ids ? r.series_ids.split(",").sort() : [] }));
}

async function assertSeriesExist(db: D1Database, ids: string[]) {
  if (ids.length === 0) return;
  const uniq = [...new Set(ids)];
  const placeholders = uniq.map((_, i) => `?${i + 1}`).join(",");
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM series WHERE id IN (${placeholders})`).bind(...uniq).first<{ n: number }>();
  if ((r?.n ?? 0) !== uniq.length) throw new AppError("VALIDATION_FAILED", { reason: "unknown_series" });
}

function sameScope(a: { scope_mode: string; series_ids: string[] }, b: RoleSpec) {
  return a.scope_mode === b.scope_mode && JSON.stringify([...a.series_ids].sort()) === JSON.stringify([...b.series_ids].sort());
}

/** 授予资格：Owner 可授予全部；超管不能授予 owner/superadmin；其他角色不能授予 */
function assertCanGrantRole(actor: Actor, role: RoleKey) {
  if (hasRole(actor, "owner")) return;
  if (hasRole(actor, "superadmin") && role !== "owner" && role !== "superadmin") return;
  throw new AppError("PERMISSION_DENIED");
}

// ── 工作人员列表 ───────────────────────────────────────────────
adminStaffRoutes.get("/staff", async (c) => {
  const actor = requireStaff(c);
  const canList = decide(actor, "staff.roles.manage").allowed || decide(actor, "staff.invite").allowed;
  if (!canList) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const includeRemoved = c.req.query("include_removed") === "1";
  // IP 属于个人资料：只给可查看完整会员资料的人
  const showIp = decide(actor, "user.read").mode === "all";
  const now = nowMs();
  const rows = await db
    .prepare(
      `SELECT sm.id AS membership_id, sm.status, sm.version, sm.joined_at, sm.updated_at, u.id AS user_id, u.login_name, u.status AS user_status,
              u.created_at AS user_created_at, (u.email IS NOT NULL AND u.email_verified_at IS NOT NULL) AS email_verified,
              pi.display_name,
              EXISTS (SELECT 1 FROM mfa_credentials m WHERE m.user_id = u.id AND m.status = 'confirmed') AS mfa_confirmed,
              (SELECT MAX(le.created_at) FROM login_events le WHERE le.user_id = u.id AND le.event = 'login_success') AS last_login_at,
              (SELECT le.ip FROM login_events le WHERE le.user_id = u.id AND le.event = 'login_success' ORDER BY le.created_at DESC LIMIT 1) AS last_login_ip,
              (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen_at
       FROM staff_memberships sm JOIN users u ON u.id = sm.user_id
       LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
       WHERE (?1 = 1 OR sm.status != 'removed') ORDER BY sm.status = 'removed', sm.joined_at, sm.id LIMIT 200`,
    )
    .bind(includeRemoved ? 1 : 0)
    .all<{ membership_id: string; status: string; version: number; joined_at: number; updated_at: number; user_id: string; login_name: string; user_status: string; user_created_at: number; email_verified: number; display_name: string; mfa_confirmed: number; last_login_at: number | null; last_login_ip: string | null; last_seen_at: number | null }>();
  const reviews = new Map<string, { total: number; month: number; tasks: Record<string, number> }>();
  if (hasRole(actor, "owner")) {
    const counts = await db.prepare(`SELECT actor_user_id, action, COUNT(*) AS total,
      SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS month
      FROM audit_events WHERE result = 'success' AND actor_user_id IS NOT NULL AND
      ((action IN ('content.review','submission.review') AND json_extract(after_json,'$.decision') = 'approved')
       OR action IN ('community.approve_comment','community.post_approve','novel.approve','novel_chapter.approve','novel_comment.approve','social_link.verified'))
      GROUP BY actor_user_id, action`).bind(now - 30 * 86400000).all<{actor_user_id:string;action:string;total:number;month:number}>();
    for (const row of counts.results) {
      const counts = reviews.get(row.actor_user_id) ?? {total: 0, month: 0, tasks: {}};
      counts.total += row.total;
      counts.month += row.month;
      counts.tasks[row.action] = row.total;
      reviews.set(row.actor_user_id, counts);
    }
  }
  const data = [];
  for (const r of rows.results) {
    const grants = await db
      .prepare(
        `SELECT pg.id, pg.permission_key, pg.valid_until, pg.reason, pg.created_at, gu.login_name AS granted_by_login
         FROM permission_grants pg LEFT JOIN users gu ON gu.id = pg.granted_by
         WHERE pg.membership_id = ?1 AND pg.revoked_at IS NULL AND (pg.valid_until IS NULL OR pg.valid_until > ?2) ORDER BY pg.created_at`,
      )
      .bind(r.membership_id, now)
      .all<{ id: string; permission_key: string; valid_until: number | null; reason: string; created_at: number; granted_by_login: string | null }>();
    data.push({
      ...(hasRole(actor, "owner") && { approvals: reviews.get(r.user_id) ?? {total: 0, month: 0, tasks: {}} }),
      membership_id: r.membership_id,
      user_id: r.user_id,
      login_name: r.login_name,
      display_name: r.display_name,
      status: r.status,
      user_status: r.user_status,
      mfa_confirmed: r.mfa_confirmed === 1,
      email_verified: r.email_verified === 1,
      version: r.version,
      joined_at: iso(r.joined_at),
      removed_at: r.status === "removed" ? iso(r.updated_at) : null,
      registered_at: iso(r.user_created_at),
      last_login_at: iso(r.last_login_at),
      last_seen_at: iso(r.last_seen_at),
      last_login_ip: showIp ? r.last_login_ip : null,
      is_self: r.user_id === actor.userId,
      roles: (await loadMemberRoles(db, r.membership_id)).map((x) => ({ role_key: x.role_key, scope_mode: x.scope_mode, series_ids: x.series_ids })),
      grants: grants.results.map((g) => ({ grant_id: g.id, permission_key: g.permission_key, reason: g.reason, granted_by_login: g.granted_by_login, created_at: iso(g.created_at), valid_until: iso(g.valid_until) })),
    });
  }
  return ok(c, data);
});

// ── 从会员中挑选要提升的人 ────────────────────────────────────────
adminStaffRoutes.get("/staff/candidates", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.invite", { modes: ["all", "limited"] });
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 1) return ok(c, []);
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const rows = await c.env.DB.prepare(
    `SELECT u.id AS user_id, u.login_name, u.created_at, u.status, u.is_demo, pi.display_name,
            (u.email IS NOT NULL AND u.email_verified_at IS NOT NULL) AS email_verified,
            (SELECT MAX(le.created_at) FROM login_events le WHERE le.user_id = u.id AND le.event = 'login_success') AS last_login_at,
            sm.status AS staff_status
     FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     LEFT JOIN staff_memberships sm ON sm.user_id = u.id
     WHERE u.status != 'deleted'
       AND (u.login_name_normalized LIKE ?1 ESCAPE '\\' OR lower(pi.display_name) LIKE ?1 ESCAPE '\\' OR lower(COALESCE(u.email, '')) = ?2)
     ORDER BY (u.login_name_normalized = ?2) DESC, u.created_at DESC LIMIT 20`,
  )
    .bind(like, q)
    .all<{ user_id: string; login_name: string; created_at: number; status: string; is_demo: number; display_name: string | null; email_verified: number; last_login_at: number | null; staff_status: string | null }>();
  return ok(
    c,
    rows.results.map((r) => ({
      user_id: r.user_id,
      login_name: r.login_name,
      display_name: r.display_name,
      registered_at: iso(r.created_at),
      last_login_at: iso(r.last_login_at),
      email_verified: r.email_verified === 1,
      // 能否直接提升：账号正常、非演示、不是在职或停用中的工作人员
      promotable: r.status === "active" && r.is_demo === 0 && (r.staff_status === null || r.staff_status === "removed"),
      blocked_reason: r.status !== "active" ? "账号已停用" : r.is_demo ? "演示账号" : r.staff_status === "active" ? "已是工作人员" : r.staff_status === "suspended" ? "工作人员身份已停用，请到列表中恢复" : null,
    })),
  );
});

// ── 把已注册会员直接提升为工作人员 ─────────────────────────────────
adminStaffRoutes.post("/staff/promotions", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.invite", { modes: ["all", "limited"] });
  const body = await parseJson(c, StaffPromotion);
  const db = c.env.DB;
  const now = nowMs();
  try {
    assertCanGrantRole(actor, body.role.role_key);
    if (body.user_id === actor.userId) throw new AppError("PERMISSION_DENIED", { reason: "self_promotion" });
  } catch (e) {
    await auditDenied(db, { actor, action: "staff.promote", targetType: "user", targetId: body.user_id, after: body.role, reason: body.reason, requestId: c.get("requestId"), at: now });
    throw e;
  }
  // 与邀请相同：开出后台权限前必须 5 分钟内重新输入过密码
  requireRecentAuth(actor);
  const u = await db.prepare(`SELECT id, login_name, status, is_demo FROM users WHERE id = ?1`).bind(body.user_id).first<{ id: string; login_name: string; status: string; is_demo: number }>();
  if (!u || u.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  if (u.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "user_not_active", user_message: "该会员账号已停用，不能提升为工作人员" });
  if (u.is_demo) throw new AppError("VALIDATION_FAILED", { reason: "demo_account", user_message: "演示账号不能成为工作人员" });
  await assertSeriesExist(db, body.role.series_ids);
  const existing = await db.prepare(`SELECT id, status, version FROM staff_memberships WHERE user_id = ?1`).bind(u.id).first<{ id: string; status: string; version: number }>();
  if (existing?.status === "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_staff", user_message: "该会员已经是工作人员，请在列表中修改角色" });
  if (existing?.status === "suspended") throw new AppError("INVALID_STATE_TRANSITION", { reason: "staff_suspended", user_message: "该会员的工作人员身份已停用，请在列表中恢复" });
  const membershipId = existing?.id ?? newId("stf");
  const assignmentId = newId("rol");
  const label = ROLE_LABELS[body.role.role_key];
  await runBatch(db, [
    existing
      ? db.prepare(`UPDATE staff_memberships SET status = 'active', joined_at = ?3, version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2 AND status = 'removed'`).bind(existing.id, existing.version, now)
      : db.prepare(`INSERT INTO staff_memberships (id, user_id, status, joined_at, version, created_at, updated_at) VALUES (?1, ?2, 'active', ?3, 1, ?3, ?3)`).bind(membershipId, u.id, now),
    guardChanged(db, "VERSION_CONFLICT"),
    db
      .prepare(`INSERT INTO role_assignments (id, membership_id, role_key, scope_mode, valid_from, granted_by, grant_reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?5)`)
      .bind(assignmentId, membershipId, body.role.role_key, body.role.scope_mode, now, actor.userId, body.reason),
    ...body.role.series_ids.map((s) => db.prepare(`INSERT INTO role_scopes (assignment_id, series_id) VALUES (?1, ?2)`).bind(assignmentId, s)),
    // 让对方重新登录：新会话才按工作人员规则（12 小时上限、空闲 30 分钟退出、站主/超管强制二次验证）
    db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ?2 WHERE id = ?1`).bind(u.id, now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'promoted_to_staff' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(u.id, now),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你已成为工作人员', ?3, '/admin', ?4, ?5)`)
      .bind(newId("ntf"), u.id, `角色：${label}。重新登录后即可进入后台。`, `staff-promoted:${assignmentId}`, now),
    auditStmt(db, { actor, action: "staff.promote", targetType: "staff_membership", targetId: membershipId, after: { user_id: u.id, login_name: u.login_name, ...body.role }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { membership_id: membershipId, user_id: u.id, role: body.role, sessions_revoked: true }, 201);
});

// ── 移除工作人员身份（降为普通会员，保留历史） ──────────────────────
adminStaffRoutes.post("/staff/:id/removal", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.roles.manage", { modes: ["all", "limited"] });
  const body = await parseJson(c, StaffRemoval);
  const db = c.env.DB;
  const now = nowMs();
  requireRecentAuth(actor);
  const target = await db.prepare(`SELECT id, user_id, status, version FROM staff_memberships WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; user_id: string; status: string; version: number }>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  if (target.status === "removed") return ok(c, { membership_id: target.id, status: "removed", version: target.version });
  const roles = await loadMemberRoles(db, target.id);
  if (target.user_id === actor.userId || (!hasRole(actor, "owner") && roles.some((r) => r.role_key === "owner" || r.role_key === "superadmin"))) {
    await auditDenied(db, { actor, action: "staff.remove", targetType: "staff_membership", targetId: target.id, reason: body.reason, requestId: c.get("requestId"), at: now });
    throw new AppError("PERMISSION_DENIED");
  }
  await runBatch(db, [
    db.prepare(`UPDATE staff_memberships SET status = 'removed', version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2`).bind(target.id, body.expected_version, now),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`UPDATE role_assignments SET revoked_at = ?2, revoked_by = ?3, revoke_reason = ?4 WHERE membership_id = ?1 AND revoked_at IS NULL`).bind(target.id, now, actor.userId, body.reason),
    db.prepare(`UPDATE permission_grants SET revoked_at = ?2, revoked_by = ?3 WHERE membership_id = ?1 AND revoked_at IS NULL`).bind(target.id, now, actor.userId),
    db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ?2 WHERE id = ?1`).bind(target.user_id, now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'staff_removed' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(target.user_id, now),
    auditStmt(db, { actor, action: "staff.removed", targetType: "staff_membership", targetId: target.id, before: { status: target.status, roles: roles.map((r) => r.role_key) }, after: { status: "removed" }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { membership_id: target.id, status: "removed", version: body.expected_version + 1 });
});

// ── 附加授权（矩阵中“附加”的权限；只有站主能授予） ──────────────────
async function grantTarget(c: { env: { DB: D1Database }; req: { param: (k: string) => string } }, actor: Actor) {
  if (!hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED", { reason: "owner_only", user_message: "附加权限只有站主可以授予或收回" });
  requireRecentAuth(actor);
  const target = await c.env.DB.prepare(`SELECT id, user_id, status FROM staff_memberships WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; user_id: string; status: string }>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  return target;
}

adminStaffRoutes.post("/staff/:id/grants", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const body = await parseJson(c, PermissionGrantCreate);
  const target = await grantTarget(c, actor);
  if (target.status !== "active") throw new AppError("INVALID_STATE_TRANSITION");
  if (target.user_id === actor.userId) throw new AppError("PERMISSION_DENIED", { reason: "self_grant", user_message: "不能给自己附加权限" });
  if (!isGrantablePermission(body.permission_key)) throw new AppError("VALIDATION_FAILED", { reason: "not_grantable", user_message: "这项权限不能附加授予" });
  const key = body.permission_key as PermissionKey;
  const roles = await loadMemberRoles(db, target.id);
  const eligible = roles.some((r) => ["addon", "special"].includes(roleMode(r.role_key, key) ?? ""));
  if (!eligible) throw new AppError("VALIDATION_FAILED", { reason: "role_not_eligible", user_message: "此成员当前的角色不能附加这项权限（见权限责任表中标为“附加”的格子）" });
  const dup = await db.prepare(`SELECT 1 FROM permission_grants WHERE membership_id = ?1 AND permission_key = ?2 AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until > ?3)`).bind(target.id, key, nowMs()).first();
  if (dup) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_granted", user_message: "已经授予过这项权限" });
  const now = nowMs();
  const id = newId("pg");
  const until = body.valid_days ? now + body.valid_days * 24 * HOUR : null;
  await runBatch(db, [
    db
      .prepare(`INSERT INTO permission_grants (id, membership_id, permission_key, scope_mode, valid_from, valid_until, granted_by, reason, created_at) VALUES (?1, ?2, ?3, 'all', ?4, ?5, ?6, ?7, ?4)`)
      .bind(id, target.id, key, now, until, actor.userId, body.reason),
    auditStmt(db, { actor, action: "staff.grant_added", targetType: "staff_membership", targetId: target.id, after: { permission_key: key, valid_until: iso(until) }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { grant_id: id, permission_key: key, valid_until: iso(until) }, 201);
});

adminStaffRoutes.post("/staff/:id/grants/:gid/revoke", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const body = await parseJson(c, z.object({ reason: z.string().trim().min(2).max(200) }).strict());
  const target = await grantTarget(c, actor);
  const now = nowMs();
  const g = await db.prepare(`SELECT id, permission_key, revoked_at FROM permission_grants WHERE id = ?1 AND membership_id = ?2`).bind(c.req.param("gid"), target.id).first<{ id: string; permission_key: string; revoked_at: number | null }>();
  if (!g) throw new AppError("RESOURCE_NOT_FOUND");
  if (g.revoked_at) return ok(c, { grant_id: g.id, revoked: true });
  await runBatch(db, [
    db.prepare(`UPDATE permission_grants SET revoked_at = ?2, revoked_by = ?3 WHERE id = ?1 AND revoked_at IS NULL`).bind(g.id, now, actor.userId),
    auditStmt(db, { actor, action: "staff.grant_revoked", targetType: "staff_membership", targetId: target.id, before: { permission_key: g.permission_key }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { grant_id: g.id, revoked: true });
});

// ── 邀请工作人员 ───────────────────────────────────────────────
adminStaffRoutes.post("/staff/invitations", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.invite", { modes: ["all", "limited"] });
  const body = await parseJson(c, StaffInvitationCreate);
  const bodyText = await c.req.text();
  return withIdempotency(c, actor.userId, "staff.invite", bodyText, async () => {
    const db = c.env.DB;
    const now = nowMs();
    try {
      assertCanGrantRole(actor, body.role.role_key);
    } catch (e) {
      await auditDenied(db, { actor, action: "staff.invite", targetType: "staff_invitation", after: body.role, requestId: c.get("requestId"), at: now });
      throw e;
    }
    // 邀请任何工作人员都等于开出一张后台通行证：一律要求 5 分钟内重新输入密码（前端会弹窗并自动重试）
    requireRecentAuth(actor);
    await assertSeriesExist(db, body.role.series_ids);
    const token = randomToken();
    const id = newId("inv");
    const expiresAt = now + body.expires_in_hours * HOUR;
    await runBatch(db, [
      db
        .prepare(
          `INSERT INTO staff_invitations (id, token_hash, kind, note, role_key, scope_mode, invited_by, expires_at, created_at)
           VALUES (?1, ?2, 'staff', ?3, ?4, ?5, ?6, ?7, ?8)`,
        )
        .bind(id, await sha256Hex(token), body.note, body.role.role_key, body.role.scope_mode, actor.userId, expiresAt, now),
      ...body.role.series_ids.map((s) => db.prepare(`INSERT INTO staff_invitation_scopes (invitation_id, series_id) VALUES (?1, ?2)`).bind(id, s)),
      auditStmt(db, { actor, action: "staff.invite", targetType: "staff_invitation", targetId: id, after: { ...body.role, note: body.note, expires_at: iso(expiresAt) }, requestId: c.get("requestId"), at: now }),
    ]);
    // 令牌放在 URL 片段（#）中，不随请求发送到服务器日志或 Referer；只在此响应出现一次
    return {
      status: 201,
      data: { invitation_id: id, invite_url: `${c.env.PUBLIC_SITE_ORIGIN}/invite#token=${token}`, expires_at: iso(expiresAt), role: body.role },
    };
  });
});

adminStaffRoutes.get("/staff/invitations", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.invite", { modes: ["all", "limited"] });
  const rows = await c.env.DB.prepare(
    `SELECT si.id, si.note, si.role_key, si.scope_mode, si.expires_at, si.created_at, si.used_at, si.revoked_at,
            group_concat(sis.series_id) AS series_ids, u.login_name AS invited_by_login
     FROM staff_invitations si LEFT JOIN staff_invitation_scopes sis ON sis.invitation_id = si.id
     LEFT JOIN users u ON u.id = si.invited_by
     WHERE si.kind = 'staff' GROUP BY si.id ORDER BY si.created_at DESC LIMIT 50`,
  ).all<{ id: string; note: string; role_key: string; scope_mode: string; expires_at: number; created_at: number; used_at: number | null; revoked_at: number | null; series_ids: string | null; invited_by_login: string | null }>();
  const now = nowMs();
  return ok(
    c,
    rows.results.map((r) => ({
      invitation_id: r.id,
      note: r.note,
      role_key: r.role_key,
      scope_mode: r.scope_mode,
      series_ids: r.series_ids ? r.series_ids.split(",") : [],
      invited_by_login: r.invited_by_login,
      created_at: iso(r.created_at),
      expires_at: iso(r.expires_at),
      status: r.used_at ? "accepted" : r.revoked_at ? "revoked" : r.expires_at <= now ? "expired" : "open",
    })),
  );
});

adminStaffRoutes.delete("/staff/invitations/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "staff.invite", { modes: ["all", "limited"] });
  const db = c.env.DB;
  const now = nowMs();
  const inv = await db.prepare(`SELECT id, role_key, used_at, revoked_at FROM staff_invitations WHERE id = ?1 AND kind = 'staff'`).bind(c.req.param("id")).first<{ id: string; role_key: RoleKey; used_at: number | null; revoked_at: number | null }>();
  if (!inv) throw new AppError("RESOURCE_NOT_FOUND");
  assertCanGrantRole(actor, inv.role_key);
  if (inv.revoked_at) return ok(c, { invitation_id: inv.id, status: "revoked" });
  if (inv.used_at) throw new AppError("INVALID_STATE_TRANSITION");
  await runBatch(db, [
    db.prepare(`UPDATE staff_invitations SET revoked_at = ?2, revoked_by = ?3 WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL`).bind(inv.id, now, actor.userId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, { actor, action: "staff.invitation_revoked", targetType: "staff_invitation", targetId: inv.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { invitation_id: inv.id, status: "revoked" });
});

// ── 修改角色（A01/A02/A03/ID03） ──────────────────────────────
adminStaffRoutes.patch("/staff/:id/roles", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const now = nowMs();
  const body = await parseJson(c, StaffRolesPatch);
  const target = await db
    .prepare(`SELECT sm.id, sm.user_id, sm.status, sm.version FROM staff_memberships sm WHERE sm.id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; user_id: string; status: string; version: number }>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");

  const deny = async (why: string) => {
    await auditDenied(db, { actor, action: "staff.roles_change", targetType: "staff_membership", targetId: target.id, after: { roles: body.roles, why }, reason: body.reason, requestId: c.get("requestId"), at: now });
    throw new AppError("PERMISSION_DENIED");
  };

  if (!decide(actor, "staff.roles.manage").allowed || !["all", "limited"].includes(decide(actor, "staff.roles.manage").mode!)) await deny("no_permission");
  requireRecentAuth(actor);

  const current = await loadMemberRoles(db, target.id);
  const desired = new Map(body.roles.map((r) => [r.role_key, r]));
  const toRevoke = current.filter((r) => !desired.has(r.role_key) || !sameScope(r, desired.get(r.role_key)!));
  const toAdd = body.roles.filter((r) => {
    const cur = current.find((x) => x.role_key === r.role_key);
    return !cur || !sameScope(cur, r);
  });
  if (toRevoke.length === 0 && toAdd.length === 0) {
    if (target.version !== body.expected_version) throw new AppError("VERSION_CONFLICT");
    return ok(c, { membership_id: target.id, version: target.version, changed: false });
  }

  const isSelf = target.user_id === actor.userId;
  const isOwner = hasRole(actor, "owner");
  if (isSelf && toAdd.length > 0) await deny("self_elevation");
  const touchesPrivileged = [...toAdd.map((r) => r.role_key), ...toRevoke.map((r) => r.role_key)].some((k) => k === "owner" || k === "superadmin");
  const targetPrivileged = current.some((r) => r.role_key === "owner" || r.role_key === "superadmin");
  if (!isOwner && (touchesPrivileged || targetPrivileged)) await deny("superadmin_cannot_manage_privileged");
  if (toAdd.some((r) => r.role_key === "owner") || toRevoke.some((r) => r.role_key === "owner")) {
    if (!decide(actor, "staff.owner.manage").allowed || decide(actor, "staff.owner.manage").mode !== "all") await deny("owner_manage_required");
  }
  if (target.status !== "active") throw new AppError("INVALID_STATE_TRANSITION");
  await assertSeriesExist(db, toAdd.flatMap((r) => r.series_ids));

  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE staff_memberships SET version = version + 1, updated_at = ?3 WHERE id = ?1 AND version = ?2`).bind(target.id, body.expected_version, now),
    guardChanged(db, "VERSION_CONFLICT"),
  ];
  for (const r of toRevoke) {
    stmts.push(
      db
        .prepare(`UPDATE role_assignments SET revoked_at = ?2, revoked_by = ?3, revoke_reason = ?4 WHERE id = ?1 AND revoked_at IS NULL`)
        .bind(r.id, now, actor.userId, body.reason),
      guardChanged(db, "VERSION_CONFLICT"),
    );
  }
  for (const r of toAdd) {
    const aid = newId("rol");
    stmts.push(
      db
        .prepare(
          `INSERT INTO role_assignments (id, membership_id, role_key, scope_mode, valid_from, granted_by, grant_reason, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?5)`,
        )
        .bind(aid, target.id, r.role_key, r.scope_mode, now, actor.userId, body.reason),
      ...r.series_ids.map((s) => db.prepare(`INSERT INTO role_scopes (assignment_id, series_id) VALUES (?1, ?2)`).bind(aid, s)),
    );
  }
  // 立即撤销该用户全部会话并提升 auth_version：旧令牌下一次请求即失效
  stmts.push(
    db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ?2 WHERE id = ?1`).bind(target.user_id, now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'roles_changed' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(target.user_id, now),
    auditStmt(db, {
      actor,
      action: "staff.roles_change",
      targetType: "staff_membership",
      targetId: target.id,
      before: current.map((r) => ({ role_key: r.role_key, scope_mode: r.scope_mode, series_ids: r.series_ids })),
      after: body.roles,
      reason: body.reason,
      requestId: c.get("requestId"),
      at: now,
    }),
  );
  await runBatch(db, stmts);
  return ok(c, { membership_id: target.id, version: body.expected_version + 1, changed: true, sessions_revoked: true });
});

// ── 停用 / 恢复工作人员 ────────────────────────────────────────
adminStaffRoutes.post("/staff/:id/suspension", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const now = nowMs();
  const body = await parseJson(c, StaffSuspension);
  requirePermission(actor, "staff.roles.manage", { modes: ["all", "limited"] });
  requireRecentAuth(actor);
  const target = await db.prepare(`SELECT id, user_id, status, version FROM staff_memberships WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; user_id: string; status: string; version: number }>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  if (target.user_id === actor.userId) throw new AppError("PERMISSION_DENIED");
  const roles = await loadMemberRoles(db, target.id);
  if (!hasRole(actor, "owner") && roles.some((r) => r.role_key === "owner" || r.role_key === "superadmin")) {
    await auditDenied(db, { actor, action: "staff.suspension", targetType: "staff_membership", targetId: target.id, reason: body.reason, requestId: c.get("requestId"), at: now });
    throw new AppError("PERMISSION_DENIED");
  }
  const newStatus = body.suspended ? "suspended" : "active";
  if (target.status === newStatus) return ok(c, { membership_id: target.id, status: newStatus, version: target.version });
  if (target.status === "removed") throw new AppError("INVALID_STATE_TRANSITION");
  await runBatch(db, [
    db.prepare(`UPDATE staff_memberships SET status = ?3, version = version + 1, updated_at = ?4 WHERE id = ?1 AND version = ?2`).bind(target.id, body.expected_version, newStatus, now),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`UPDATE users SET auth_version = auth_version + 1, updated_at = ?2 WHERE id = ?1`).bind(target.user_id, now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'staff_status_changed' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(target.user_id, now),
    auditStmt(db, { actor, action: body.suspended ? "staff.suspended" : "staff.reactivated", targetType: "staff_membership", targetId: target.id, before: { status: target.status }, after: { status: newStatus }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { membership_id: target.id, status: newStatus, version: body.expected_version + 1 });
});

// ── 观众账号邀请 ───────────────────────────────────────────────
adminStaffRoutes.post("/account-invitations", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const body = await parseJson(c, AccountInvitationCreate);
  if (body.is_demo && c.env.APP_ENV === "production") throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "demo_accounts_not_allowed_in_production" });
  const bodyText = await c.req.text();
  return withIdempotency(c, actor.userId, "user.invite", bodyText, async () => {
    const db = c.env.DB;
    const now = nowMs();
    const token = randomToken();
    const id = newId("ainv");
    const expiresAt = now + body.expires_in_hours * HOUR;
    await runBatch(db, [
      db
        .prepare(`INSERT INTO account_invitations (id, token_hash, note, invited_by, expires_at, is_demo, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
        .bind(id, await sha256Hex(token), body.note, actor.userId, expiresAt, body.is_demo ? 1 : 0, now),
      auditStmt(db, { actor, action: "user.invite", targetType: "account_invitation", targetId: id, after: { note: body.note, is_demo: body.is_demo }, requestId: c.get("requestId"), at: now }),
    ]);
    return { status: 201, data: { invitation_id: id, invite_url: `${c.env.PUBLIC_SITE_ORIGIN}/invite#token=${token}`, expires_at: iso(expiresAt) } };
  });
});
