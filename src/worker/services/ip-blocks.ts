import type { Env } from "../env";
import { sendEmail } from "../providers/email";
import { DAY, HOUR } from "../lib/time";

/**
 * IP 自动封锁（主站定时任务每 5 分钟执行，幂等）。
 * 规则（最近 1 小时、该 IP 从未登录成功过、不在白名单、24 小时内未被手动解封）：
 *   - 猜站主 / 超管 / 常见管理员账号失败 ≥ ADMIN_FAIL_LIMIT 次 → 封锁 AUTO_DAYS 天（攻击）。
 *   - 登录失败 ≥ FAIL_LIMIT 次，且像撞库（试了 ≥ SPRAY_NAMES 个不同账号，或不存在的账号失败 ≥ UNKNOWN_LIMIT 次）→ 封锁 SPRAY_DAYS 天。
 *   只是同一个账号反复输错密码（会员忘记密码）不封 IP：单账号限流 + 登录页引导重设密码即可。
 * 有效封锁同步到 Cloudflare 账户 IP 清单（拦在 Worker 之前）；广州主机通过内部接口拉取同步到防火墙。
 */
export const FAIL_LIMIT = 10;
export const ADMIN_FAIL_LIMIT = 5;
export const AUTO_DAYS = 30;
export const SPRAY_NAMES = 5;
export const UNKNOWN_LIMIT = 8;
export const SPRAY_DAYS = 3;
const ADMIN_NAMES = ["admin", "administrator", "root", "owner", "superadmin", "sysadmin", "manager", "webmaster", "wkkw"];
const SYNC_STATE_KEY = "ops/ip-blocks/sync.json";

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** 校验并规范化单个 IP（IPv4 或 IPv6），不合法返回 null */
export function normalizeIp(input: string): string | null {
  const ip = input.trim().toLowerCase();
  if (IPV4.test(ip)) return ip;
  if (ip.length <= 39 && /^[0-9a-f:]+$/.test(ip) && ip.includes(":") && (ip.match(/::/g)?.length ?? 0) <= 1) {
    const groups = expandV6(ip);
    if (groups) return ip;
  }
  return null;
}

function expandV6(ip: string): string[] | null {
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : null;
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups;
}

/** Cloudflare IP 清单的 IPv6 只接受 /64 以上网段：单个 IPv6 换算成所在 /64 */
export function listEntry(ip: string): string {
  if (!ip.includes(":")) return ip;
  const g = expandV6(ip)!;
  return `${g.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":")}::/64`;
}

const ACTIVE = `released_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)`;

export async function activeBlockIps(db: D1Database, now: number): Promise<string[]> {
  const rows = await db.prepare(`SELECT ip FROM ip_blocks WHERE ${ACTIVE} AND ip NOT IN (SELECT ip FROM ip_allowlist) ORDER BY ip`).bind(now).all<{ ip: string }>();
  return rows.results.map((r) => r.ip);
}

/** 找出符合门槛的可疑 IP（未封锁、未白名单、从未成功登录） */
export async function findSuspects(db: D1Database, now: number, windowMs = HOUR) {
  const rows = await db.prepare(`
    WITH admins AS (
      SELECT sm.user_id FROM staff_memberships sm JOIN role_assignments ra ON ra.membership_id = sm.id
      WHERE ra.role_key IN ('owner','superadmin') AND ra.revoked_at IS NULL
    ), f AS (
      SELECT le.ip, lower(coalesce(le.login_input,'')) AS name, CASE WHEN le.failure_reason = 'unknown_account' THEN 1 ELSE 0 END AS unk,
        CASE WHEN le.user_id IN (SELECT user_id FROM admins) OR lower(coalesce(le.login_input,'')) IN (SELECT value FROM json_each(?3)) THEN 1 ELSE 0 END AS adm
      FROM login_events le WHERE le.event = 'login_failed' AND le.created_at > ?2
    )
    SELECT ip, COUNT(*) AS failures, SUM(adm) AS admin_failures, COUNT(DISTINCT name) AS names, SUM(unk) AS unknown_failures FROM f
    WHERE ip NOT IN (SELECT ip FROM ip_allowlist)
      AND ip NOT IN (SELECT ip FROM ip_blocks WHERE ${ACTIVE} OR released_at > ?1 - ${DAY})
      AND NOT EXISTS (SELECT 1 FROM user_ips ui WHERE ui.ip = f.ip)
      AND NOT EXISTS (SELECT 1 FROM login_events s WHERE s.ip = f.ip AND s.event = 'login_success')
    GROUP BY ip
    HAVING (COUNT(*) >= ?4 AND (COUNT(DISTINCT name) >= ?6 OR SUM(unk) >= ?7)) OR SUM(adm) >= ?5
    ORDER BY failures DESC LIMIT 50`)
    .bind(now, now - windowMs, JSON.stringify(ADMIN_NAMES), FAIL_LIMIT, ADMIN_FAIL_LIMIT, SPRAY_NAMES, UNKNOWN_LIMIT)
    .all<{ ip: string; failures: number; admin_failures: number; names: number; unknown_failures: number }>();
  return rows.results;
}

/** 新增自动封锁；同一 IP 已过期 / 已解封的旧记录会被覆盖 */
async function blockSuspects(db: D1Database, now: number) {
  const suspects = await findSuspects(db, now);
  if (!suspects.length) return [];
  await db.batch(suspects.map((s) => db.prepare(`
    INSERT INTO ip_blocks (ip, source, reason, failures, admin_failures, created_at, expires_at)
    VALUES (?1, 'auto', ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(ip) DO UPDATE SET source = 'auto', reason = excluded.reason, failures = excluded.failures,
      admin_failures = excluded.admin_failures, created_by = NULL, created_at = excluded.created_at, expires_at = excluded.expires_at,
      released_at = NULL, released_by = NULL, release_reason = NULL, notified_at = NULL`)
    .bind(s.ip, s.admin_failures >= ADMIN_FAIL_LIMIT ? `1 小时内猜管理员账号失败 ${s.admin_failures} 次` : `1 小时内登录失败 ${s.failures} 次（试了 ${s.names} 个账号）`,
      s.failures, s.admin_failures, now, now + (s.admin_failures >= ADMIN_FAIL_LIMIT ? AUTO_DAYS : SPRAY_DAYS) * DAY)));
  return suspects;
}

interface CfItem { id: string; ip?: string; comment?: string }

async function cf(env: Env, method: string, path: string, body?: unknown) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/rules/lists/${env.CF_BLOCKLIST_ID}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.CF_LISTS_API_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null) as { success?: boolean; result?: unknown; result_info?: { cursors?: { after?: string } }; errors?: { code: number; message: string }[] } | null;
  if (!res.ok || !json?.success) throw new Error(`cloudflare ${method} ${path.split("?")[0]} ${res.status} ${json?.errors?.map((e) => e.code).join(",") ?? ""}`);
  return json;
}

/** 把 Cloudflare 清单对齐到数据库：补上缺的，移除本系统管理且已失效的（站主在 Cloudflare 后台直接加的不动） */
export async function syncCloudflare(env: Env, now: number) {
  if (!env.CF_LISTS_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_BLOCKLIST_ID) return { skipped: true, added: 0, removed: 0 };
  const db = env.DB;
  const active = await activeBlockIps(db, now);
  const desired = new Map(active.map((ip) => [listEntry(ip), ip]));
  const managed = new Set((await db.prepare(`SELECT ip FROM ip_blocks UNION SELECT ip FROM ip_allowlist`).all<{ ip: string }>()).results.map((r) => listEntry(r.ip)));
  const current: CfItem[] = [];
  let cursor = "";
  for (let i = 0; i < 20; i++) {
    const page = await cf(env, "GET", `/items?per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    current.push(...(page.result as CfItem[]));
    cursor = page.result_info?.cursors?.after ?? "";
    if (!cursor) break;
  }
  const have = new Set(current.map((x) => x.ip));
  const add = [...desired.entries()].filter(([entry]) => !have.has(entry)).map(([entry, ip]) => ({ ip: entry, comment: `wkkw auto-sync ${ip}`.slice(0, 500) }));
  const remove = current.filter((x) => x.ip && !desired.has(x.ip) && managed.has(x.ip)).map((x) => ({ id: x.id }));
  if (add.length) await cf(env, "POST", "/items", add);
  if (remove.length) await cf(env, "DELETE", "/items", { items: remove });
  return { skipped: false, added: add.length, removed: remove.length };
}

async function notifyOwners(env: Env, now: number) {
  const pending = await env.DB.prepare(`SELECT ip, reason, failures, admin_failures, expires_at FROM ip_blocks WHERE source = 'auto' AND notified_at IS NULL AND ${ACTIVE} ORDER BY created_at LIMIT 50`).bind(now).all<{ ip: string; reason: string; expires_at: number }>();
  if (!pending.results.length) return 0;
  const owners = await env.DB.prepare(`
    SELECT DISTINCT u.email FROM users u JOIN staff_memberships sm ON sm.user_id = u.id JOIN role_assignments ra ON ra.membership_id = sm.id
    WHERE ra.role_key = 'owner' AND ra.revoked_at IS NULL AND sm.status = 'active' AND u.email IS NOT NULL AND u.email_verified_at IS NOT NULL`).all<{ email: string }>();
  const fmt = (ms: number) => new Date(ms).toLocaleString("zh-CN", { timeZone: env.APP_TIMEZONE || "Asia/Shanghai", hour12: false });
  const link = new URL("/admin/ip-blocks", env.PUBLIC_SITE_ORIGIN).href;
  const lines = pending.results.map((b) => `${b.ip}：${b.reason}，封锁至 ${fmt(b.expires_at)}`);
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
  for (const o of owners.results) {
    await sendEmail(env, o.email, `已自动封锁 ${lines.length} 个可疑 IP`, `${lines.join("\n")}\n\n查看或解封：${link}`,
      `<p>主站已自动封锁以下 IP：</p><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul><p><a href="${link}">查看或解封</a></p>`);
  }
  await env.DB.batch(pending.results.map((b) => env.DB.prepare(`UPDATE ip_blocks SET notified_at = ?2 WHERE ip = ?1`).bind(b.ip, now)));
  return lines.length;
}

export interface SyncState { at: number; ok: boolean; error?: string; added: number; removed: number; active: number }

export async function readSyncState(env: Env): Promise<SyncState | null> {
  const o = await env.UPLOAD_BUCKET.get(SYNC_STATE_KEY);
  return o ? (await o.json()) as SyncState : null;
}

/** 只同步（后台手动操作后调用） */
export async function syncAndRecord(env: Env, now: number) {
  const active = (await activeBlockIps(env.DB, now)).length;
  let state: SyncState;
  try {
    const r = await syncCloudflare(env, now);
    state = r.skipped ? { at: now, ok: false, error: "未配置 Cloudflare 清单权杖", added: 0, removed: 0, active } : { at: now, ok: true, added: r.added, removed: r.removed, active };
  } catch (e) {
    state = { at: now, ok: false, error: String((e as Error).message).slice(0, 200), added: 0, removed: 0, active };
  }
  await env.UPLOAD_BUCKET.put(SYNC_STATE_KEY, JSON.stringify(state));
  return state;
}

/** 定时任务入口 */
export async function runIpBlockJob(env: Env, now: number) {
  const blocked = await blockSuspects(env.DB, now);
  const state = await syncAndRecord(env, now);
  let notified = 0;
  try {
    notified = await notifyOwners(env, now);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", job: "ip_block_notify", message: String((e as Error)?.message ?? e).slice(0, 200) }));
  }
  return { ip_blocked: blocked.length, ip_block_active: state.active, ip_cf_added: state.added, ip_cf_removed: state.removed, ip_cf_ok: state.ok ? 1 : 0, ip_notified: notified };
}
