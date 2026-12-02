import { newId } from "./ids";

/**
 * 会员登录 IP 记录（migration 0007）。
 * IP 取自 Cloudflare 的 CF-Connecting-IP（由 Cloudflare 边缘写入，客户端无法伪造）；
 * 国家 / 城市 / ASN 取自 request.cf。
 */
export interface ClientInfo {
  ip: string;
  country: string | null;
  city: string | null;
  asn: number | null;
  asOrg: string | null;
  userAgent: string;
}

type HeaderLike = { req: { header: (n: string) => string | undefined }; env: { PROXY_SHARED_SECRET?: string } };
type ReqLike = { req: { header: (n: string) => string | undefined; raw: Request }; env: { PROXY_SHARED_SECRET?: string } };

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

/** 请求是否来自本站的香港转发服务器（带正确的共享密钥） */
export function viaTrustedProxy(c: HeaderLike): boolean {
  const secret = c.env.PROXY_SHARED_SECRET;
  const got = c.req.header("X-WKKW-Proxy-Auth");
  if (!secret || secret.length < 24 || !got || got.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

/**
 * 观众真实 IP：经香港转发服务器时取它写入的 X-WKKW-Client-IP（须带正确共享密钥，否则忽略），
 * 其余请求取 Cloudflare 写入的 CF-Connecting-IP。所有按 IP 限流、记录登录 IP 的地方都应调用这里。
 */
export function clientIp(c: HeaderLike): string | undefined {
  if (viaTrustedProxy(c)) {
    const ip = (c.req.header("X-WKKW-Client-IP") ?? "").trim();
    if (IP_RE.test(ip)) return ip;
  }
  return c.req.header("CF-Connecting-IP");
}

export function clientInfo(c: ReqLike): ClientInfo {
  const cf = (c.req.raw as Request & { cf?: Record<string, unknown> }).cf ?? {};
  const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : null);
  // 经香港转发时 request.cf 描述的是转发服务器，不是观众：地区留空，网络标为转发
  const proxied = viaTrustedProxy(c);
  return {
    ip: (clientIp(c) ?? "").trim().slice(0, 64) || "unknown",
    country: proxied ? null : str(cf.country, 8),
    city: proxied ? null : str(cf.city, 80),
    asn: proxied ? null : typeof cf.asn === "number" ? cf.asn : null,
    asOrg: proxied ? "经香港入口转发" : str(cf.asOrganization, 120),
    userAgent: (c.req.header("User-Agent") ?? "").slice(0, 300),
  };
}

export type LoginEvent = "login_success" | "login_failed" | "register" | "password_reset" | "ip_change";

export function loginEventStmt(
  db: D1Database,
  o: { userId: string | null; loginInput?: string | null; event: LoginEvent; failureReason?: string | null; info: ClientInfo; device: string; sessionId?: string | null; now: number; onlyIfNewIp?: boolean },
): D1PreparedStatement {
  // onlyIfNewIp：只在该账号第一次使用这个 IP 时记录（移动网络 IP 来回切换不会刷屏）；须排在 userIpStmt 之前
  const values = o.onlyIfNewIp
    ? `SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14 WHERE NOT EXISTS (SELECT 1 FROM user_ips WHERE user_id = ?2 AND ip = ?6)`
    : `VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`;
  return db
    .prepare(
      `INSERT INTO login_events (id, user_id, login_input, event, failure_reason, ip, country, city, asn, as_org, user_agent, device_summary, session_id, created_at)
       ${values}`,
    )
    .bind(
      newId("lge"),
      o.userId,
      o.loginInput ? o.loginInput.slice(0, 120) : null,
      o.event,
      o.failureReason ?? null,
      o.info.ip,
      o.info.country,
      o.info.city,
      o.info.asn,
      o.info.asOrg,
      o.info.userAgent,
      o.device.slice(0, 120),
      o.sessionId ?? null,
      o.now,
    );
}

export function userIpStmt(db: D1Database, userId: string, info: ClientInfo, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO user_ips (user_id, ip, country, city, as_org, first_seen_at, last_seen_at, hits) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 1)
       ON CONFLICT (user_id, ip) DO UPDATE SET last_seen_at = ?6, hits = hits + 1,
         country = COALESCE(?3, country), city = COALESCE(?4, city), as_org = COALESCE(?5, as_org)`,
    )
    .bind(userId, info.ip, info.country, info.city, info.asOrg, now);
}

/** 登录 / 注册成功时一起写入：登录记录 + 账号 IP 汇总 */
export function loginRecordStmts(db: D1Database, o: { userId: string; event: LoginEvent; info: ClientInfo; device: string; sessionId: string; now: number }): D1PreparedStatement[] {
  return [loginEventStmt(db, o), userIpStmt(db, o.userId, o.info, o.now)];
}
