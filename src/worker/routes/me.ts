import { inviteSummary, settleReferral, settleInviterPending } from "../services/member-invites";
import { levelBonus } from "../services/member-growth";
import { staffBadge } from "../services/staff-badge";
import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireUser } from "../auth/session";
import { mfaRequiredFor, mfaSatisfied, permissionSummary } from "../auth/authz";
import { ProfilePatch } from "../../shared/schemas";
import { iso, nowMs } from "../lib/time";
import { ROLE_LABELS } from "../../shared/permissions";
import { z } from "zod";
import { emailChangedNotice, emailConfigured, maskEmail, passwordChangedNotice, sendEmail } from "../providers/email";
import { password as passwordSchema } from "../../shared/schemas";
import { assertAllowedEmailDomain, checkEmailCode, EMAIL_CODE_TTL, emailCodeSchema, emailSchema, issueEmailCode } from "../services/email-codes";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { MINUTE } from "../lib/time";
import { auditStmt } from "../lib/audit";
import { clientIp } from "../lib/client-info";
import { avatarUrl } from "../../shared/avatars";

export const meRoutes = new Hono<AppBindings>();

meRoutes.get("/", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const identity = await db
    .prepare(`SELECT id, display_name, avatar_asset_id, version FROM public_identities WHERE id = ?1`)
    .bind(actor.identityId)
    .first<{ id: string; display_name: string; avatar_asset_id: string | null; version: number }>();
  const mfa = await db.prepare(`SELECT 1 FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`).bind(actor.userId).first();
  const u = await db.prepare(`SELECT email, email_verified_at, password_hash FROM users WHERE id = ?1`).bind(actor.userId).first<{ email: string | null; email_verified_at: number | null; password_hash: string }>();
  return ok(c, {
    user_id: actor.userId,
    login_name: actor.loginName,
    is_demo: actor.isDemo,
    auth_level: actor.authLevel,
    mfa_confirmed: !!mfa,
    email: u?.email ?? null,
    email_verified_at: u?.email_verified_at ? iso(u.email_verified_at) : null,
    // 第三方注册且尚未设置密码的会员为 false（绑定邮箱前需先设置密码）
    has_password: !!u?.password_hash.startsWith("pbkdf2-sha256$"),
    identity: identity ? { id: identity.id, display_name: identity.display_name, avatar_asset_id: identity.avatar_asset_id, avatar_url: avatarUrl(identity.avatar_asset_id), version: identity.version } : null,
    staff: actor.staff
      ? {
          membership_id: actor.staff.membershipId,
          roles: actor.staff.roles.map((r) => ({ role_key: r.roleKey, label: ROLE_LABELS[r.roleKey], scope_mode: r.scopeMode, series_ids: r.seriesIds })),
          admin_ready: actor.staff.roles.length > 0 && mfaSatisfied(actor),
          mfa_required: mfaRequiredFor(actor),
          mfa_enforced: actor.staff.mfaEnforced,
          permissions: permissionSummary(actor),
        }
      : null,
  });
});

meRoutes.get("/ticket", async c => {
  const actor = requireUser(c), db = c.env.DB;
  const [bonus, membership, awards] = await Promise.all([
    levelBonus(db, actor.identityId),
    db.prepare("SELECT status FROM staff_memberships WHERE user_id=?").bind(actor.userId).first<string>("status"),
    db.prepare("SELECT b.id,b.name,b.image FROM achievement_badges b JOIN achievement_grants g ON b.id=g.badge_id WHERE g.user_id=? AND b.name!=? ORDER BY g.rowid").bind(actor.userId,staffBadge.name).all(),
  ]);
  return ok(c,{level:bonus+1, badges:membership ? [...awards.results,{...staffBadge,former:membership!=="active"}] : awards.results});
});

meRoutes.get("/sessions", async (c) => {
  const actor = requireUser(c);
  const now = nowMs();
  const rows = await c.env.DB.prepare(
    `SELECT id, auth_level, device_summary, created_at, last_seen_at, expires_at FROM sessions
     WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2 ORDER BY last_seen_at DESC LIMIT 20`,
  )
    .bind(actor.userId, now)
    .all<{ id: string; auth_level: string; device_summary: string; created_at: number; last_seen_at: number; expires_at: number }>();
  return ok(
    c,
    rows.results.map((r) => ({
      id: r.id,
      current: r.id === actor.sessionId,
      auth_level: r.auth_level,
      device_summary: r.device_summary,
      created_at: iso(r.created_at),
      last_seen_at: iso(r.last_seen_at),
      expires_at: iso(r.expires_at),
    })),
  );
});

meRoutes.delete("/sessions/:id", async (c) => {
  const actor = requireUser(c);
  const id = c.req.param("id");
  const s = await c.env.DB.prepare(`SELECT id, revoked_at FROM sessions WHERE id = ?1 AND user_id = ?2`).bind(id, actor.userId).first<{ id: string; revoked_at: number | null }>();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  if (!s.revoked_at) {
    await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'user_revoked' WHERE id = ?1 AND revoked_at IS NULL`).bind(id, nowMs()).run();
  }
  return ok(c, { id, revoked: true });
});

meRoutes.patch("/profile", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, ProfilePatch);
  const db = c.env.DB;
  const now = nowMs();
  if (!actor.identityId) throw new AppError("RESOURCE_NOT_FOUND");
  await runBatch(db, [
    db
      .prepare(`UPDATE public_identities SET display_name = ?3, version = version + 1, updated_at = ?4 WHERE id = ?1 AND version = ?2 AND owner_user_id = ?5`)
      .bind(actor.identityId, body.expected_version, body.display_name, now, actor.userId),
    guardChanged(db, "VERSION_CONFLICT"),
  ]);
  return ok(c, { identity_id: actor.identityId, display_name: body.display_name, version: body.expected_version + 1 });
});

// ── 绑定 / 更换邮箱：先验证当前密码再向新邮箱发验证码，验证通过后生效 ────────────
const BindEmailCodeRequest = z.object({ email: emailSchema, password: z.string().min(1).max(200) }).strict();
const BindEmail = z.object({ email: emailSchema, code: emailCodeSchema }).strict();

meRoutes.post("/email-codes", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, BindEmailCodeRequest);
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  if (!emailConfigured(c.env)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "email" });
  await rateLimit(db, `bindcode:user:${actor.userId}`, 10, 60 * MINUTE);
  const user = await db.prepare(`SELECT password_hash, email FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string; email: string | null }>();
  if (!user || !(await verifyPassword(body.password, user.password_hash))) throw new AppError("VALIDATION_FAILED", [{ path: "password", message: "当前密码不正确", code: "bad_password" }]);
  if (user.email === body.email) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "这已经是你当前绑定的邮箱", code: "email_same" }]);
  const taken = await db.prepare(`SELECT 1 FROM users WHERE email = ?1 AND id != ?2`).bind(body.email, actor.userId).first();
  if (taken) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "该邮箱已被其他账号绑定", code: "email_taken" }]);
  assertAllowedEmailDomain(body.email, c.env.APP_ENV);
  await rateLimit(db, `emailcode:ip:${ipPrefix(clientIp(c))}`, 60, 60 * MINUTE);
  await rateLimit(db, `emailcode:addr:${body.email}`, 1, MINUTE);
  await rateLimit(db, `emailcode:addr-day:${body.email}`, 5, 24 * 60 * MINUTE);
  await issueEmailCode(c.env, body.email, "bind", actor.userId);
  return ok(c, { sent: true, expires_in_seconds: EMAIL_CODE_TTL / 1000 });
});

meRoutes.put("/email", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, BindEmail);
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  await rateLimit(db, `bindemail:user:${actor.userId}`, 20, 60 * MINUTE);
  const before = await db.prepare(`SELECT email FROM users WHERE id = ?1`).bind(actor.userId).first<{ email: string | null }>();
  const consume = await checkEmailCode(db, body.email, "bind", body.code, actor.userId);
  const now = nowMs();
  await runBatch(db, [
    consume,
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE users SET email = ?2, email_verified_at = ?3, updated_at = ?3 WHERE id = ?1`).bind(actor.userId, body.email, now),
    auditStmt(db, {
      actor,
      action: before?.email ? "user.email_changed" : "user.email_bound",
      targetType: "user",
      targetId: actor.userId,
      before: { email: before?.email ? maskEmail(before.email) : null },
      after: { email: maskEmail(body.email) },
      requestId: c.get("requestId"),
      at: now,
    }),
  ]).catch((e) => {
    // 唯一索引 users_email：并发时邮箱已被其他账号抢先绑定
    const msg = e instanceof Error ? `${e.message} ${(e as { cause?: Error }).cause?.message ?? ""}` : String(e);
    if (msg.includes("users.email")) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "该邮箱已被其他账号绑定", code: "email_taken" }]);
    throw e;
  });
  // 更换邮箱时通知旧邮箱（尽力而为，失败不影响结果）
  if (before?.email && before.email !== body.email) {
    const n = emailChangedNotice(actor.loginName, maskEmail(body.email));
    c.executionCtx.waitUntil(sendEmail(c.env, before.email, n.subject, n.text, n.html).catch(() => undefined));
  }
  // 自己作为被邀请人结算；同时作为邀请人，补发之前因自己没绑定邮箱而卡住的邀请奖励
  c.executionCtx.waitUntil(settleReferral(c.env, actor.userId).then(() => settleInviterPending(c.env, actor.userId)).catch(() => undefined));
  return ok(c, { email: body.email, email_verified_at: iso(now) });
});

// ── 修改密码（已登录、知道当前密码；站主 2026-11-28）────────────────────────
// 验证当前密码 → 设新密码；其他设备的登录全部退出，当前设备保持登录。忘记密码仍走「找回密码」。
const ChangePassword = z.object({ current_password: z.string().min(1).max(200), new_password: passwordSchema }).strict();
meRoutes.put("/password", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, ChangePassword);
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  await rateLimit(db, `changepw:${actor.userId}`, 10, 60 * MINUTE);
  const user = await db.prepare(`SELECT password_hash, email FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string; email: string | null }>();
  if (!user?.password_hash.startsWith("pbkdf2-sha256$")) throw new AppError("INVALID_STATE_TRANSITION", { reason: "no_password", user_message: "你还没有设置密码，请先在本页「设置密码」" });
  if (!(await verifyPassword(body.current_password, user.password_hash))) throw new AppError("VALIDATION_FAILED", [{ path: "current_password", message: "当前密码不正确", code: "bad_password" }]);
  if (body.current_password === body.new_password) throw new AppError("VALIDATION_FAILED", [{ path: "new_password", message: "新密码不能和当前密码相同", code: "same_password" }]);
  const now = nowMs();
  const [, , revoked] = await runBatch(db, [
    db.prepare(`UPDATE users SET password_hash = ?2, updated_at = ?3 WHERE id = ?1 AND password_hash = ?4`).bind(actor.userId, await hashPassword(body.new_password), now, user.password_hash),
    guardChanged(db, "VERSION_CONFLICT"),
    db.prepare(`UPDATE sessions SET revoked_at = ?3, revoke_reason = 'password_changed' WHERE user_id = ?1 AND id != ?2 AND revoked_at IS NULL`).bind(actor.userId, actor.sessionId, now),
    db.prepare(`UPDATE sessions SET reauthenticated_at = ?2 WHERE id = ?1`).bind(actor.sessionId, now),
    auditStmt(db, { actor, action: "user.password_changed", targetType: "user", targetId: actor.userId, requestId: c.get("requestId"), at: now }),
  ]);
  if (user.email) {
    const n = passwordChangedNotice(actor.loginName);
    c.executionCtx.waitUntil(sendEmail(c.env, user.email, n.subject, n.text, n.html).catch(() => undefined));
  }
  return ok(c, { changed: true, other_sessions_signed_out: revoked?.meta.changes ?? 0 });
});

// 我的邀请：个人邀请码 / 链接、本月进度与记录
meRoutes.get("/invite", async (c) => {
  const actor = requireUser(c);
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  return ok(c, await inviteSummary(c.env, actor.userId, c.env.PUBLIC_SITE_ORIGIN));
});
