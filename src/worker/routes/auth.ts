import { Hono } from "hono";
import { z } from "zod";
import { emailConfigured } from "../providers/email";
import { assertAllowedEmailDomain, EMAIL_CODE_TTL, checkEmailCode, emailCodeSchema, emailSchema, issueEmailCode } from "../services/email-codes";
import type { AppBindings } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { verifyTurnstile } from "../lib/turnstile";
import { isPowAction, issuePow } from "../lib/pow";
import {
  password,
  InvitationAccept,
  LoginRequest,
  MfaConfirm,
  MfaEnrollment,
  MfaVerify,
  OwnerBootstrapAccept,
  Reauth,
} from "../../shared/schemas";
import { DUMMY_PASSWORD_HASH, decryptSecret, encryptSecret, hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { newId, recoveryCode } from "../lib/ids";
import { MINUTE, nowMs } from "../lib/time";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { clientInfo, clientIp as realClientIp, loginEventStmt, loginRecordStmts } from "../lib/client-info";
import { auditStmt } from "../lib/audit";
import { createUserStmts, normalizeLogin } from "../services/users";
import { clearSessionCookie, deviceSummary, newSessionStmt, requireUser, writeSessionCookie } from "../auth/session";
import { newTotpSecret, totpUri, verifyTotp } from "../auth/totp";
import { assertInviteUsable, consumeInviteStmts, findInvite, inviteUseStmt, type InviteKind, type InviteRow } from "../services/invites";
import { findMemberInvite, referralInsertStmt, settleReferral, type MemberInvite } from "../services/member-invites";
import { REGISTER_IP_MESSAGE, assertRegisterIpAllowed, registerIpStatus } from "../services/register-guard";

export const authRoutes = new Hono<AppBindings>();

const CHALLENGE_TTL = 5 * MINUTE;
const ENROLLMENT_TTL = 15 * MINUTE;

// 内地移动网络大量用户共用出口 IP（运营商级 NAT），按 /24 网段的上限需留足余量；
// 单账号 / 单邮箱的限制不变，仍是防暴力破解与滥发的主要依据。
function clientIp(c: Parameters<typeof realClientIp>[0]) {
  return ipPrefix(realClientIp(c));
}

// ── 一次性站主初始化（ID01） ────────────────────────────────────
authRoutes.post("/owner-bootstrap/accept", async (c) => {
  const db = c.env.DB;
  const body = await parseJson(c, OwnerBootstrapAccept);
  await rateLimit(db, `bootstrap:${clientIp(c)}`, 10, 10 * MINUTE);
  const now = nowMs();
  const inv = await db
    .prepare(`SELECT id, used_at, revoked_at, expires_at FROM staff_invitations WHERE token_hash = ?1 AND kind = 'owner_bootstrap'`)
    .bind(await sha256Hex(body.token))
    .first<{ id: string; used_at: number | null; revoked_at: number | null; expires_at: number }>();
  if (!inv || inv.used_at || inv.revoked_at || inv.expires_at <= now) throw new AppError("INVITATION_INVALID");

  const passwordHash = await hashPassword(body.password);
  const u = createUserStmts(db, { loginName: body.login_name, passwordHash, displayName: body.display_name, isDemo: false, now });
  const membershipId = newId("stf");
  const assignmentId = newId("rol");
  const session = await newSessionStmt(db, { userId: u.userId, authVersion: 1, authLevel: "password", isStaff: true, device: deviceSummary(c.req.header("User-Agent")), now });

  await runBatch(db, [
    ...u.stmts,
    db
      .prepare(
        `UPDATE staff_invitations SET used_at = ?2, used_by_user_id = ?3
         WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
      )
      .bind(inv.id, now, u.userId),
    guardChanged(db, "INVITATION_INVALID"),
    guardSql(db, "OWNER_ALREADY_EXISTS", `NOT EXISTS (SELECT 1 FROM role_assignments WHERE role_key = 'owner' AND revoked_at IS NULL)`),
    db
      .prepare(`INSERT INTO staff_memberships (id, user_id, status, joined_at, version, created_at, updated_at) VALUES (?1, ?2, 'active', ?3, 1, ?3, ?3)`)
      .bind(membershipId, u.userId, now),
    db
      .prepare(
        `INSERT INTO role_assignments (id, membership_id, role_key, scope_mode, valid_from, granted_by, grant_reason, created_at)
         VALUES (?1, ?2, 'owner', 'all', ?3, NULL, '一次性站主初始化', ?3)`,
      )
      .bind(assignmentId, membershipId, now),
    session.stmt,
    auditStmt(db, {
      actor: null,
      action: "staff.owner_bootstrap",
      targetType: "user",
      targetId: u.userId,
      after: { role_key: "owner", login_name: body.login_name },
      reason: "一次性站主初始化",
      requestId: c.get("requestId"),
      at: now,
    }),
  ]);

  writeSessionCookie(c, session.token, session.expiresAt - now);
  return ok(c, { user_id: u.userId, next_step: "done" }, 201);
});

// ── 接受邀请：观众账号或工作人员 ────────────────────────────────
authRoutes.post("/invitations/accept", async (c) => {
  const db = c.env.DB;
  const body = await parseJson(c, InvitationAccept);
  await rateLimit(db, `invite:${clientIp(c)}`, 60, 10 * MINUTE);
  const now = nowMs();
  const tokenHash = await sha256Hex(body.token);
  const actor = c.get("actor");
  const device = deviceSummary(c.req.header("User-Agent"));
  const hasNewAccountFields = !!(body.login_name && body.password && body.display_name);

  const staffInv = await db
    .prepare(
      `SELECT id, role_key, scope_mode, invited_by, used_at, revoked_at, expires_at FROM staff_invitations
       WHERE token_hash = ?1 AND kind = 'staff'`,
    )
    .bind(tokenHash)
    .first<{ id: string; role_key: string; scope_mode: "all" | "series"; invited_by: string; used_at: number | null; revoked_at: number | null; expires_at: number }>();

  if (staffInv) {
    if (staffInv.used_at || staffInv.revoked_at || staffInv.expires_at <= now) throw new AppError("INVITATION_INVALID");
    const scopes = (
      await db.prepare(`SELECT series_id FROM staff_invitation_scopes WHERE invitation_id = ?1`).bind(staffInv.id).all<{ series_id: string }>()
    ).results.map((r) => r.series_id);

    let userId: string;
    let authVersion = 1;
    const stmts: D1PreparedStatement[] = [];
    let createdSession: Awaited<ReturnType<typeof newSessionStmt>> | null = null;

    if (actor && !hasNewAccountFields) {
      userId = actor.userId;
    } else if (hasNewAccountFields) {
      const u = createUserStmts(db, { loginName: body.login_name!, passwordHash: await hashPassword(body.password!), displayName: body.display_name!, isDemo: false, now });
      userId = u.userId;
      stmts.push(...u.stmts);
      const info = clientInfo(c);
      createdSession = await newSessionStmt(db, { userId, authVersion, authLevel: "password", isStaff: true, device, now, ip: info.ip });
      stmts.push(...loginRecordStmts(db, { userId, event: "register", info, device, sessionId: createdSession.id, now }));
    } else {
      throw new AppError("VALIDATION_FAILED", { reason: "account_fields_required" });
    }

    const existing = await db
      .prepare(`SELECT id, status FROM staff_memberships WHERE user_id = ?1`)
      .bind(userId)
      .first<{ id: string; status: string }>();
    if (existing && existing.status !== "active") throw new AppError("INVALID_STATE_TRANSITION");
    const membershipId = existing?.id ?? newId("stf");
    if (!existing) {
      stmts.push(
        db
          .prepare(`INSERT INTO staff_memberships (id, user_id, status, joined_at, version, created_at, updated_at) VALUES (?1, ?2, 'active', ?3, 1, ?3, ?3)`)
          .bind(membershipId, userId, now),
      );
    } else {
      const dup = await db
        .prepare(`SELECT 1 FROM role_assignments WHERE membership_id = ?1 AND role_key = ?2 AND revoked_at IS NULL`)
        .bind(membershipId, staffInv.role_key)
        .first();
      if (dup) throw new AppError("INVALID_STATE_TRANSITION");
      stmts.push(db.prepare(`UPDATE staff_memberships SET version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(membershipId, now));
    }

    const assignmentId = newId("rol");
    // 邀请人在接受时仍须具备授予资格：Owner/超管角色由有效 Owner 邀请；其他角色由在职 Owner/超管邀请
    const inviterCheck = ["owner", "superadmin"].includes(staffInv.role_key)
      ? `EXISTS (SELECT 1 FROM effective_owners WHERE user_id = ?3)`
      : `EXISTS (SELECT 1 FROM role_assignments ra JOIN staff_memberships sm ON sm.id = ra.membership_id
                  JOIN users u ON u.id = sm.user_id
                  WHERE sm.user_id = ?3 AND sm.status = 'active' AND u.status = 'active' AND ra.revoked_at IS NULL
                    AND ra.role_key IN ('owner','superadmin'))`;
    stmts.push(
      db
        .prepare(
          `UPDATE staff_invitations SET used_at = ?2, used_by_user_id = ?3
           WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
        )
        .bind(staffInv.id, now, userId),
      guardChanged(db, "INVITATION_INVALID"),
      db.prepare(`INSERT INTO batch_guard(code, ok) SELECT 'PERMISSION_DENIED', (${inviterCheck.replace("?3", "?1")})`).bind(staffInv.invited_by),
      db
        .prepare(
          `INSERT INTO role_assignments (id, membership_id, role_key, scope_mode, valid_from, granted_by, grant_reason, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, '接受工作人员邀请', ?5)`,
        )
        .bind(assignmentId, membershipId, staffInv.role_key, staffInv.scope_mode, now, staffInv.invited_by),
      ...scopes.map((s) => db.prepare(`INSERT INTO role_scopes (assignment_id, series_id) VALUES (?1, ?2)`).bind(assignmentId, s)),
    );
    if (createdSession) stmts.push(createdSession.stmt);
    stmts.push(
      auditStmt(db, {
        actor: null,
        action: "staff.invitation_accepted",
        targetType: "staff_membership",
        targetId: membershipId,
        after: { user_id: userId, role_key: staffInv.role_key, scope_mode: staffInv.scope_mode, series_ids: scopes, invited_by: staffInv.invited_by },
        requestId: c.get("requestId"),
        at: now,
      }),
    );
    await runBatch(db, stmts);
    if (createdSession) writeSessionCookie(c, createdSession.token, createdSession.expiresAt - now);
    return ok(c, { user_id: userId, kind: "staff", next_step: "done" }, 201);
  }

  const accInv = await db
    .prepare(`SELECT id, used_at, revoked_at, expires_at, is_demo FROM account_invitations WHERE token_hash = ?1`)
    .bind(tokenHash)
    .first<{ id: string; used_at: number | null; revoked_at: number | null; expires_at: number; is_demo: number }>();
  if (!accInv || accInv.used_at || accInv.revoked_at || accInv.expires_at <= now) throw new AppError("INVITATION_INVALID");
  if (!hasNewAccountFields) throw new AppError("VALIDATION_FAILED", { reason: "account_fields_required" });

  const u = createUserStmts(db, { loginName: body.login_name!, passwordHash: await hashPassword(body.password!), displayName: body.display_name!, isDemo: accInv.is_demo === 1, now });
  const info = clientInfo(c);
  const session = await newSessionStmt(db, { userId: u.userId, authVersion: 1, authLevel: "password", isStaff: false, device, now, ip: info.ip });
  await runBatch(db, [
    ...u.stmts,
    ...loginRecordStmts(db, { userId: u.userId, event: "register", info, device, sessionId: session.id, now }),
    db
      .prepare(
        `UPDATE account_invitations SET used_at = ?2, used_by_user_id = ?3
         WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
      )
      .bind(accInv.id, now, u.userId),
    guardChanged(db, "INVITATION_INVALID"),
    session.stmt,
    auditStmt(db, { actor: null, action: "user.invitation_accepted", targetType: "user", targetId: u.userId, requestId: c.get("requestId"), at: now }),
  ]);
  writeSessionCookie(c, session.token, session.expiresAt - now);
  return ok(c, { user_id: u.userId, kind: "account", next_step: "done" }, 201);
});

// ── 备用人机验证题目（Turnstile 失败时前端改做工作量证明，见 lib/pow.ts）────
authRoutes.get("/pow-challenges", async (c) => {
  const action = c.req.query("action") ?? "";
  if (!isPowAction(action)) throw new AppError("VALIDATION_FAILED");
  await rateLimit(c.env.DB, `pow-issue:ip:${ipPrefix(realClientIp(c))}`, 60, 15 * MINUTE);
  c.header("Cache-Control", "no-store");
  return ok(c, await issuePow(c.env, action));
});

// ── 登录 ───────────────────────────────────────────────────────
authRoutes.post("/sessions", async (c) => {
  const db = c.env.DB;
  const body = await parseJson(c, LoginRequest);
  const ip = realClientIp(c);
  await rateLimit(db, `login:ip:${ipPrefix(ip)}`, 150, 15 * MINUTE);
  await verifyTurnstile(c.env, body.turnstile_token, "login", ip);
  const normalized = normalizeLogin(body.login_name);
  await rateLimit(db, `login:name:${normalized}`, 10, 15 * MINUTE);
  const now = nowMs();
  const byEmail = normalized.includes("@");

  const user = await db
    .prepare(`SELECT id, password_hash, status, auth_version FROM users WHERE ${byEmail ? "email" : "login_name_normalized"} = ?1`)
    .bind(normalized)
    .first<{ id: string; password_hash: string; status: string; auth_version: number }>();
  const passOk = await verifyPassword(body.password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
  const info = clientInfo(c);
  const device = deviceSummary(c.req.header("User-Agent"));
  if (!user || !passOk || user.status !== "active") {
    // 失败也记录 IP（对外仍只返回同一个错误，不泄露账号是否存在）
    const failureReason = !user ? "unknown_account" : !passOk ? "bad_password" : `account_${user.status}`;
    await loginEventStmt(db, { userId: user?.id ?? null, loginInput: normalized, event: "login_failed", failureReason, info, device, now }).run();
    throw new AppError("INVALID_CREDENTIALS");
  }

  const [mem, mfa, mfaSetting] = await db.batch([
    db.prepare(`SELECT id FROM staff_memberships WHERE user_id = ?1 AND status = 'active'`).bind(user.id),
    db.prepare(`SELECT id FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`).bind(user.id),
    db.prepare(`SELECT value_json FROM site_settings WHERE key = 'security.admin_mfa_required'`),
  ]);
  const isStaff = mem!.results.length > 0;
  // 后台开启二次验证时：已绑定验证器的工作人员登录要输入验证码（D-026）；开关关闭（默认）时只用密码
  const mfaConfirmed = mfa!.results.length > 0 && (mfaSetting!.results as Array<{ value_json: string }>)[0]?.value_json === "true";

  const session = await newSessionStmt(db, { userId: user.id, authVersion: user.auth_version, authLevel: "password", isStaff, device, now, ip: info.ip, remember: body.remember === true });
  const stmts = [session.stmt, ...loginRecordStmts(db, { userId: user.id, event: "login_success", info, device, sessionId: session.id, now })];
  let challengeId: string | null = null;
  if (isStaff && mfaConfirmed) {
    challengeId = newId("mfc");
    stmts.push(
      db
        .prepare(`INSERT INTO mfa_challenges (id, session_id, user_id, attempts, expires_at, created_at) VALUES (?1, ?2, ?3, 0, ?4, ?5)`)
        .bind(challengeId, session.id, user.id, now + CHALLENGE_TTL, now),
    );
  }
  const prev = c.get("actor");
  if (prev) stmts.push(db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'relogin' WHERE id = ?1 AND revoked_at IS NULL`).bind(prev.sessionId, now));
  await runBatch(db, stmts);
  writeSessionCookie(c, session.token, session.expiresAt - now);

  return ok(c, { user_id: user.id, is_staff: isStaff, mfa_required: !!challengeId, challenge_id: challengeId, next_step: challengeId ? "mfa_verify" : "done" }, 201);
});

// 已有密码会话的工作人员重新获取 MFA challenge（例如空闲超时后）
authRoutes.post("/mfa/challenges", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  if (!actor.staff?.mfaConfirmed) throw new AppError("INVALID_STATE_TRANSITION");
  await rateLimit(db, `mfa-challenge:${actor.userId}`, 10, 15 * MINUTE);
  const now = nowMs();
  const id = newId("mfc");
  await db
    .prepare(`INSERT INTO mfa_challenges (id, session_id, user_id, attempts, expires_at, created_at) VALUES (?1, ?2, ?3, 0, ?4, ?5)`)
    .bind(id, actor.sessionId, actor.userId, now + CHALLENGE_TTL, now)
    .run();
  return ok(c, { challenge_id: id, expires_at: new Date(now + CHALLENGE_TTL).toISOString() }, 201);
});

// ── MFA 验证 ───────────────────────────────────────────────────
authRoutes.post("/mfa/verify", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, MfaVerify);
  await rateLimit(db, `mfa:${actor.userId}`, 10, 15 * MINUTE);
  const now = nowMs();

  const ch = await db
    .prepare(
      `UPDATE mfa_challenges SET attempts = attempts + 1
       WHERE id = ?1 AND session_id = ?2 AND user_id = ?3 AND consumed_at IS NULL AND expires_at > ?4 AND attempts < 5
       RETURNING id`,
    )
    .bind(body.challenge_id, actor.sessionId, actor.userId, now)
    .first<{ id: string }>();
  if (!ch) throw new AppError("MFA_INVALID");

  const cred = await db
    .prepare(`SELECT id, secret_ciphertext, last_used_step FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`)
    .bind(actor.userId)
    .first<{ id: string; secret_ciphertext: string; last_used_step: number | null }>();
  if (!cred) throw new AppError("MFA_INVALID");

  let usedRecovery = false;
  if (/^\d{6}$/.test(body.code)) {
    const secret = await decryptSecret(c.env.MFA_ENCRYPTION_KEY, cred.secret_ciphertext);
    const step = verifyTotp(secret, body.code, now, cred.last_used_step);
    if (step == null) throw new AppError("MFA_INVALID");
    const r = await db
      .prepare(`UPDATE mfa_credentials SET last_used_step = ?2 WHERE id = ?1 AND (last_used_step IS NULL OR last_used_step < ?2)`)
      .bind(cred.id, step)
      .run();
    if (r.meta.changes !== 1) throw new AppError("MFA_INVALID");
  } else {
    const r = await db
      .prepare(`UPDATE mfa_recovery_codes SET used_at = ?3 WHERE credential_id = ?1 AND code_hash = ?2 AND used_at IS NULL`)
      .bind(cred.id, await sha256Hex(body.code), now)
      .run();
    if (r.meta.changes !== 1) throw new AppError("MFA_INVALID");
    usedRecovery = true;
  }

  // 提升认证强度时轮换会话令牌，防止会话固定
  const user = await db.prepare(`SELECT auth_version FROM users WHERE id = ?1`).bind(actor.userId).first<{ auth_version: number }>();
  const session = await newSessionStmt(db, { userId: actor.userId, authVersion: user!.auth_version, authLevel: "mfa", isStaff: true, device: deviceSummary(c.req.header("User-Agent")), now, ip: clientInfo(c).ip });
  await runBatch(db, [
    db.prepare(`UPDATE mfa_challenges SET consumed_at = ?2 WHERE id = ?1 AND consumed_at IS NULL`).bind(ch.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'rotated' WHERE id = ?1`).bind(actor.sessionId, now),
    session.stmt,
    auditStmt(db, {
      actor,
      action: usedRecovery ? "auth.mfa_recovery_code_used" : "auth.mfa_verified",
      targetType: "user",
      targetId: actor.userId,
      requestId: c.get("requestId"),
      at: now,
    }),
  ]);
  writeSessionCookie(c, session.token, session.expiresAt - now);
  return ok(c, { auth_level: "mfa", used_recovery_code: usedRecovery });
});

// ── MFA 绑定 ───────────────────────────────────────────────────
authRoutes.post("/mfa/enrollment", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, MfaEnrollment);
  await rateLimit(db, `mfa-enroll:${actor.userId}`, 10, 15 * MINUTE);
  const now = nowMs();
  const user = await db.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string }>();
  if (!user || !(await verifyPassword(body.password, user.password_hash))) throw new AppError("INVALID_CREDENTIALS");
  const confirmed = await db.prepare(`SELECT 1 FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`).bind(actor.userId).first();
  if (confirmed) throw new AppError("INVALID_STATE_TRANSITION", { reason: "mfa_already_confirmed" });

  const secret = newTotpSecret();
  const id = newId("mfa");
  await runBatch(db, [
    db.prepare(`UPDATE mfa_credentials SET status = 'revoked', revoked_at = ?2 WHERE user_id = ?1 AND status = 'pending'`).bind(actor.userId, now),
    db
      .prepare(`INSERT INTO mfa_credentials (id, user_id, type, secret_ciphertext, status, created_at) VALUES (?1, ?2, 'totp', ?3, 'pending', ?4)`)
      .bind(id, actor.userId, await encryptSecret(c.env.MFA_ENCRYPTION_KEY, secret), now),
  ]);
  return ok(c, { enrollment_id: id, secret, otpauth_uri: totpUri(secret, actor.loginName), expires_at: new Date(now + ENROLLMENT_TTL).toISOString() }, 201);
});

authRoutes.post("/mfa/confirm", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, MfaConfirm);
  await rateLimit(db, `mfa-confirm:${actor.userId}`, 10, 15 * MINUTE);
  const now = nowMs();
  const cred = await db
    .prepare(`SELECT id, secret_ciphertext, created_at FROM mfa_credentials WHERE id = ?1 AND user_id = ?2 AND status = 'pending'`)
    .bind(body.enrollment_id, actor.userId)
    .first<{ id: string; secret_ciphertext: string; created_at: number }>();
  if (!cred || cred.created_at + ENROLLMENT_TTL <= now) throw new AppError("INVALID_STATE_TRANSITION", { reason: "enrollment_expired" });
  const secret = await decryptSecret(c.env.MFA_ENCRYPTION_KEY, cred.secret_ciphertext);
  const step = verifyTotp(secret, body.code, now, null);
  if (step == null) throw new AppError("MFA_INVALID");

  const codes = Array.from({ length: 10 }, () => recoveryCode());
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`UPDATE mfa_credentials SET status = 'confirmed', confirmed_at = ?2, last_used_step = ?3 WHERE id = ?1 AND status = 'pending'`)
      .bind(cred.id, now, step),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ];
  for (const code of codes) {
    stmts.push(db.prepare(`INSERT INTO mfa_recovery_codes (id, credential_id, code_hash) VALUES (?1, ?2, ?3)`).bind(newId("rcv"), cred.id, await sha256Hex(code)));
  }
  let newSession: Awaited<ReturnType<typeof newSessionStmt>> | null = null;
  if (actor.staff) {
    const user = await db.prepare(`SELECT auth_version FROM users WHERE id = ?1`).bind(actor.userId).first<{ auth_version: number }>();
    newSession = await newSessionStmt(db, { userId: actor.userId, authVersion: user!.auth_version, authLevel: "mfa", isStaff: true, device: deviceSummary(c.req.header("User-Agent")), now });
    stmts.push(db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'rotated' WHERE id = ?1`).bind(actor.sessionId, now), newSession.stmt);
  }
  stmts.push(auditStmt(db, { actor, action: "auth.mfa_enrolled", targetType: "user", targetId: actor.userId, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  if (newSession) writeSessionCookie(c, newSession.token, newSession.expiresAt - now);
  // 恢复码只在此处明文出现一次
  return ok(c, { recovery_codes: codes, auth_level: newSession ? "mfa" : actor.authLevel });
});

// ── 重新验证（敏感操作前） ──────────────────────────────────────
authRoutes.post("/reauth", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, Reauth);
  await rateLimit(db, `reauth:${actor.userId}`, 10, 15 * MINUTE);
  const now = nowMs();
  const user = await db.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string }>();
  if (!user || !(await verifyPassword(body.password, user.password_hash))) throw new AppError("INVALID_CREDENTIALS");
  const hasMfa = actor.staff?.mfaEnforced
    ? await db.prepare(`SELECT 1 FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`).bind(actor.userId).first()
    : null;
  if (hasMfa) {
    // 后台开启二次验证且已绑定验证器：重新验证需要密码 + 验证码（D-026）
    if (!body.code) throw new AppError("MFA_REQUIRED", { reason: "code_required" });
    const cred = await db
      .prepare(`SELECT id, secret_ciphertext, last_used_step FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`)
      .bind(actor.userId)
      .first<{ id: string; secret_ciphertext: string; last_used_step: number | null }>();
    const step = cred ? verifyTotp(await decryptSecret(c.env.MFA_ENCRYPTION_KEY, cred.secret_ciphertext), body.code, now, cred.last_used_step) : null;
    if (step == null) throw new AppError("MFA_INVALID");
    const r = await db
      .prepare(`UPDATE mfa_credentials SET last_used_step = ?2 WHERE id = ?1 AND (last_used_step IS NULL OR last_used_step < ?2)`)
      .bind(cred!.id, step)
      .run();
    if (r.meta.changes !== 1) throw new AppError("MFA_INVALID");
  }
  await db.prepare(`UPDATE sessions SET reauthenticated_at = ?2, last_seen_at = ?2 WHERE id = ?1`).bind(actor.sessionId, now).run();
  return ok(c, { reauthenticated_at: new Date(now).toISOString() });
});

// ── 注销 ───────────────────────────────────────────────────────
authRoutes.delete("/sessions/current", async (c) => {
  const actor = c.get("actor");
  if (actor) {
    await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE id = ?1 AND revoked_at IS NULL`).bind(actor.sessionId, nowMs()).run();
  }
  clearSessionCookie(c);
  return ok(c, { signed_out: true });
});

// ── Email 验证码（注册 / 重设密码；Cloudflare Email Service） ──────────────
const SELF_REGISTRATION_MODES = ["open", "email_verified", "invite_code", "invite_link"];

/** 注册邀请：先认会员个人邀请码（WK…），否则按后台邀请码 / 邀请链接检查 */
async function resolveRegistrationInvite(db: D1Database, kind: InviteKind, raw: string, now: number): Promise<{ invite: InviteRow | null; member: MemberInvite | null }> {
  const m = await findMemberInvite(db, raw, true);
  if (m.ok) return { invite: null, member: m.invite };
  if (m.reason !== "not_member_code") {
    throw new AppError("INVITATION_INVALID", { reason: m.reason, user_message: m.reason === "monthly_limit" ? "这位会员本月可邀请的名额已用完，请下个月再试或换一位好友的邀请码" : "邀请码无效，请向邀请人确认" });
  }
  return { invite: assertInviteUsable(await findInvite(db, kind, raw), kind, now), member: null };
}
const inviteKindOf = (mode: string): InviteKind | null => (mode === "invite_code" ? "code" : mode === "invite_link" ? "link" : null);

const EmailCodeRequest = z
  .object({
    email: emailSchema,
    purpose: z.enum(["register", "reset"]),
    invite: z.preprocess((v) => (v === "" ? undefined : v), z.string().trim().min(1).max(80).optional()),
    turnstile_token: z.string().max(2048).optional(),
  })
  .strict();

async function registrationMode(db: D1Database): Promise<string> {
  const m = await db.prepare(`SELECT value_json FROM site_settings WHERE key = 'site.registration_mode'`).first<{ value_json: string }>();
  return m ? (JSON.parse(m.value_json) as string) : "invite_only";
}

async function isOwnerEmailResetDisabled(db: D1Database): Promise<boolean> {
  const row = await db.prepare(`SELECT value_json FROM site_settings WHERE key = 'security.owner_email_reset_disabled'`).first<{ value_json: string }>();
  if (!row) return true;
  try {
    return JSON.parse(row.value_json) !== false;
  } catch {
    return true;
  }
}

async function isActiveOwner(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM role_assignments ra
       JOIN staff_memberships sm ON sm.id = ra.membership_id
       WHERE sm.user_id = ?1 AND sm.status = 'active' AND ra.role_key = 'owner' AND ra.revoked_at IS NULL
       LIMIT 1`
    )
    .bind(userId)
    .first();
  return !!row;
}

// 注册页：检测当前网络（IP）能否注册，并显示状态（只给打码 IP 与是否超限，不透露其他账号）
authRoutes.get("/registration-ip-check", async (c) => {
  const db = c.env.DB;
  await rateLimit(db, `regipcheck:${clientIp(c)}`, 60, 10 * MINUTE);
  const s = await registerIpStatus(db, realClientIp(c), nowMs());
  return ok(c, { allowed: s.allowed, ip_masked: s.ip_masked, message: s.allowed ? null : REGISTER_IP_MESSAGE });
});

authRoutes.post("/email-codes", async (c) => {
  const db = c.env.DB;
  const body = await parseJson(c, EmailCodeRequest);
  if (!emailConfigured(c.env)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "email" });
  const ip = realClientIp(c);
  await rateLimit(db, `emailcode:ip:${ipPrefix(ip)}`, 60, 60 * MINUTE);
  await verifyTurnstile(c.env, body.turnstile_token, body.purpose === "reset" ? "reset" : "register", ip);
  assertAllowedEmailDomain(body.email, c.env.APP_ENV);
  if (body.purpose === "register") {
    const mode = await registrationMode(db);
    if (!SELF_REGISTRATION_MODES.includes(mode)) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "registration_closed" });
    await assertRegisterIpAllowed(db, ip, nowMs());
    const inviteKind = inviteKindOf(mode);
    if (inviteKind) {
      if (!body.invite) {
        throw new AppError("VALIDATION_FAILED", [
          { path: "invite", message: inviteKind === "code" ? "请先填写邀请码再获取邮箱验证码" : "请通过有效邀请链接获取邮箱验证码", code: "required" },
        ]);
      }
      await rateLimit(db, `invite-check:${ipPrefix(ip)}`, 30, 10 * MINUTE);
      await resolveRegistrationInvite(db, inviteKind, body.invite, nowMs());
    }
  }
  const existing = await db.prepare(`SELECT id FROM users WHERE email = ?1`).bind(body.email).first<{ id: string }>();
  if (body.purpose === "register") {
    if (existing) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "该邮箱已注册，请直接登录或找回密码", code: "email_taken" }]);
  } else {
    // 重设密码：无论邮箱是否存在、或是否已禁止站主前台重设，都返回相同结果，且不消耗站主的每日发送限额
    if (!existing) return ok(c, { sent: true, expires_in_seconds: EMAIL_CODE_TTL / 1000 });
    if ((await isOwnerEmailResetDisabled(db)) && (await isActiveOwner(db, existing.id))) {
      return ok(c, { sent: true, expires_in_seconds: EMAIL_CODE_TTL / 1000 });
    }
  }
  await rateLimit(db, `emailcode:addr:${body.email}`, 1, MINUTE);
  await rateLimit(db, `emailcode:addr-day:${body.email}`, 5, 24 * 60 * MINUTE);
  await issueEmailCode(c.env, body.email, body.purpose);
  return ok(c, { sent: true, expires_in_seconds: EMAIL_CODE_TTL / 1000 });
});

// ── 注册：开放注册（open）、邮箱验证注册（email_verified）、邀请码（invite_code）、邀请链接（invite_link） ──
const RegistrationBody = OwnerBootstrapAccept.omit({ token: true })
  .extend({
    email: z.preprocess((v) => (v === "" ? undefined : v), emailSchema.optional()),
    code: z.preprocess((v) => (v === "" ? undefined : v), emailCodeSchema.optional()),
    invite: z.preprocess((v) => (v === "" ? undefined : v), z.string().trim().min(1).max(80).optional()),
    turnstile_token: z.string().max(2048).optional(),
  })
  .strict();

// 注册页预检邀请（显示剩余次数 / 是否有效）；同样限流，防止枚举
authRoutes.get("/registration-invites/check", async (c) => {
  const db = c.env.DB;
  const kind = inviteKindOf(await registrationMode(db));
  if (!kind) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "invites_not_enabled" });
  await rateLimit(db, `invite-check:${clientIp(c)}`, 30, 10 * MINUTE);
  const { invite: inv } = await resolveRegistrationInvite(db, kind, c.req.query("invite") ?? "", nowMs());
  if (!inv) return ok(c, { valid: true, kind, member: true, remaining: null, expires_at: null });
  return ok(c, { valid: true, kind, remaining: inv.max_uses - inv.used_count, expires_at: inv.expires_at ? new Date(inv.expires_at).toISOString() : null });
});

authRoutes.post("/registrations", async (c) => {
  const db = c.env.DB;
  const mode = await registrationMode(db);
  if (!SELF_REGISTRATION_MODES.includes(mode)) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "registration_closed" });
  const body = await parseJson(c, RegistrationBody);
  const ip = realClientIp(c);
  await rateLimit(db, `register:${ipPrefix(ip)}`, 40, 60 * MINUTE);
  await verifyTurnstile(c.env, body.turnstile_token, "register", ip);
  const now = nowMs();
  await assertRegisterIpAllowed(db, ip, now);
  // 邀请注册：先检查（给出具体原因），写入时再原子占用名额
  const inviteKind = inviteKindOf(mode);
  let invite: InviteRow | null = null;
  let member: MemberInvite | null = null;
  if (inviteKind) {
    if (!body.invite) throw new AppError("VALIDATION_FAILED", [{ path: "invite", message: inviteKind === "code" ? "请填写邀请码" : "请通过邀请链接打开注册页", code: "required" }]);
    await rateLimit(db, `invite-reg:${clientIp(c)}`, 30, 60 * MINUTE);
    ({ invite, member } = await resolveRegistrationInvite(db, inviteKind, body.invite, now));
  } else if (body.invite) {
    // 开放注册时带了好友邀请码：只记录邀请关系（无效就忽略，不影响注册）
    const m = await findMemberInvite(db, body.invite, true);
    if (m.ok) member = m.invite;
  }
  let consume: D1PreparedStatement | null = null;
  // 邮箱验证注册：必须验证邮箱；开放注册：邮箱可选，填写了就必须验证
  if (mode === "email_verified" && !body.email) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "请填写邮箱并输入验证码", code: "required" }]);
  if (body.email) {
    assertAllowedEmailDomain(body.email, c.env.APP_ENV);
    if (!emailConfigured(c.env)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "email" });
    if (!body.code) throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "请输入邮箱验证码", code: "required" }]);
    if (await db.prepare(`SELECT 1 FROM users WHERE email = ?1`).bind(body.email).first()) throw new AppError("VALIDATION_FAILED", [{ path: "email", message: "该邮箱已注册", code: "email_taken" }]);
    consume = await checkEmailCode(db, body.email, "register", body.code);
  }
  const u = createUserStmts(db, { loginName: body.login_name, passwordHash: await hashPassword(body.password), displayName: body.display_name, isDemo: false, now });
  const info = clientInfo(c);
  const device = deviceSummary(c.req.header("User-Agent"));
  const session = await newSessionStmt(db, { userId: u.userId, authVersion: 1, authLevel: "password", isStaff: false, device, now, ip: info.ip });
  const via = mode === "email_verified" ? "email_verified" : inviteKind ? `invite_${inviteKind}` : "open_registration";
  await runBatch(db, [
    ...(consume ? [consume, guardChanged(db, "INVALID_STATE_TRANSITION")] : []),
    ...(invite ? consumeInviteStmts(db, invite.id, now) : []),
    ...u.stmts,
    body.email
      ? db.prepare(`UPDATE users SET registered_via = ?4, email = ?2, email_verified_at = ?3 WHERE id = ?1`).bind(u.userId, body.email, now, via)
      : db.prepare(`UPDATE users SET registered_via = ?2 WHERE id = ?1`).bind(u.userId, via),
    ...(invite ? [inviteUseStmt(db, invite.id, u.userId, now)] : []),
    ...(member ? [referralInsertStmt(db, u.userId, member, info.ip, now)] : []),
    session.stmt,
    ...loginRecordStmts(db, { userId: u.userId, event: "register", info, device, sessionId: session.id, now }),
    auditStmt(db, { actor: null, action: "user.registered", targetType: "user", targetId: u.userId, after: { via: mode, email_verified: !!body.email, ...(invite ? { invite_id: invite.id } : {}), ...(member ? { member_invite: member.code } : {}) }, requestId: c.get("requestId"), at: now }),
  ]);
  writeSessionCookie(c, session.token, session.expiresAt - now);
  if (member && body.email) c.executionCtx.waitUntil(settleReferral(c.env, u.userId).catch(() => undefined));
  return ok(c, { user_id: u.userId, next_step: "done" }, 201);
});

// ── 忘记密码：邮箱验证码重设，重设后撤销全部会话 ─────────────────────────
const PasswordReset = z
  .object({
    email: emailSchema,
    code: emailCodeSchema,
    new_password: password,
    turnstile_token: z.string().max(2048).optional(),
  })
  .strict();
authRoutes.post("/password-resets", async (c) => {
  const db = c.env.DB;
  const body = await parseJson(c, PasswordReset);
  const ip = realClientIp(c);
  await rateLimit(db, `reset:${ipPrefix(ip)}`, 40, 60 * MINUTE);
  await verifyTurnstile(c.env, body.turnstile_token, "reset", ip);
  const user = await db.prepare(`SELECT id FROM users WHERE email = ?1 AND status = 'active'`).bind(body.email).first<{ id: string }>();
  if (user && (await isOwnerEmailResetDisabled(db)) && (await isActiveOwner(db, user.id))) {
    throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "验证码无效或已过期", code: "bad_code" }]);
  }
  const consume = await checkEmailCode(db, body.email, "reset", body.code);
  if (!user) throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "验证码不正确或已过期", code: "bad_code" }]);
  const now = nowMs();
  await runBatch(db, [
    consume,
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE users SET password_hash = ?2, auth_version = auth_version + 1, updated_at = ?3 WHERE id = ?1`).bind(user.id, await hashPassword(body.new_password), now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'password_reset' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(user.id, now),
    loginEventStmt(db, { userId: user.id, event: "password_reset", info: clientInfo(c), device: deviceSummary(c.req.header("User-Agent")), now }),
    auditStmt(db, { actor: null, action: "auth.password_reset", targetType: "user", targetId: user.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { reset: true });
});
