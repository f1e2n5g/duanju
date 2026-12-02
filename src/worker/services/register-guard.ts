import { AppError } from "../lib/http";
import { DAY } from "../lib/time";

/**
 * 同一 IP 重复注册检测（站主要求 2026-11-26，起因：有人用同一 IP 开几十个小号领口令积分刷卡）
 *   ① 同一 IP 24 小时内最多注册 1 个账号
 *   ② 同一 IP 30 天内最多注册 2 个账号
 *   ③ 这个 IP 平时就有别的账号在登录（30 天内登录过、且不是这 30 天里从这个 IP 注册的）：30 天内只能再注册 1 个
 * 站主在「IP 封锁」里加入白名单的 IP 不受限制。工作人员发出的一次性邀请（/auth/invitations/accept）不受限制。
 * 依据：login_events 的 register 记录与 user_ips（取真实 IP，经广州 / 香港转发时取转发服务器写入的观众 IP）。
 */
export const REGISTER_IP_LIMITS = { perDay: 1, perMonth: 2, perMonthWithExisting: 1, existingWindowDays: 30 } as const;
export const REGISTER_IP_MESSAGE = "当前注册次数过多，无法注册";

export interface RegisterIpStatus {
  allowed: boolean;
  /** 给本人看的 IP（末段打码） */
  ip_masked: string;
  /** 这个 IP 是否平时有别的账号在登录（不透露是谁） */
  has_existing_accounts: boolean;
  registrations_24h: number;
  registrations_30d: number;
  allowlisted: boolean;
}

export function maskIp(ip: string | undefined) {
  if (!ip) return "未知";
  if (ip.includes(":")) return ip.split(":").slice(0, 3).join(":") + ":****";
  const p = ip.split(".");
  return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.*` : "未知";
}

export async function registerIpStatus(db: D1Database, ip: string | undefined, now: number): Promise<RegisterIpStatus> {
  const base = { ip_masked: maskIp(ip), has_existing_accounts: false, registrations_24h: 0, registrations_30d: 0, allowlisted: false };
  if (!ip) return { ...base, allowed: true };
  const monthAgo = now - 30 * DAY;
  const r = await db
    .prepare(`SELECT
        (SELECT COUNT(*) FROM ip_allowlist WHERE ip = ?1) AS allow,
        (SELECT COUNT(*) FROM login_events WHERE event = 'register' AND ip = ?1 AND created_at > ?2) AS day,
        (SELECT COUNT(*) FROM login_events WHERE event = 'register' AND ip = ?1 AND created_at > ?3) AS month,
        (SELECT COUNT(DISTINCT ui.user_id) FROM user_ips ui JOIN users u ON u.id = ui.user_id
           WHERE ui.ip = ?1 AND ui.last_seen_at > ?4 AND u.status = 'active'
             AND ui.user_id NOT IN (SELECT user_id FROM login_events WHERE event = 'register' AND ip = ?1 AND created_at > ?3 AND user_id IS NOT NULL)) AS existing`)
    .bind(ip, now - DAY, monthAgo, now - REGISTER_IP_LIMITS.existingWindowDays * DAY)
    .first<{ allow: number; day: number; month: number; existing: number }>();
  const s = { ...base, allowlisted: (r?.allow ?? 0) > 0, has_existing_accounts: (r?.existing ?? 0) > 0, registrations_24h: r?.day ?? 0, registrations_30d: r?.month ?? 0 };
  if (s.allowlisted) return { ...s, allowed: true };
  const monthCap = s.has_existing_accounts ? REGISTER_IP_LIMITS.perMonthWithExisting : REGISTER_IP_LIMITS.perMonth;
  return { ...s, allowed: s.registrations_24h < REGISTER_IP_LIMITS.perDay && s.registrations_30d < monthCap };
}

/** 注册（含发注册验证码、第三方注册）前调用；超过就拒绝 */
export async function assertRegisterIpAllowed(db: D1Database, ip: string | undefined, now: number) {
  const s = await registerIpStatus(db, ip, now);
  if (!s.allowed) {
    console.warn("register_ip_blocked", JSON.stringify({ ip: s.ip_masked, day: s.registrations_24h, month: s.registrations_30d, existing: s.has_existing_accounts }));
    throw new AppError("RATE_LIMITED", { reason: "register_ip_limit", user_message: REGISTER_IP_MESSAGE });
  }
}
