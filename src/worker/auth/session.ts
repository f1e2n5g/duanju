import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Actor, AppBindings, Env, StaffGrant, StaffRole } from "../env";
import { randomToken, sha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { DAY, HOUR, MINUTE, nowMs } from "../lib/time";
import { AppError } from "../lib/http";
import { clientInfo, loginEventStmt, userIpStmt, type ClientInfo } from "../lib/client-info";
import type { RoleKey } from "../../shared/permissions";
import { mfaSatisfied } from "./authz";

export const USER_SESSION_MAX = 7 * DAY; // auth.user_session_max_days
export const REMEMBER_SESSION_MAX = 30 * DAY; // 登录页勾选「30 天内保持登录」（仅一般会员）
export const STAFF_SESSION_MAX = 12 * HOUR; // auth.staff_session_max_hours
export const STAFF_IDLE_LIMIT = 30 * MINUTE;
export const SENSITIVE_REAUTH_WINDOW = 5 * MINUTE;

function isSecureEnv(env: Env) {
  return env.PUBLIC_SITE_ORIGIN.startsWith("https://");
}

export function writeSessionCookie(c: Context<AppBindings>, token: string, maxAgeMs: number) {
  setCookie(c, c.env.SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isSecureEnv(c.env),
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(maxAgeMs / 1000),
  });
}

export function clearSessionCookie(c: Context<AppBindings>) {
  deleteCookie(c, c.env.SESSION_COOKIE_NAME, { path: "/", secure: isSecureEnv(c.env) });
}

export interface NewSession {
  id: string;
  token: string;
  stmt: D1PreparedStatement;
  expiresAt: number;
}

export async function newSessionStmt(
  db: D1Database,
  opts: { userId: string; authVersion: number; authLevel: "password" | "mfa"; isStaff: boolean; device: string; now: number; ip?: string | null; remember?: boolean },
): Promise<NewSession> {
  const token = randomToken();
  const id = newId("ses");
  const expiresAt = opts.now + (opts.isStaff ? STAFF_SESSION_MAX : opts.remember ? REMEMBER_SESSION_MAX : USER_SESSION_MAX);
  const stmt = db
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, auth_level, auth_version, is_staff_session, reauthenticated_at,
         created_at, last_seen_at, expires_at, device_summary, created_ip, last_ip)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?7, ?8, ?9, ?10, ?10)`,
    )
    .bind(id, opts.userId, await sha256Hex(token), opts.authLevel, opts.authVersion, opts.isStaff ? 1 : 0, opts.now, expiresAt, opts.device.slice(0, 120), opts.ip ?? null);
  return { id, token, stmt, expiresAt };
}

export function deviceSummary(ua: string | undefined): string {
  if (!ua) return "未知设备";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "其他";
  const br = /MicroMessenger/.test(ua) ? "微信" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "浏览器";
  return `${os} · ${br}`;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  auth_level: "password" | "mfa";
  session_auth_version: number;
  reauthenticated_at: number;
  last_seen_at: number;
  created_at: number;
  last_ip: string | null;
  device_summary: string;
  expires_at: number;
  revoked_at: number | null;
  user_status: string;
  user_auth_version: number;
  login_name: string;
  is_demo: number;
  default_identity_id: string | null;
}

/**
 * 每个请求都从 D1 读取权威会话、账号状态、auth_version、角色与范围（A03：撤权立即生效）。
 */
export async function loadActor(env: Env, token: string | undefined, client?: ClientInfo): Promise<Actor | null> {
  if (!token || token.length > 200) return null;
  const db = env.DB;
  const now = nowMs();
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.user_id, s.auth_level, s.auth_version AS session_auth_version, s.reauthenticated_at,
              s.last_seen_at, s.created_at, s.last_ip, s.device_summary, s.expires_at, s.revoked_at, u.status AS user_status, u.auth_version AS user_auth_version,
              u.login_name, u.is_demo, u.default_identity_id
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?1`,
    )
    .bind(await sha256Hex(token))
    .first<SessionRow>();
  if (!row) return null;
  if (row.revoked_at != null || row.expires_at <= now) return null;
  if (row.user_status !== "active") return null;
  if (row.session_auth_version !== row.user_auth_version) return null;

  const [membership, roleRows, grantRows, mfa, mfaSetting] = await db.batch([
    db.prepare(`SELECT id, version, status FROM staff_memberships WHERE user_id = ?1`).bind(row.user_id),
    db
      .prepare(
        `SELECT ra.id, ra.role_key, ra.scope_mode, group_concat(rs.series_id) AS series_ids
         FROM role_assignments ra JOIN staff_memberships sm ON sm.id = ra.membership_id
         LEFT JOIN role_scopes rs ON rs.assignment_id = ra.id
         WHERE sm.user_id = ?1 AND sm.status = 'active' AND ra.revoked_at IS NULL
           AND ra.valid_from <= ?2 AND (ra.valid_until IS NULL OR ra.valid_until > ?2)
         GROUP BY ra.id`,
      )
      .bind(row.user_id, now),
    db
      .prepare(
        `SELECT pg.permission_key, pg.scope_mode, pg.series_id, pg.limit_value
         FROM permission_grants pg JOIN staff_memberships sm ON sm.id = pg.membership_id
         WHERE sm.user_id = ?1 AND sm.status = 'active' AND pg.revoked_at IS NULL
           AND pg.valid_from <= ?2 AND (pg.valid_until IS NULL OR pg.valid_until > ?2)`,
      )
      .bind(row.user_id, now),
    db.prepare(`SELECT 1 AS ok FROM mfa_credentials WHERE user_id = ?1 AND status = 'confirmed'`).bind(row.user_id),
    db.prepare(`SELECT value_json FROM site_settings WHERE key = 'security.admin_mfa_required'`),
  ]);
  const mfaEnforced = (mfaSetting!.results as Array<{ value_json: string }>)[0]?.value_json === "true";

  const m = (membership!.results as Array<{ id: string; version: number; status: string }>)[0];
  const roleList = roleRows!.results as unknown[];
  // 在职工作人员的会话（不论登录时是否已是工作人员）：12 小时绝对上限、空闲 30 分钟自动退出（D-004）。
  // 会话被盗或忘记退出的电脑，最多在 30 分钟后失去后台能力；撤销写入原因，便于在“登录设备”里看到。
  if (m && m.status === "active" && roleList.length > 0) {
    const reason = now - row.created_at > STAFF_SESSION_MAX ? "staff_session_max" : now - row.last_seen_at > STAFF_IDLE_LIMIT ? "staff_idle" : null;
    if (reason) {
      await db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = ?3 WHERE id = ?1 AND revoked_at IS NULL`).bind(row.session_id, now, reason).run();
      return null;
    }
  }
  const roles: StaffRole[] = (roleRows!.results as Array<{ id: string; role_key: RoleKey; scope_mode: "all" | "series"; series_ids: string | null }>).map((r) => ({
    assignmentId: r.id,
    roleKey: r.role_key,
    scopeMode: r.scope_mode,
    seriesIds: r.series_ids ? r.series_ids.split(",") : [],
  }));
  const grants: StaffGrant[] = (grantRows!.results as Array<{ permission_key: string; scope_mode: "all" | "series"; series_id: string | null; limit_value: number | null }>).map((g) => ({
    permissionKey: g.permission_key,
    scopeMode: g.scope_mode,
    seriesId: g.series_id,
    limitValue: g.limit_value,
  }));

  // 已登录会话换了 IP：立即记录（登录记录 + 账号 IP 汇总）；否则最多每分钟更新一次 last_seen_at，控制写入量
  const ip = client && client.ip !== "unknown" ? client.ip : null;
  if (ip && ip !== row.last_ip) {
    await db.batch([
      db.prepare(`UPDATE sessions SET last_seen_at = ?2, last_ip = ?3 WHERE id = ?1`).bind(row.session_id, now, ip),
      // 旧会话（0007 之前创建）没有 last_ip：只补记，不算换 IP
      ...(row.last_ip ? [loginEventStmt(db, { userId: row.user_id, event: "ip_change", info: client!, device: row.device_summary, sessionId: row.session_id, now, onlyIfNewIp: true })] : []),
      userIpStmt(db, row.user_id, client!, now),
    ]);
  } else if (now - row.last_seen_at > MINUTE) {
    await db.batch([
      db.prepare(`UPDATE sessions SET last_seen_at = ?2 WHERE id = ?1`).bind(row.session_id, now),
      ...(ip ? [db.prepare(`UPDATE user_ips SET last_seen_at = ?3 WHERE user_id = ?1 AND ip = ?2`).bind(row.user_id, ip, now)] : []),
    ]);
  }

  return {
    userId: row.user_id,
    sessionId: row.session_id,
    authLevel: row.auth_level,
    reauthenticatedAt: row.reauthenticated_at,
    lastSeenAt: row.last_seen_at,
    loginName: row.login_name,
    isDemo: row.is_demo === 1,
    identityId: row.default_identity_id,
    staff:
      m && m.status === "active"
        ? { membershipId: m.id, version: m.version, mfaConfirmed: mfa!.results.length > 0, mfaEnforced, roles, grants }
        : null,
  };
}

export const sessionMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("actor", await loadActor(c.env, getCookie(c, c.env.SESSION_COOKIE_NAME), clientInfo(c)));
  await next();
};

export function requireUser(c: Context<AppBindings>): Actor {
  const a = c.get("actor");
  if (!a) throw new AppError("AUTH_REQUIRED");
  return a;
}

/**
 * 后台：在职工作人员 + 有效会话。
 * 后台开启「站主 / 超管二次验证」时，站主 / 超管必须先绑定验证器且本次登录已输入验证码（D-026）；
 * 开关关闭（默认）或其他角色只要求密码（D-012）。
 * 敏感操作仍需 5 分钟内重新验证。
 */
export function requireStaff(c: Context<AppBindings>): Actor & { staff: NonNullable<Actor["staff"]> } {
  const a = requireUser(c);
  if (!a.staff || a.staff.roles.length === 0) throw new AppError("PERMISSION_DENIED");
  if (!mfaSatisfied(a)) throw new AppError("MFA_REQUIRED", { reason: a.staff.mfaConfirmed ? "verify_required" : "enrollment_required" });
  return a as Actor & { staff: NonNullable<Actor["staff"]> };
}

/** 敏感操作要求近期（5 分钟内）重新验证 */
export function requireRecentAuth(a: Actor) {
  if (nowMs() - a.reauthenticatedAt > SENSITIVE_REAUTH_WINDOW) throw new AppError("REAUTH_REQUIRED");
}
