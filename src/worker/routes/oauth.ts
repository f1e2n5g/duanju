import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { emailConfigured } from "../providers/email";
import { assertAllowedEmailDomain, EMAIL_CODE_TTL, checkEmailCode, emailCodeSchema, emailSchema, issueEmailCode } from "../services/email-codes";
import { hashPassword, randomToken, sha256Hex, verifyPassword } from "../lib/crypto";
import { newId } from "../lib/ids";
import { MINUTE, iso, nowMs } from "../lib/time";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { clientInfo, clientIp, loginRecordStmts } from "../lib/client-info";
import { assertRegisterIpAllowed, registerIpStatus } from "../services/register-guard";
import { auditStmt } from "../lib/audit";
import { createUserStmts } from "../services/users";
import { loadSettings } from "../services/settings";
import { deviceSummary, newSessionStmt, requireUser, writeSessionCookie } from "../auth/session";
import { PROVIDERS, OAuthError, authorizeUrl, enabledProviders, exchangeAndFetchProfile, isProvider, oauthSignupAllowed, type OAuthProvider } from "../providers/oauth";
import { password as passwordSchema } from "../../shared/schemas";

/** 第三方登录占位密码：不是 pbkdf2 格式，verifyPassword 永远返回 false */
export const NO_PASSWORD_HASH = "!oauth";
export const hasPassword = (hash: string) => hash.startsWith("pbkdf2-sha256$");

export const oauthRoutes = new Hono<AppBindings>();
export const meOAuthRoutes = new Hono<AppBindings>();

const STATE_TTL = 10 * MINUTE;

function stateCookieName(c: Context<AppBindings>) {
  return c.env.PUBLIC_SITE_ORIGIN.startsWith("https://") ? "__Host-wkkw_oauth" : "wkkw_oauth";
}

/** 只接受站内路径，防止开放跳转 */
function safeReturn(p: string | undefined, fallback: string): string {
  if (!p || p.length > 200 || !/^\/(?![/\\])[A-Za-z0-9\-._~/?=&%#]*$/.test(p)) return fallback;
  return p;
}

const StartBody = z
  .object({
    purpose: z.enum(["login", "link"]),
    return_to: z.string().max(200).optional(),
    password: z.string().min(1).max(128).optional(),
  })
  .strict();

// ── 开始：返回第三方授权页网址（前端整页跳转） ──────────────────────
oauthRoutes.post("/:provider/start", async (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const body = await parseJson(c, StartBody);
  await rateLimit(db, `oauth-start:${ipPrefix(clientIp(c))}`, 30, 10 * MINUTE);
  const { values } = await loadSettings(db);
  if (!enabledProviders(c.env, values).includes(p)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: `oauth_${p}` });

  let userId: string | null = null;
  if (body.purpose === "link") {
    const actor = requireUser(c);
    if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
    // 工作人员也可以绑定（站主决定）；后台开启二次验证时，第三方登录后进后台仍要输入验证码
    await rateLimit(db, `oauth-link:${actor.userId}`, 10, 15 * MINUTE);
    const u = await db.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string }>();
    // 有密码的账号：绑定新的登录方式前确认当前密码（会话被盗时不能悄悄加一个后门登录方式）
    if (u && hasPassword(u.password_hash)) {
      if (!body.password || !(await verifyPassword(body.password, u.password_hash)))
        throw new AppError("VALIDATION_FAILED", [{ path: "password", message: "当前密码不正确", code: "bad_password" }]);
    }
    const dup = await db.prepare(`SELECT 1 FROM oauth_accounts WHERE user_id = ?1 AND provider = ?2`).bind(actor.userId, p).first();
    if (dup) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_linked", message: `已经绑定过 ${PROVIDERS[p].label}` });
    userId = actor.userId;
  }

  const state = randomToken(24);
  const verifier = randomToken(48);
  const now = nowMs();
  const returnTo = safeReturn(body.return_to, body.purpose === "link" ? "/settings/account" : "/me");
  await db.batch([
    db.prepare(`DELETE FROM oauth_states WHERE expires_at < ?1`).bind(now - STATE_TTL),
    db
      .prepare(`INSERT INTO oauth_states (id, state_hash, provider, purpose, user_id, code_verifier, return_to, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
      .bind(newId("oas"), await sha256Hex(state), p, body.purpose, userId, verifier, returnTo, now + STATE_TTL, now),
  ]);
  setCookie(c, stateCookieName(c), state, { httpOnly: true, secure: c.env.PUBLIC_SITE_ORIGIN.startsWith("https://"), sameSite: "Lax", path: "/", maxAge: STATE_TTL / 1000 });
  return ok(c, { authorize_url: await authorizeUrl(c.env, p, state, verifier) });
});

// ── 回调：第三方授权页跳回本站 ──────────────────────────────────
oauthRoutes.get("/:provider/callback", async (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const origin = c.env.PUBLIC_SITE_ORIGIN;
  const cookieName = stateCookieName(c);
  const cookieState = getCookie(c, cookieName);
  deleteCookie(c, cookieName, { path: "/", secure: origin.startsWith("https://") });
  const fail = (path: string, code: string) => c.redirect(`${origin}${withQuery(path, `oauth_error=${encodeURIComponent(code)}&provider=${p}`)}`, 302);

  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  try {
    await rateLimit(db, `oauth-cb:${ipPrefix(clientIp(c))}`, 30, 10 * MINUTE);
  } catch {
    return fail("/login", "rate_limited");
  }
  if (!state || state.length > 200 || !cookieState || cookieState !== state) return fail("/login", "state_mismatch");
  const now = nowMs();
  const st = await db
    .prepare(
      `UPDATE oauth_states SET consumed_at = ?2 WHERE state_hash = ?1 AND provider = ?3 AND consumed_at IS NULL AND expires_at > ?2
       RETURNING purpose, user_id, code_verifier, return_to`,
    )
    .bind(await sha256Hex(state), now, p)
    .first<{ purpose: "login" | "link"; user_id: string | null; code_verifier: string; return_to: string }>();
  if (!st) return fail("/login", "state_expired");
  const errorPath = st.purpose === "link" ? "/settings/account" : "/login";
  // 用户在授权页点了取消
  if (c.req.query("error")) return fail(errorPath, "cancelled");
  if (!code || code.length > 2000) return fail(errorPath, "no_code");

  let profile;
  try {
    profile = await exchangeAndFetchProfile(c.env, p, code, st.code_verifier);
  } catch (e) {
    console.error(JSON.stringify({ level: "warn", request_id: c.get("requestId"), oauth: p, error: e instanceof OAuthError ? e.code : "fetch_failed", message: e instanceof Error ? e.message.slice(0, 120) : "" }));
    return fail(errorPath, "provider_error");
  }
  const providerName = cleanName(profile.name).slice(0, 60);
  const linked = await db
    .prepare(`SELECT oa.id, oa.user_id, u.status, EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active') AS is_staff, u.auth_version
              FROM oauth_accounts oa JOIN users u ON u.id = oa.user_id WHERE oa.provider = ?1 AND oa.provider_user_id = ?2`)
    .bind(p, profile.id)
    .first<{ id: string; user_id: string; status: string; is_staff: number; auth_version: number }>();

  // ── 绑定到已登录账号 ──
  if (st.purpose === "link") {
    const actor = c.get("actor");
    if (!actor || actor.userId !== st.user_id) return fail(errorPath, "session_changed");
    if (linked && linked.user_id !== actor.userId) return fail(errorPath, "linked_to_other");
    if (!linked) {
      try {
        await runBatch(db, [
          db.prepare(`INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, display_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(newId("oac"), actor.userId, p, profile.id, providerName, now),
          auditStmt(db, { actor, action: "user.oauth_linked", targetType: "user", targetId: actor.userId, after: { provider: p }, requestId: c.get("requestId"), at: now }),
        ]);
      } catch {
        // 唯一约束：并发时同一平台已绑定，或该第三方账号刚被别人绑定
        return fail(errorPath, "already_linked");
      }
    }
    return c.redirect(`${origin}${withQuery(st.return_to, `oauth_linked=${p}`)}`, 302);
  }

  // ── 登录 ──
  const info = clientInfo(c);
  const device = deviceSummary(c.req.header("User-Agent"));
  const prev = c.get("actor");
  if (linked) {
    if (linked.status !== "active") return fail(errorPath, "account_disabled");
    const session = await newSessionStmt(db, { userId: linked.user_id, authVersion: linked.auth_version, authLevel: "password", isStaff: !!linked.is_staff, device, now, ip: info.ip });
    await runBatch(db, [
      session.stmt,
      db.prepare(`UPDATE oauth_accounts SET last_login_at = ?2, display_name = ?3 WHERE id = ?1`).bind(linked.id, now, providerName),
      ...loginRecordStmts(db, { userId: linked.user_id, event: "login_success", info, device, sessionId: session.id, now }),
      ...(prev ? [db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'relogin' WHERE id = ?1 AND revoked_at IS NULL`).bind(prev.sessionId, now)] : []),
    ]);
    writeSessionCookie(c, session.token, session.expiresAt - now);
    // 与密码登录一致：工作人员登录后进后台（需要二次验证时后台会先引导到验证页）
    return c.redirect(`${origin}${linked.is_staff ? "/admin" : st.return_to}`, 302);
  }

  // 未绑定：第三方账号以邮箱对应会员
  const { values } = await loadSettings(db);
  const email = cleanEmail(profile.verifiedEmail);
  if (email) {
    // 平台确认过的邮箱：与现有会员相同就并入该会员，否则按设置注册新会员
    const existing = await findMemberByEmail(db, email);
    if (existing) {
      const r = await mergeAndLogin(c, existing, p, profile.id, providerName, now);
      return r.error ? fail(errorPath, r.error) : c.redirect(`${origin}${withQuery(existing.is_staff ? "/admin" : st.return_to, `oauth_merged=${p}`)}`, 302);
    }
    if (!oauthSignupAllowed(values)) return fail(errorPath, "not_linked");
    if (!(await registerIpStatus(db, clientIp(c), now)).allowed) return fail(errorPath, "register_ip_limit");
    await createAndLogin(c, p, profile.id, profile.name, providerName, email, now);
    return c.redirect(`${origin}/settings/account?oauth_welcome=${p}`, 302);
  }
  // 平台没有给已验证邮箱（LINE 等）：先验证邮箱，再并入同邮箱会员或注册新会员
  const token = randomToken(24);
  await db.batch([
    db.prepare(`DELETE FROM oauth_pending WHERE expires_at < ?1`).bind(now - PENDING_TTL),
    db
      .prepare(`INSERT INTO oauth_pending (id, token_hash, provider, provider_user_id, display_name, return_to, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(newId("oap"), await sha256Hex(token), p, profile.id, providerName, st.return_to, now + PENDING_TTL, now),
  ]);
  setCookie(c, pendingCookieName(c), token, { httpOnly: true, secure: origin.startsWith("https://"), sameSite: "Lax", path: "/", maxAge: PENDING_TTL / 1000 });
  return c.redirect(`${origin}/oauth/complete`, 302);
});

// ── 以邮箱对应会员：共用逻辑 ───────────────────────────────────────
const PENDING_TTL = 30 * MINUTE;
function pendingCookieName(c: Context<AppBindings>) {
  return c.env.PUBLIC_SITE_ORIGIN.startsWith("https://") ? "__Host-wkkw_oauth_pending" : "wkkw_oauth_pending";
}

function cleanEmail(e: string | null | undefined): string | null {
  const v = (e ?? "").trim().toLowerCase();
  return v && v.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
}

interface MemberRow { id: string; status: string; auth_version: number; is_staff: number }
async function findMemberByEmail(db: D1Database, email: string): Promise<MemberRow | null> {
  return db
    .prepare(`SELECT u.id, u.status, u.auth_version, EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active') AS is_staff FROM users u WHERE u.email = ?1`)
    .bind(email)
    .first<MemberRow>();
}

/** 第三方账号并入同邮箱的现有会员（含工作人员）并登录。停用账号、已绑定同平台另一个账号的会员一律拒绝 */
async function mergeAndLogin(c: Context<AppBindings>, m: MemberRow, p: OAuthProvider, providerUserId: string, providerName: string, now: number, extra: D1PreparedStatement[] = []): Promise<{ error?: string }> {
  const db = c.env.DB;
  if (m.status !== "active") return { error: "account_disabled" };
  const other = await db.prepare(`SELECT provider_user_id FROM oauth_accounts WHERE user_id = ?1 AND provider = ?2`).bind(m.id, p).first<{ provider_user_id: string }>();
  if (other && other.provider_user_id !== providerUserId) return { error: "provider_conflict" };
  const info = clientInfo(c);
  const device = deviceSummary(c.req.header("User-Agent"));
  const prev = c.get("actor");
  const session = await newSessionStmt(db, { userId: m.id, authVersion: m.auth_version, authLevel: "password", isStaff: !!m.is_staff, device, now, ip: info.ip });
  try {
    await runBatch(db, [
      ...extra,
      ...(other ? [] : [db.prepare(`INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, display_name, created_at, last_login_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`).bind(newId("oac"), m.id, p, providerUserId, providerName, now)]),
      session.stmt,
      ...loginRecordStmts(db, { userId: m.id, event: "login_success", info, device, sessionId: session.id, now }),
      auditStmt(db, { actor: null, action: "user.oauth_merged_by_email", targetType: "user", targetId: m.id, after: { provider: p }, requestId: c.get("requestId"), at: now }),
      ...(prev ? [db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'relogin' WHERE id = ?1 AND revoked_at IS NULL`).bind(prev.sessionId, now)] : []),
    ]);
  } catch (e) {
    // 验证码 / 一次性记录的守卫错误照常抛出；唯一约束冲突 = 该第三方账号刚被别人绑定
    if (e instanceof AppError) throw e;
    return { error: "linked_to_other" };
  }
  writeSessionCookie(c, session.token, session.expiresAt - now);
  return {};
}

/** 用第三方账号注册新会员（邮箱已验证）并登录 */
async function createAndLogin(c: Context<AppBindings>, p: OAuthProvider, providerUserId: string, rawName: string, providerName: string, email: string, now: number, extra: D1PreparedStatement[] = []) {
  const db = c.env.DB;
  const info = clientInfo(c);
  const device = deviceSummary(c.req.header("User-Agent"));
  const prev = c.get("actor");
  const loginName = `${PROVIDERS[p].loginPrefix}_${newId("u").slice(2, 12)}`;
  const displayName = cleanName(rawName).slice(0, 30) || `会员${loginName.slice(-4)}`;
  const u = createUserStmts(db, { loginName, passwordHash: NO_PASSWORD_HASH, displayName, isDemo: false, now });
  const session = await newSessionStmt(db, { userId: u.userId, authVersion: 1, authLevel: "password", isStaff: false, device, now, ip: info.ip });
  await runBatch(db, [
    ...extra,
    ...u.stmts,
    db.prepare(`UPDATE users SET registered_via = ?2, email = ?3, email_verified_at = ?4 WHERE id = ?1`).bind(u.userId, `oauth_${p}`, email, now),
    db.prepare(`INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, display_name, created_at, last_login_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`).bind(newId("oac"), u.userId, p, providerUserId, providerName, now),
    session.stmt,
    ...loginRecordStmts(db, { userId: u.userId, event: "register", info, device, sessionId: session.id, now }),
    auditStmt(db, { actor: null, action: "user.registered", targetType: "user", targetId: u.userId, after: { via: `oauth_${p}`, email_verified: true }, requestId: c.get("requestId"), at: now }),
    ...(prev ? [db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'relogin' WHERE id = ?1 AND revoked_at IS NULL`).bind(prev.sessionId, now)] : []),
  ]);
  writeSessionCookie(c, session.token, session.expiresAt - now);
}

// ── 补验证邮箱（平台没有给邮箱时） ─────────────────────────────────
const PENDING_GONE = { reason: "oauth_pending_missing", message: "登录已超时，请回到登录页重新点第三方登录" };
async function loadPending(c: Context<AppBindings>) {
  const token = getCookie(c, pendingCookieName(c));
  if (!token || token.length > 200) throw new AppError("INVALID_STATE_TRANSITION", PENDING_GONE);
  const r = await c.env.DB.prepare(`SELECT * FROM oauth_pending WHERE token_hash = ?1 AND consumed_at IS NULL AND expires_at > ?2`)
    .bind(await sha256Hex(token), nowMs())
    .first<{ id: string; provider: OAuthProvider; provider_user_id: string; display_name: string; return_to: string }>();
  if (!r) throw new AppError("INVALID_STATE_TRANSITION", PENDING_GONE);
  return r;
}

oauthRoutes.get("/pending", async (c) => {
  const r = await loadPending(c);
  const { values } = await loadSettings(c.env.DB);
  return ok(c, { provider: r.provider, label: PROVIDERS[r.provider].label, display_name: r.display_name, signup_allowed: oauthSignupAllowed(values), email_ready: emailConfigured(c.env) });
});

const PendingCode = z.object({ email: emailSchema }).strict();
oauthRoutes.post("/pending/email-codes", async (c) => {
  const db = c.env.DB;
  await loadPending(c);
  const body = await parseJson(c, PendingCode);
  if (!emailConfigured(c.env)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "email" });
  await rateLimit(db, `emailcode:ip:${ipPrefix(clientIp(c))}`, 60, 60 * MINUTE);
  assertAllowedEmailDomain(body.email, c.env.APP_ENV);
  await rateLimit(db, `emailcode:addr:${body.email}`, 1, MINUTE);
  await rateLimit(db, `emailcode:addr-day:${body.email}`, 5, 24 * 60 * MINUTE);
  await issueEmailCode(c.env, body.email, "oauth");
  return ok(c, { sent: true, expires_in_seconds: EMAIL_CODE_TTL / 1000 });
});

const PendingComplete = z.object({ email: emailSchema, code: emailCodeSchema }).strict();
oauthRoutes.post("/pending/complete", async (c) => {
  const db = c.env.DB;
  const pend = await loadPending(c);
  const body = await parseJson(c, PendingComplete);
  await rateLimit(db, `oauth-complete:${ipPrefix(clientIp(c))}`, 30, 10 * MINUTE);
  const consumeCode = await checkEmailCode(db, body.email, "oauth", body.code);
  const now = nowMs();
  const consume = [
    consumeCode,
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE oauth_pending SET consumed_at = ?2 WHERE id = ?1 AND consumed_at IS NULL`).bind(pend.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ];
  const label = PROVIDERS[pend.provider].label;
  // 第三方账号可能在等待期间已被别人绑定
  const taken = await db.prepare(`SELECT user_id FROM oauth_accounts WHERE provider = ?1 AND provider_user_id = ?2`).bind(pend.provider, pend.provider_user_id).first<{ user_id: string }>();
  const existing = await findMemberByEmail(db, body.email);
  if (taken && taken.user_id !== existing?.id) throw new AppError("INVALID_STATE_TRANSITION", { reason: "linked_to_other", message: `这个 ${label} 账号已经绑定了其他会员` });
  let next: string;
  if (existing) {
    const r = await mergeAndLogin(c, existing, pend.provider, pend.provider_user_id, pend.display_name, now, consume);
    if (r.error) {
      const msg: Record<string, string> = {
        account_disabled: "该邮箱对应的账号已停用",
        provider_conflict: `该邮箱的会员已绑定另一个 ${label} 账号`,
        linked_to_other: `这个 ${label} 账号已经绑定了其他会员`,
      };
      throw new AppError("INVALID_STATE_TRANSITION", { reason: r.error, message: msg[r.error] ?? "无法完成登录" });
    }
    next = withQuery(existing.is_staff ? "/admin" : pend.return_to, `oauth_merged=${pend.provider}`);
  } else {
    const { values } = await loadSettings(db);
    if (!oauthSignupAllowed(values)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "signup_closed", message: "这个邮箱还没有注册本站账号，目前不开放第三方注册" });
    await assertRegisterIpAllowed(db, clientIp(c), now);
    await createAndLogin(c, pend.provider, pend.provider_user_id, pend.display_name, pend.display_name, body.email, now, consume);
    next = `/settings/account?oauth_welcome=${pend.provider}`;
  }
  deleteCookie(c, pendingCookieName(c), { path: "/", secure: c.env.PUBLIC_SITE_ORIGIN.startsWith("https://") });
  return ok(c, { next, merged: !!existing });
});

/** 在站内路径上追加查询参数（放在 # 之前） */
function withQuery(path: string, q: string): string {
  const i = path.indexOf("#");
  const [base, hash] = i >= 0 ? [path.slice(0, i), path.slice(i)] : [path, ""];
  return `${base}${base.includes("?") ? "&" : "?"}${q}${hash}`;
}

/** 第三方昵称：去掉控制字符、尖括号与首尾空白 */
function cleanName(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim();
}

// ── 账号设置：已绑定的第三方登录、解绑、补设密码 ─────────────────────
meOAuthRoutes.get("/oauth-accounts", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const [rows, u] = await db.batch([
    db.prepare(`SELECT provider, display_name, created_at, last_login_at FROM oauth_accounts WHERE user_id = ?1 ORDER BY created_at`).bind(actor.userId),
    db.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.userId),
  ]);
  const { values } = await loadSettings(db);
  return ok(c, {
    has_password: hasPassword((u!.results[0] as { password_hash: string }).password_hash),
    can_link: !actor.isDemo,
    available: enabledProviders(c.env, values).map((p) => ({ provider: p, label: PROVIDERS[p].label })),
    linked: (rows!.results as Array<{ provider: OAuthProvider; display_name: string; created_at: number; last_login_at: number | null }>).map((r) => ({
      provider: r.provider,
      label: PROVIDERS[r.provider]?.label ?? r.provider,
      display_name: r.display_name,
      created_at: iso(r.created_at),
      last_login_at: r.last_login_at ? iso(r.last_login_at) : null,
    })),
  });
});

const UnlinkBody = z.object({ password: z.string().min(1).max(128).optional() }).strict();
meOAuthRoutes.post("/oauth-accounts/:provider/unlink", async (c) => {
  const actor = requireUser(c);
  const p = c.req.param("provider");
  if (!isProvider(p)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const body = await parseJson(c, UnlinkBody);
  await rateLimit(db, `oauth-unlink:${actor.userId}`, 10, 15 * MINUTE);
  const u = await db.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.userId).first<{ password_hash: string }>();
  const pw = !!u && hasPassword(u.password_hash);
  if (pw && (!body.password || !(await verifyPassword(body.password, u!.password_hash))))
    throw new AppError("VALIDATION_FAILED", [{ path: "password", message: "当前密码不正确", code: "bad_password" }]);
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM oauth_accounts WHERE user_id = ?1`).bind(actor.userId).first<{ n: number }>();
  // 至少保留一种登录方式
  if (!pw && (count?.n ?? 0) <= 1) throw new AppError("INVALID_STATE_TRANSITION", { reason: "last_login_method", message: "这是你唯一的登录方式。请先设置密码，再解除绑定" });
  const now = nowMs();
  const r = await db.prepare(`DELETE FROM oauth_accounts WHERE user_id = ?1 AND provider = ?2`).bind(actor.userId, p).run();
  if (r.meta.changes !== 1) throw new AppError("RESOURCE_NOT_FOUND");
  await auditStmt(db, { actor, action: "user.oauth_unlinked", targetType: "user", targetId: actor.userId, before: { provider: p }, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { provider: p, unlinked: true });
});

/** 第三方注册的会员补设密码（之后可用登录名 / 邮箱 + 密码登录，也能绑定邮箱）。只能在 30 分钟内登录过的会话上设置 */
const SetPassword = z.object({ new_password: passwordSchema }).strict();
meOAuthRoutes.post("/password", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, SetPassword);
  await rateLimit(db, `setpw:${actor.userId}`, 10, 60 * MINUTE);
  const now = nowMs();
  if (now - actor.reauthenticatedAt > 30 * MINUTE) throw new AppError("REAUTH_REQUIRED", { message: "为保护账号，请退出后重新用第三方账号登录，再设置密码" });
  const hash = await hashPassword(body.new_password);
  const r = await db.prepare(`UPDATE users SET password_hash = ?2, updated_at = ?3 WHERE id = ?1 AND password_hash NOT LIKE 'pbkdf2-sha256$%'`).bind(actor.userId, hash, now).run();
  if (r.meta.changes !== 1) throw new AppError("INVALID_STATE_TRANSITION", { reason: "password_exists", message: "已经设置过密码；如需修改请用「忘记密码」" });
  await auditStmt(db, { actor, action: "user.password_set", targetType: "user", targetId: actor.userId, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { has_password: true });
});
