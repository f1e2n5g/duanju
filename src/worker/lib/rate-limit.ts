import { AppError } from "./http";
import { nowMs } from "./time";

/**
 * 固定窗口限流，状态保存在 D1（跨实例有效，不依赖 Worker 全局变量）。
 * bucket 由调用方组合：账号、会话、IP 前缀等；IP 不作为唯一依据。
 */
export async function rateLimit(db: D1Database, bucket: string, limit: number, windowMs: number, info?: { reason: string; user_message: string }): Promise<void> {
  const now = nowMs();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await db
    .prepare(
      `INSERT INTO rate_limit_counters (bucket, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(bucket, windowStart)
    .first<{ count: number }>();
  if (row && row.count > limit) {
    const retry = Math.ceil((windowStart + windowMs - now) / 1000);
    throw new AppError("RATE_LIMITED", { retry_after_seconds: retry, ...(info ?? {}) }, { "Retry-After": String(retry) });
  }
}

/** 按北京时间自然日计数（零点重置）：窗口起点为当天 00:00（UTC+8） */
export async function dailyRateLimit(db: D1Database, bucket: string, limit: number, info?: { reason: string; user_message: string }): Promise<void> {
  const now = nowMs();
  const offset = 8 * 3600_000;
  const dayStart = Math.floor((now + offset) / 86_400_000) * 86_400_000 - offset;
  const row = await db
    .prepare(
      `INSERT INTO rate_limit_counters (bucket, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(`day:${bucket}`, dayStart)
    .first<{ count: number }>();
  if (row && row.count > limit) {
    const retry = Math.ceil((dayStart + 86_400_000 - now) / 1000);
    throw new AppError("RATE_LIMITED", { retry_after_seconds: retry, ...(info ?? {}) }, { "Retry-After": String(retry) });
  }
}

/**
 * 只保留 IPv4 /24 或 IPv6 /64 前缀，日志与限流不保存完整 IP。
 * IPv6 用 /64（通常对应一台设备或一个家庭）：内地移动网络一个 /48 下有大量用户，按 /48 会误伤。
 */
export function ipPrefix(ip: string | undefined | null): string {
  if (!ip) return "unknown";
  if (ip.includes(":")) {
    const full = expandV6(ip);
    return full ? full.slice(0, 4).join(":") + "::/64" : "unknown";
  }
  const p = ip.split(".");
  return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.0/24` : "unknown";
}

/** 把 IPv6 展开为 8 组（处理 :: 缩写）；无法解析时返回 null */
function expandV6(ip: string): string[] | null {
  const addr = ip.split("%")[0]!;
  const [head, tail] = addr.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  if (addr.includes("::")) {
    const fill = 8 - h.length - t.length;
    if (fill < 0) return null;
    return [...h, ...Array(fill).fill("0"), ...t].map((x) => x.toLowerCase());
  }
  return h.length === 8 ? h.map((x) => x.toLowerCase()) : null;
}
