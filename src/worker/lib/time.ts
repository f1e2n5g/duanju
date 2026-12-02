export const BUSINESS_TZ = "Asia/Shanghai";

export function nowMs(): number {
  return Date.now();
}

export function iso(ms: number | null | undefined): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

/** 按 Asia/Shanghai 计算业务日期 YYYY-MM-DD（服务端时间，不接受客户端日期） */
export function businessDate(ms: number, tz = BUSINESS_TZ): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** 北京时间固定 UTC+8、无夏令时：下一业务日 00:00 对应的 UTC 毫秒 */
export function nextBusinessDayStartUtc(ms: number): number {
  const offset = 8 * 3600_000;
  const local = ms + offset;
  const dayStart = Math.floor(local / 86_400_000) * 86_400_000;
  return dayStart + 86_400_000 - offset;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
