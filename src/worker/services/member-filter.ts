import { AppError } from "../lib/http";
import { DAY } from "../lib/time";

/**
 * 会员管理的筛选条件（列表、汇出共用）。只拼接固定的 SQL 片段，所有用户输入都以参数传入。
 * 条件作用在 USER_SELECT 外层（别名 t），可以直接筛选积分、最近活跃等计算列。
 */
export interface MemberFilter {
  where: string;
  params: unknown[];
  order: string;
}

const PROVIDERS = ["google", "line", "discord"];
const VIAS = ["invitation", "open", "email_verified", "bootstrap", "open_registration", "invite_code", "invite_link", "oauth", ...PROVIDERS.map((p) => `oauth_${p}`)];

export const MEMBER_SORTS: Record<string, string> = {
  created: "t.created_at DESC",
  created_asc: "t.created_at ASC",
  active: "t.last_seen_at IS NULL, t.last_seen_at DESC",
  points: "t.points DESC",
  watch: "t.watch_seconds DESC",
  completed: "t.completed_count DESC",
  streak: "t.best_streak DESC",
  fanworks: "t.fanworks_published DESC",
  name: "t.login_name COLLATE NOCASE ASC",
};

const looksLikeIp = (q: string) => /^[0-9a-f:.]+$/i.test(q) && /[.:]/.test(q) && /\d/.test(q);
const esc = (q: string) => q.replace(/[%_\\]/g, (m) => `\\${m}`);

/** 北京时间日期（YYYY-MM-DD）的 0 点，换成 UTC 毫秒 */
function beijingDayStart(d: string): number {
  return Date.parse(`${d}T00:00:00+08:00`);
}

export function buildMemberFilter(query: (k: string) => string | undefined, opts: { full: boolean; now: number }): MemberFilter {
  const conds: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  const bad = (reason: string) => new AppError("VALIDATION_FAILED", { reason });

  const q = (query("q") ?? "").trim().slice(0, 60);
  if (q) {
    const like = p(`%${esc(q)}%`);
    const exact = p(q);
    let c = `t.id = ${exact} OR t.login_name LIKE ${like} ESCAPE '\\' OR t.display_name LIKE ${like} ESCAPE '\\' OR t.email LIKE ${like} ESCAPE '\\'`;
    // 输入 IP（或 IP 开头）可反查用过该 IP 的账号；只开放给可看完整资料的工作人员
    if (opts.full && looksLikeIp(q)) c += ` OR t.id IN (SELECT ui.user_id FROM user_ips ui WHERE ui.ip LIKE ${p(`${esc(q)}%`)} ESCAPE '\\')`;
    conds.push(`(${c})`);
  }

  const status = query("status") ?? "";
  if (status) {
    if (!["active", "suspended", "deleted"].includes(status)) throw bad("invalid_status");
    conds.push(`t.status = ${p(status)}`);
  }

  const via = query("via") ?? "";
  if (via) {
    if (!VIAS.includes(via)) throw bad("invalid_via");
    conds.push(via === "oauth" ? `t.registered_via LIKE 'oauth\\_%' ESCAPE '\\'` : `t.registered_via = ${p(via)}`);
  }

  const email = query("email") ?? "";
  if (email === "verified") conds.push(`t.email IS NOT NULL AND t.email_verified_at IS NOT NULL`);
  else if (email === "none") conds.push(`t.email IS NULL`);
  else if (email) throw bad("invalid_email_filter");

  const provider = query("provider") ?? "";
  if (provider === "any") conds.push(`EXISTS (SELECT 1 FROM oauth_accounts oa WHERE oa.user_id = t.id)`);
  else if (provider === "none") conds.push(`NOT EXISTS (SELECT 1 FROM oauth_accounts oa WHERE oa.user_id = t.id)`);
  else if (PROVIDERS.includes(provider)) conds.push(`EXISTS (SELECT 1 FROM oauth_accounts oa WHERE oa.user_id = t.id AND oa.provider = ${p(provider)})`);
  else if (provider) throw bad("invalid_provider");

  const douyin = query("douyin") ?? "";
  if (douyin === "any") conds.push(`t.douyin_status IS NOT NULL`);
  else if (douyin === "none") conds.push(`t.douyin_status IS NULL`);
  else if (["verified", "pending", "unverified", "rejected"].includes(douyin)) conds.push(`t.douyin_status = ${p(douyin)}`);
  else if (douyin) throw bad("invalid_douyin");

  const role = query("role") ?? "";
  if (role === "member") conds.push(`t.is_staff = 0`);
  else if (role === "staff") conds.push(`t.is_staff = 1`);
  else if (role === "demo") conds.push(`t.is_demo = 1`);
  else if (role) throw bad("invalid_role");

  if (query("muted") === "1") conds.push(`t.muted_until > ${p(opts.now)}`);
  if (query("fanworks") === "1") conds.push(`t.fanworks_published > 0`);
  if (query("noted") === "1") conds.push(`t.admin_note IS NOT NULL AND t.admin_note != ''`);

  const from = query("created_from") ?? "";
  const to = query("created_to") ?? "";
  for (const [d, op] of [[from, ">="], [to, "<"]] as const) {
    if (!d) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(beijingDayStart(d))) throw bad("invalid_date");
    conds.push(`t.created_at ${op} ${p(op === "<" ? beijingDayStart(d) + DAY : beijingDayStart(d))}`);
  }

  const active = query("active") ?? "";
  const days: Record<string, number> = { d1: 1, d7: 7, d30: 30 };
  if (days[active]) conds.push(`t.last_seen_at >= ${p(opts.now - days[active]! * DAY)}`);
  else if (active === "idle30") conds.push(`(t.last_seen_at IS NULL OR t.last_seen_at < ${p(opts.now - 30 * DAY)})`);
  else if (active) throw bad("invalid_active");

  const minPoints = query("min_points");
  if (minPoints) {
    const n = Number(minPoints);
    if (!Number.isInteger(n) || n < 0 || n > 1e9) throw bad("invalid_min_points");
    conds.push(`t.points >= ${p(n)}`);
  }

  const sort = query("sort") ?? "created";
  const order = MEMBER_SORTS[sort];
  if (!order) throw bad("invalid_sort");
  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params, order };
}

/** CSV 单元格：加引号转义；以 = + - @ 开头的内容前面加 '，防止在 Excel 里被当成公式执行 */
export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) || s.startsWith("'") ? `"${s.replace(/"/g, '""')}"` : s;
}
