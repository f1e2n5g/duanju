import { holdsStaffBadge, staffBadge } from "../services/staff-badge";
import { Hono } from "hono";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { decide, requirePermission } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { DAY, businessDate, iso, nowMs } from "../lib/time";
import { buildMemberFilter, csvCell } from "../services/member-filter";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { maskEmail } from "../providers/email";
import { purgeUserAvatars } from "./avatars";
import { avatarUrl } from "../../shared/avatars";

/**
 * 会员管理（后台）：查询会员资料、积分与观看数据；停用/启用；人工调整积分；注销（删除）会员。
 * - 工作人员账号不在这里处理（到“工作人员”页面），避免绕过角色管理。
 * - 注销 = 删除个人资料并匿名化：登录名、邮箱、密码、追剧与观看进度被清除，账号无法再登录；
 *   积分流水与审计记录按规定只追加不删除，因此保留（只剩匿名的会员编号）。
 */
export const adminUserRoutes = new Hono<AppBindings>();

const fullData = (a: Actor) => {
  const d = decide(a, "user.read");
  return d.allowed && d.mode === "all";
};

interface UserRow {
  id: string;
  login_name: string;
  display_name: string | null;
  email: string | null;
  email_verified_at: number | null;
  status: string;
  registered_via: string;
  is_demo: number;
  muted_until: number | null;
  created_at: number;
  last_seen_at: number | null;
  points: number;
  watch_seconds: number;
  completed_count: number;
  best_streak: number;
  is_staff: number;
  last_ip: string | null;
  admin_note: string | null;
  providers: string | null;
  douyin_status: string | null;
  fanworks_published: number;
}

const STATUS_LABEL: Record<string, string> = { active: "正常", suspended: "已停用", deleted: "已注销" };
const VIA_LABEL: Record<string, string> = { invitation: "邀请", open: "开放注册", email_verified: "邮箱注册", bootstrap: "站主初始化", open_registration: "开放注册", invite_code: "邀请码", invite_link: "邀请链接", oauth_google: "Google", oauth_line: "LINE", oauth_discord: "Discord" };
const DOUYIN_LABEL: Record<string, string> = { verified: "已认证", pending: "待审核", unverified: "未申请", rejected: "未通过" };

const USER_SELECT = `
  SELECT u.id, u.login_name, pi.display_name, u.email, u.email_verified_at, u.status, u.registered_via, u.is_demo, u.muted_until, u.created_at,
         (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen_at,
         COALESCE((SELECT pa.balance FROM points_accounts pa WHERE pa.user_id = u.id), 0) AS points,
         COALESCE((SELECT ws.watch_seconds FROM watch_stats ws WHERE ws.user_id = u.id), 0) AS watch_seconds,
         COALESCE((SELECT ws.completed_count FROM watch_stats ws WHERE ws.user_id = u.id), 0) AS completed_count,
         COALESCE((SELECT MAX(ci.streak_days) FROM check_ins ci WHERE ci.user_id = u.id), 0) AS best_streak,
         EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active') AS is_staff,
         (SELECT ui.ip FROM user_ips ui WHERE ui.user_id = u.id ORDER BY ui.last_seen_at DESC LIMIT 1) AS last_ip,
         u.admin_note,
         (SELECT group_concat(oa.provider) FROM oauth_accounts oa WHERE oa.user_id = u.id) AS providers,
         (SELECT sl.status FROM social_links sl WHERE sl.user_id = u.id AND sl.platform = 'douyin') AS douyin_status,
         (SELECT COUNT(*) FROM contents ct WHERE ct.created_by = u.id AND ct.kind = 'fan_work' AND ct.publication_status = 'published') AS fanworks_published
  FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id`;

function view(r: UserRow, full: boolean) {
  return {
    id: r.id,
    login_name: r.login_name,
    display_name: r.display_name,
    email: r.email ? (full ? r.email : maskEmail(r.email)) : null,
    email_verified: !!r.email_verified_at,
    status: r.status,
    registered_via: r.registered_via,
    is_demo: r.is_demo === 1,
    is_staff: r.is_staff === 1,
    muted_until: iso(r.muted_until),
    created_at: iso(r.created_at),
    last_seen_at: iso(r.last_seen_at),
    points: r.points,
    watch_minutes: Math.floor(r.watch_seconds / 60),
    completed_count: r.completed_count,
    best_streak: r.best_streak,
    // IP 属于个人资料：只有可查看完整会员资料的工作人员能看到
    last_ip: full ? r.last_ip : null,
    providers: (r.providers ?? "").split(",").filter(Boolean),
    douyin_status: r.douyin_status,
    fanworks_published: r.fanworks_published,
    admin_note: full ? r.admin_note : null,
  };
}

const likePrefix = (q: string) => `${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;

// ── 列表与搜索（筛选条件见 services/member-filter.ts） ─────────────────
adminUserRoutes.get("/users", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all", "summary", "readonly"] });
  const full = fullData(actor);
  const f = buildMemberFilter((k) => c.req.query(k), { full, now: nowMs() });
  const page = Math.max(1, Math.min(1000, Number(c.req.query("page") ?? 1) || 1));
  const size = [20, 50, 100].includes(Number(c.req.query("page_size"))) ? Number(c.req.query("page_size")) : 50;
  const db = c.env.DB;
  const [rows, total] = await db.batch([
    db.prepare(`SELECT * FROM (${USER_SELECT}) t ${f.where} ORDER BY ${f.order}, t.id LIMIT ${size} OFFSET ${(page - 1) * size}`).bind(...f.params),
    db.prepare(`SELECT COUNT(*) AS n FROM (${USER_SELECT}) t ${f.where}`).bind(...f.params),
  ]);
  return ok(c, {
    items: (rows!.results as unknown as UserRow[]).map((r) => view(r, full)),
    total: (total!.results[0] as { n: number }).n,
    page,
    page_size: size,
  });
});

// ── 统计 ──────────────────────────────────────────────────────
adminUserRoutes.get("/users/stats", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all", "summary", "readonly"] });
  const db = c.env.DB;
  const now = nowMs();
  const today0 = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
  const since30 = today0 - 29 * DAY;
  const [overview, via, providers, daily, douyin] = await db.batch([
    db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(u.status = 'active') AS active, SUM(u.status = 'suspended') AS suspended, SUM(u.status = 'deleted') AS deleted,
              SUM(u.created_at >= ?1) AS new_today, SUM(u.created_at >= ?2) AS new_7d, SUM(u.created_at >= ?3) AS new_30d,
              SUM(u.email IS NOT NULL AND u.email_verified_at IS NOT NULL) AS email_verified,
              SUM(EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status = 'active')) AS staff,
              SUM(u.muted_until > ?4) AS muted,
              SUM(EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.last_seen_at >= ?4 - 86400000)) AS active_1d,
              SUM(EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.last_seen_at >= ?4 - 7 * 86400000)) AS active_7d,
              SUM(EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.last_seen_at >= ?4 - 30 * 86400000)) AS active_30d,
              SUM(EXISTS (SELECT 1 FROM contents ct WHERE ct.created_by = u.id AND ct.kind = 'fan_work' AND ct.publication_status = 'published')) AS creators,
              COALESCE((SELECT SUM(balance) FROM points_accounts), 0) AS points_total
       FROM users u`,
    ).bind(today0, today0 - 6 * DAY, since30, now),
    db.prepare(`SELECT registered_via AS key, COUNT(*) AS n FROM users WHERE status != 'deleted' GROUP BY registered_via ORDER BY n DESC`),
    db.prepare(`SELECT provider AS key, COUNT(*) AS n FROM oauth_accounts GROUP BY provider ORDER BY n DESC`),
    // 每日新注册（北京时间），最近 30 天
    db.prepare(`SELECT date((created_at + 8 * 3600000) / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM users WHERE created_at >= ?1 GROUP BY day ORDER BY day`).bind(since30),
    db.prepare(`SELECT status AS key, COUNT(*) AS n FROM social_links WHERE platform = 'douyin' GROUP BY status`),
  ]);
  const days: Array<{ day: string; n: number }> = [];
  const got = new Map((daily!.results as Array<{ day: string; n: number }>).map((r) => [r.day, r.n]));
  for (let i = 0; i < 30; i++) {
    const d = businessDate(since30 + i * DAY);
    days.push({ day: d, n: got.get(d) ?? 0 });
  }
  return ok(c, {
    overview: overview!.results[0],
    by_registration: via!.results,
    by_provider: providers!.results,
    douyin: douyin!.results,
    daily_new_30d: days,
  });
});

// ── 汇出 CSV（完整资料：需「会员管理：完整资料」权限 + 5 分钟内重新验证；写入审计） ──────
const EXPORT_MAX = 20000;
adminUserRoutes.get("/users/export", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all"] });
  requireRecentAuth(actor);
  const db = c.env.DB;
  const now = nowMs();
  const f = buildMemberFilter((k) => c.req.query(k), { full: true, now });
  const rows = (await db.prepare(`SELECT * FROM (${USER_SELECT}) t ${f.where} ORDER BY ${f.order}, t.id LIMIT ${EXPORT_MAX}`).bind(...f.params).all<UserRow>()).results;
  const t = (ms: number | null) => (ms ? new Date(ms + 8 * 3600_000).toISOString().replace("T", " ").slice(0, 19) : "");
  const head = ["会员编号", "登录名", "昵称", "邮箱", "邮箱已验证", "状态", "注册方式", "第三方登录", "抖音认证", "工作人员", "注册时间(北京)", "最近活跃(北京)", "积分", "观看分钟", "看完集数", "最长连签", "公开二创", "禁言至(北京)", "备注"];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.id, r.login_name, r.display_name, r.email, r.email_verified_at ? "是" : "否", STATUS_LABEL[r.status] ?? r.status, VIA_LABEL[r.registered_via] ?? r.registered_via,
        (r.providers ?? "").split(",").filter(Boolean).join(" "), r.douyin_status ? DOUYIN_LABEL[r.douyin_status] ?? r.douyin_status : "", r.is_staff ? "是" : "",
        t(r.created_at), t(r.last_seen_at), r.points, Math.floor(r.watch_seconds / 60), r.completed_count, r.best_streak, r.fanworks_published, t(r.muted_until && r.muted_until > now ? r.muted_until : null), r.admin_note,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  await auditStmt(db, { actor, action: "user.exported", targetType: "user", targetId: "*", after: { rows: rows.length, filters: Object.fromEntries(new URL(c.req.url).searchParams) }, requestId: c.get("requestId"), at: now }).run();
  const name = `members-${businessDate(now)}.csv`;
  // UTF-8 BOM：Excel 直接打开不会乱码
  return new Response(`﻿${lines.join("\r\n")}\r\n`, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store", "X-Export-Rows": String(rows.length) },
  });
});

// ── 批量操作：停用 / 恢复 / 发放或扣除积分（跳过工作人员与已注销账号） ────────────
const BulkBody = z
  .object({
    ids: z.array(z.string().min(4).max(64)).min(1).max(200),
    action: z.enum(["suspend", "activate", "points"]),
    delta: z.number().int().min(-100000).max(100000).optional(),
    reason: z.string().trim().min(1, "请填写原因").max(200),
  })
  .strict();
adminUserRoutes.post("/users/bulk", async (c) => {
  const actor = requireStaff(c);
  const body = await parseJson(c, BulkBody);
  if (body.action === "points") {
    requirePermission(actor, "points.adjust.approve", { modes: ["all"] });
    requireRecentAuth(actor);
    if (!body.delta) throw new AppError("VALIDATION_FAILED", [{ path: "delta", message: "调整数量不能为 0", code: "too_small" }]);
  } else requirePermission(actor, "user.suspend", { modes: ["all"] });
  const db = c.env.DB;
  const ids = [...new Set(body.ids)];
  const ph = ids.map((_, i) => `?${i + 1}`).join(",");
  const targets = (
    await db
      .prepare(
        `SELECT u.id, u.status, COALESCE(pa.balance, 0) AS balance, EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status != 'removed') AS is_staff
         FROM users u LEFT JOIN points_accounts pa ON pa.user_id = u.id WHERE u.id IN (${ph})`,
      )
      .bind(...ids)
      .all<{ id: string; status: string; balance: number; is_staff: number }>()
  ).results;
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [];
  const done: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = ids.filter((id) => !targets.some((t) => t.id === id)).map((id) => ({ id, reason: "not_found" }));
  for (const t of targets) {
    if (t.is_staff) { skipped.push({ id: t.id, reason: "staff" }); continue; }
    if (t.status === "deleted") { skipped.push({ id: t.id, reason: "deleted" }); continue; }
    if (body.action === "suspend" || body.action === "activate") {
      const next = body.action === "suspend" ? "suspended" : "active";
      if (t.status === next) { skipped.push({ id: t.id, reason: "unchanged" }); continue; }
      stmts.push(db.prepare(`UPDATE users SET status = ?2, auth_version = auth_version + ?3, version = version + 1, updated_at = ?4 WHERE id = ?1`).bind(t.id, next, next === "suspended" ? 1 : 0, now));
      if (next === "suspended") stmts.push(db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'user_suspended' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(t.id, now));
      stmts.push(auditStmt(db, { actor, action: next === "suspended" ? "user.suspended" : "user.reactivated", targetType: "user", targetId: t.id, before: { status: t.status }, after: { status: next, bulk: true }, reason: body.reason, requestId: c.get("requestId"), at: now }));
    } else {
      if (t.balance + body.delta! < 0) { skipped.push({ id: t.id, reason: "insufficient_points" }); continue; }
      const ledgerId = newId("pl");
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, status, updated_at) VALUES (?1, 0, 'active', ?2)`).bind(t.id, now),
        db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, actor_id, reason, created_at) VALUES (?1, ?2, ?3, 'adjustment', ?4, ?5, ?6, ?7)`).bind(ledgerId, t.id, body.delta, `admin-adjust:${ledgerId}`, actor.userId, body.reason, now),
        auditStmt(db, { actor, action: "points.adjusted", targetType: "user", targetId: t.id, before: { balance: t.balance }, after: { balance: t.balance + body.delta!, delta: body.delta, bulk: true }, reason: body.reason, requestId: c.get("requestId"), at: now }),
      );
    }
    done.push(t.id);
  }
  if (stmts.length) await runBatch(db, stmts);
  return ok(c, { action: body.action, done: done.length, skipped });
});

// ── 内部备注（会员看不到） ─────────────────────────────────────────
const NoteBody = z.object({ note: z.string().max(500) }).strict();
adminUserRoutes.put("/users/:id/note", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all"] });
  const body = await parseJson(c, NoteBody);
  const db = c.env.DB;
  const id = c.req.param("id");
  const note = body.note.trim() || null;
  const now = nowMs();
  const r = await db.prepare(`UPDATE users SET admin_note = ?2, updated_at = ?3 WHERE id = ?1`).bind(id, note, now).run();
  if (r.meta.changes !== 1) throw new AppError("RESOURCE_NOT_FOUND");
  await auditStmt(db, { actor, action: "user.note_updated", targetType: "user", targetId: id, after: { note_length: note?.length ?? 0 }, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { id, note });
});

// ── 强制退出所有设备 ─────────────────────────────────────────────
adminUserRoutes.post("/users/:id/sessions/revoke", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.suspend", { modes: ["all"] });
  const db = c.env.DB;
  const t = await loadTarget(db, c.req.param("id"), { actor, allowStaff: true });
  const now = nowMs();
  const [r] = await runBatch(db, [
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'admin_revoked' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(t.id, now),
    auditStmt(db, { actor, action: "user.sessions_revoked", targetType: "user", targetId: t.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { user_id: t.id, revoked: r!.meta.changes });
});

// ── 会员详情 ───────────────────────────────────────────────────
adminUserRoutes.get("/users/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all", "summary", "readonly"] });
  const db = c.env.DB;
  const id = c.req.param("id");
  const u = await db.prepare(`${USER_SELECT} WHERE u.id = ?1`).bind(id).first<UserRow>();
  if (!u) throw new AppError("RESOURCE_NOT_FOUND");
  const [ledger, counts, follows, oauth, douyin] = await db.batch([
    db.prepare(`SELECT id, delta, event_type, reason, created_at FROM points_ledger WHERE user_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 30`).bind(id),
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM check_ins WHERE user_id = ?1) AS checkins,
              (SELECT COUNT(*) FROM comments WHERE user_id = ?1) AS comments,
              (SELECT COUNT(*) FROM contents WHERE created_by = ?1 AND kind = 'fan_work') AS submissions,
              (SELECT COUNT(*) FROM contents WHERE created_by = ?1 AND kind = 'fan_work' AND publication_status = 'published') AS published_submissions,
              (SELECT COUNT(*) FROM likes WHERE user_id = ?1) AS likes,
              (SELECT COUNT(*) FROM sessions WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2) AS active_sessions`,
    ).bind(id, nowMs()),
    db.prepare(`SELECT s.title FROM series_follows f JOIN series s ON s.id = f.series_id WHERE f.user_id = ?1 ORDER BY f.created_at DESC LIMIT 20`).bind(id),
    db.prepare(`SELECT provider, display_name, created_at, last_login_at FROM oauth_accounts WHERE user_id = ?1 ORDER BY created_at`).bind(id),
    db.prepare(`SELECT sl.url, sl.handle, sl.status, pi.id AS identity_id FROM social_links sl JOIN users u ON u.id = sl.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE sl.user_id = ?1 AND sl.platform = 'douyin'`).bind(id),
  ]);
  const LABEL: Record<string, string> = { checkin_base: "签到", checkin_streak_bonus: "连续签到奖励", redemption: "兑换", adjustment: "人工调整", reversal: "冲正", kpi_reward: "二创数据奖励", fanwork_reward: "发布二创", activity_reward: "活动奖励" };
  const full = fullData(actor);
  let ipData: { ips: unknown[]; login_events: unknown[]; sessions: unknown[] } | null = null;
  if (full) {
    const [ips, events, sessions] = await db.batch([
      db.prepare(
        `SELECT ui.ip, ui.country, ui.city, ui.as_org, ui.first_seen_at, ui.last_seen_at, ui.hits,
                (SELECT COUNT(DISTINCT o.user_id) FROM user_ips o WHERE o.ip = ui.ip AND o.user_id != ui.user_id) AS other_accounts
         FROM user_ips ui WHERE ui.user_id = ?1 ORDER BY ui.last_seen_at DESC LIMIT 50`,
      ).bind(id),
      db.prepare(`SELECT ${EVENT_COLS} FROM login_events le WHERE le.user_id = ?1 ORDER BY le.created_at DESC, le.id DESC LIMIT 50`).bind(id),
      db.prepare(
        `SELECT id, device_summary, created_ip, last_ip, created_at, last_seen_at, expires_at FROM sessions
         WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2 ORDER BY last_seen_at DESC LIMIT 20`,
      ).bind(id, nowMs()),
    ]);
    ipData = {
      ips: (ips!.results as Array<Record<string, unknown> & { first_seen_at: number; last_seen_at: number }>).map((r) => ({ ...r, first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at) })),
      login_events: (events!.results as unknown as EventRow[]).map(eventView),
      sessions: (sessions!.results as Array<Record<string, unknown> & { created_at: number; last_seen_at: number; expires_at: number }>).map((s) => ({ ...s, created_at: iso(s.created_at), last_seen_at: iso(s.last_seen_at), expires_at: iso(s.expires_at) })),
    };
  }
  return ok(c, {
    ip_records: ipData,
    user: view(u, full),
    stats: counts!.results[0],
    following: (follows!.results as Array<{ title: string }>).map((f) => f.title),
    oauth_accounts: (oauth!.results as Array<{ provider: string; display_name: string; created_at: number; last_login_at: number | null }>).map((o) => ({ ...o, created_at: iso(o.created_at), last_login_at: iso(o.last_login_at) })),
    douyin: (douyin!.results[0] as { url: string; handle: string; status: string; identity_id: string | null } | undefined) ?? null,
    ...(await (async () => {
      const r = await db.prepare(`SELECT u.default_identity_id AS v, pi.avatar_asset_id AS a FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id = ?1`).bind(id).first<{ v: string | null; a: string | null }>();
      return { identity_id: r?.v ?? null, avatar_url: avatarUrl(r?.a), avatar_kind: !r?.a ? "default" : r.a.startsWith("tpl:") ? "template" : "upload" };
    })()),
    points_ledger: (ledger!.results as Array<{ id: string; delta: number; event_type: string; reason: string | null; created_at: number }>).map((l) => ({ ...l, label: LABEL[l.event_type] ?? l.event_type, created_at: iso(l.created_at) })),
  });
});

// ── 登录记录（全站）：按 IP / 账号 / 类型筛选 ────────────────────────
const EVENT_COLS = `le.id, le.user_id, le.login_input, le.event, le.failure_reason, le.ip, le.country, le.city, le.asn, le.as_org, le.user_agent, le.device_summary, le.created_at`;
interface EventRow {
  id: string; user_id: string | null; login_input: string | null; event: string; failure_reason: string | null; ip: string; country: string | null; city: string | null;
  asn: number | null; as_org: string | null; user_agent: string; device_summary: string; created_at: number; login_name?: string | null;
}
const eventView = (r: EventRow) => ({ ...r, created_at: iso(r.created_at) });
const EVENT_TYPES = ["login_success", "login_failed", "register", "password_reset", "ip_change"];

adminUserRoutes.get("/login-events", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.read", { modes: ["all"] });
  const ip = (c.req.query("ip") ?? "").trim().slice(0, 64);
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const event = c.req.query("event") ?? "";
  if (event && !EVENT_TYPES.includes(event)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_event" });
  const page = Math.max(1, Math.min(200, Number(c.req.query("page") ?? 1) || 1));
  const size = 100;
  const ipLike = ip ? likePrefix(ip) : "";
  const qLike = q ? `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : "";
  const where = `WHERE (?1 = '' OR le.ip LIKE ?1 ESCAPE '\\')
                   AND (?2 = '' OR le.user_id = ?3 OR u.login_name LIKE ?2 ESCAPE '\\' OR le.login_input LIKE ?2 ESCAPE '\\')
                   AND (?4 = '' OR le.event = ?4)`;
  const db = c.env.DB;
  const since = nowMs() - 24 * 3600_000;
  const [rows, total, topIps, accounts] = await db.batch([
    db.prepare(`SELECT ${EVENT_COLS}, u.login_name FROM login_events le LEFT JOIN users u ON u.id = le.user_id ${where} ORDER BY le.created_at DESC, le.id DESC LIMIT ${size} OFFSET ?5`).bind(ipLike, qLike, q, event, (page - 1) * size),
    db.prepare(`SELECT COUNT(*) AS n FROM login_events le LEFT JOIN users u ON u.id = le.user_id ${where}`).bind(ipLike, qLike, q, event),
    // 最近 24 小时失败登录最多的 IP：用来发现撞库 / 暴力破解
    db.prepare(
      `SELECT ip, MAX(country) AS country, MAX(as_org) AS as_org, COUNT(*) AS failures, COUNT(DISTINCT COALESCE(user_id, login_input)) AS targets, MAX(created_at) AS last_at
       FROM login_events WHERE event = 'login_failed' AND created_at > ?1 GROUP BY ip ORDER BY failures DESC LIMIT 10`,
    ).bind(since),
    // 指定 IP 时：列出用过该 IP 的账号
    db.prepare(
      `SELECT ui.user_id, u.login_name, u.status, ui.ip, ui.first_seen_at, ui.last_seen_at, ui.hits
       FROM user_ips ui JOIN users u ON u.id = ui.user_id WHERE ?1 != '' AND ui.ip LIKE ?1 ESCAPE '\\' ORDER BY ui.last_seen_at DESC LIMIT 100`,
    ).bind(ipLike),
  ]);
  return ok(c, {
    items: (rows!.results as unknown as EventRow[]).map(eventView),
    total: (total!.results[0] as { n: number }).n,
    page,
    page_size: size,
    top_failed_ips_24h: (topIps!.results as Array<Record<string, unknown> & { last_at: number }>).map((r) => ({ ...r, last_at: iso(r.last_at) })),
    ip_accounts: (accounts!.results as Array<Record<string, unknown> & { first_seen_at: number; last_seen_at: number }>).map((r) => ({ ...r, first_seen_at: iso(r.first_seen_at), last_seen_at: iso(r.last_seen_at) })),
  });
});

/**
 * 读取操作对象。
 * 默认只允许普通会员（注销仍须先移除工作人员身份）；
 * allowStaff=true 时也可以操作工作人员账号，但不能操作自己，
 * 站主只有站主能操作，超管只有站主 / 超管能操作；ownerProtected=true 时站主一律不可操作（如停用账号）。
 */
async function loadTarget(db: D1Database, id: string, opts: { actor?: Actor & { staff: NonNullable<Actor["staff"]> }; allowStaff?: boolean; ownerProtected?: boolean; ownerSelf?: boolean } = {}) {
  const t = await db
    .prepare(
      `SELECT u.id, u.login_name, u.status, u.version,
              EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = u.id AND sm.status != 'removed') AS is_staff,
              (SELECT group_concat(DISTINCT ra.role_key) FROM role_assignments ra JOIN staff_memberships sm ON sm.id = ra.membership_id
                WHERE sm.user_id = u.id AND sm.status != 'removed' AND ra.revoked_at IS NULL) AS roles
       FROM users u WHERE u.id = ?1`,
    )
    .bind(id)
    .first<{ id: string; login_name: string; status: string; version: number; is_staff: number; roles: string | null }>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  if (t.is_staff === 1) {
    if (!opts.allowStaff || !opts.actor) throw new AppError("PERMISSION_DENIED", { reason: "target_is_staff" });
    const actorIsOwner = opts.actor.staff.roles.some((r) => (r.roleKey as string) === "owner");
    // 站主可以调整自己的积分（ownerSelf），其他人和其他操作仍不能对自己执行
    if (t.id === opts.actor.userId && !(opts.ownerSelf && actorIsOwner)) throw new AppError("PERMISSION_DENIED", { reason: "self", user_message: "不能对自己的账号执行这个操作" });
    const targetRoles = (t.roles ?? "").split(",");
    const actorRoles = opts.actor.staff.roles.map((r) => r.roleKey as string);
    if (targetRoles.includes("owner") && (opts.ownerProtected || !actorRoles.includes("owner"))) throw new AppError("PERMISSION_DENIED", { reason: "target_is_owner", user_message: "站主账号不能被停用；调整积分、退出设备也只有站主可以操作" });
    if (targetRoles.includes("superadmin") && !actorRoles.some((r) => r === "owner" || r === "superadmin")) throw new AppError("PERMISSION_DENIED", { reason: "target_is_superadmin", user_message: "超管账号只有站主或超管可以操作" });
  }
  return t;
}

// ── 停用 / 启用 ────────────────────────────────────────────────
const StatusBody = z.object({ status: z.enum(["active", "suspended"]), reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();
adminUserRoutes.post("/users/:id/status", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.suspend", { modes: ["all"] });
  const body = await parseJson(c, StatusBody);
  const db = c.env.DB;
  const t = await loadTarget(db, c.req.param("id"), { actor, allowStaff: true, ownerProtected: true });
  if (t.status === "deleted") throw new AppError("INVALID_STATE_TRANSITION", { reason: "user_deleted" });
  if (t.status === body.status) return ok(c, { user_id: t.id, status: t.status, changed: false });
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [
    // 停用时 auth_version +1：所有登录立即失效
    db.prepare(`UPDATE users SET status = ?2, auth_version = auth_version + ?3, version = version + 1, updated_at = ?4 WHERE id = ?1`).bind(t.id, body.status, body.status === "suspended" ? 1 : 0, now),
    auditStmt(db, { actor, action: body.status === "suspended" ? "user.suspended" : "user.reactivated", targetType: "user", targetId: t.id, before: { status: t.status }, after: { status: body.status }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ];
  if (body.status === "suspended") stmts.push(db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'user_suspended' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(t.id, now));
  await runBatch(db, stmts);
  return ok(c, { user_id: t.id, status: body.status, changed: true });
});

// ── 人工调整积分（写入只追加的积分流水） ─────────────────────────
const PointsBody = z.object({ delta: z.number().int().min(-100000).max(100000).refine((n) => n !== 0, "调整数量不能为 0"), reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();
adminUserRoutes.post("/users/:id/points", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "points.adjust.approve", { modes: ["all"] });
  requireRecentAuth(actor);
  const body = await parseJson(c, PointsBody);
  const db = c.env.DB;
  const t = await loadTarget(db, c.req.param("id"), { actor, allowStaff: true, ownerSelf: true });
  if (t.status === "deleted") throw new AppError("INVALID_STATE_TRANSITION", { reason: "user_deleted" });
  const now = nowMs();
  const before = await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(t.id).first<{ balance: number }>();
  if ((before?.balance ?? 0) + body.delta < 0) throw new AppError("VALIDATION_FAILED", [{ path: "delta", message: `扣除后积分不能小于 0（当前 ${before?.balance ?? 0}）`, code: "too_small" }]);
  const ledgerId = newId("pl");
  await runBatch(db, [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, status, updated_at) VALUES (?1, 0, 'active', ?2)`).bind(t.id, now),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, actor_id, reason, created_at) VALUES (?1, ?2, ?3, 'adjustment', ?4, ?5, ?6, ?7)`).bind(ledgerId, t.id, body.delta, `admin-adjust:${ledgerId}`, actor.userId, body.reason, now),
    auditStmt(db, { actor, action: "points.adjusted", targetType: "user", targetId: t.id, before: { balance: before?.balance ?? 0 }, after: { balance: (before?.balance ?? 0) + body.delta, delta: body.delta }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { user_id: t.id, balance: (before?.balance ?? 0) + body.delta });
});

// ── 注销（删除）会员 ───────────────────────────────────────────
const DeleteBody = z.object({ confirm_login_name: z.string().min(1).max(64), reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();
adminUserRoutes.post("/users/:id/deletion", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.delete", { modes: ["all"] });
  requireRecentAuth(actor);
  const body = await parseJson(c, DeleteBody);
  const db = c.env.DB;
  const t = await loadTarget(db, c.req.param("id"));
  if (t.status === "deleted") throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_deleted" });
  if (body.confirm_login_name !== t.login_name) throw new AppError("VALIDATION_FAILED", [{ path: "confirm_login_name", message: "登录名不一致", code: "mismatch" }]);
  const now = nowMs();
  const short = t.id.slice(-6);
  await runBatch(db, [
    db
      .prepare(
        `UPDATE users SET status = 'deleted', login_name = ?2, login_name_normalized = ?3, email = NULL, email_verified_at = NULL,
                password_hash = 'deleted', auth_version = auth_version + 1, muted_until = NULL, version = version + 1, updated_at = ?4 WHERE id = ?1`,
      )
      .bind(t.id, `已注销_${short}`, `deleted:${t.id}`, now),
    db.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = 'user_deleted' WHERE user_id = ?1 AND revoked_at IS NULL`).bind(t.id, now),
    db.prepare(`UPDATE public_identities SET display_name = '已注销用户', avatar_asset_id = NULL, version = version + 1, updated_at = ?2 WHERE owner_user_id = ?1 AND kind = 'personal'`).bind(t.id, now),
    db.prepare(`DELETE FROM series_follows WHERE user_id = ?1`).bind(t.id),
    db.prepare(`DELETE FROM watch_progress WHERE user_id = ?1`).bind(t.id),
    db.prepare(`DELETE FROM novel_bookshelf WHERE user_id = ?1`).bind(t.id),
    db.prepare(`DELETE FROM novel_read_progress WHERE user_id = ?1`).bind(t.id),
    db.prepare(`DELETE FROM reader_preferences WHERE user_id = ?1`).bind(t.id),
    db.prepare(`DELETE FROM email_codes WHERE user_id = ?1`).bind(t.id),
    db.prepare(`UPDATE points_accounts SET status = 'frozen', updated_at = ?2 WHERE user_id = ?1`).bind(t.id, now),
    auditStmt(db, { actor, action: "user.deleted", targetType: "user", targetId: t.id, before: { status: t.status }, after: { status: "deleted" }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  await purgeUserAvatars(db, c.env.MEDIA_BUCKET, t.id, null);
  return ok(c, { user_id: t.id, status: "deleted" });
});

const AwardChange = z.discriminatedUnion("action", [
  z.object({action:z.literal("level"),level:z.number().int().min(0).max(20)}),
  z.object({action:z.literal("create"),name:z.string().trim().min(1).max(32),cap:z.number().int().min(1).max(100000),image:z.string().max(140000).regex(/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/)}),
  z.object({action:z.enum(["grant","revoke"]),badge:z.string().max(64)})
]);
adminUserRoutes.get("/users/:id/achievements", async c => {
  requirePermission(requireStaff(c),"settings.community");
  const db=c.env.DB, id=c.req.param("id");
  const level=await db.prepare("SELECT level FROM member_level_overrides WHERE user_id=?").bind(id).first<number>("level");
  const badges=await db.prepare(`SELECT id,name,cap,(SELECT COUNT(*) FROM achievement_grants g WHERE g.badge_id=b.id) AS issued,
    EXISTS(SELECT 1 FROM achievement_grants g WHERE g.badge_id=b.id AND g.user_id=?) AS held FROM achievement_badges b WHERE b.name != ? ORDER BY b.rowid DESC`).bind(id,staffBadge.name).all();
  return ok(c,{level,badges:badges.results, staff_badge:await holdsStaffBadge(db,id)});
});
adminUserRoutes.post("/users/:id/achievements", async c => {
  const actor=requireStaff(c);
  requirePermission(actor,"settings.community");
  requireRecentAuth(actor);
  const body=await parseJson(c,AwardChange,145000);
  const db=c.env.DB, id=c.req.param("id");
  if (!await db.prepare("SELECT 1 FROM users WHERE id=? AND status!='deleted'").bind(id).first()) throw new AppError("RESOURCE_NOT_FOUND");
  if (body.action === "create" && body.name === staffBadge.name) throw new AppError("VALIDATION_FAILED");
  if ((body.action === "grant" || body.action === "revoke") &&
      await db.prepare("SELECT 1 FROM achievement_badges WHERE id=? AND name=?").bind(body.badge,staffBadge.name).first()) {
    throw new AppError("VALIDATION_FAILED");
  }
  let statement:D1PreparedStatement;
  switch(body.action){
    case "level": statement=body.level ? db.prepare("INSERT INTO member_level_overrides VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET level=excluded.level").bind(id,body.level) : db.prepare("DELETE FROM member_level_overrides WHERE user_id=?").bind(id);break;
    case "create": statement=db.prepare("INSERT INTO achievement_badges(id,name,image,cap) VALUES(?,?,?,?)").bind(newId("bdg"),body.name,body.image,body.cap);break;
    case "grant": statement=db.prepare("INSERT OR IGNORE INTO achievement_grants SELECT id,? FROM achievement_badges b WHERE id=? AND (SELECT COUNT(*) FROM achievement_grants WHERE badge_id=b.id)<b.cap").bind(id,body.badge);break;
    case "revoke": statement=db.prepare("DELETE FROM achievement_grants WHERE user_id=? AND badge_id=?").bind(id,body.badge);break;
  }
  await runBatch(db,[statement,...(body.action==="grant"?[guardChanged(db,"VERSION_CONFLICT")]:[]),auditStmt(db,{actor,action:"achievement."+body.action,targetType:"user",targetId:id,after:body.action==="create"?{name:body.name,cap:body.cap}:body,requestId:c.get("requestId"),at:nowMs()})]);
  return ok(c,{ok:true});
});



const BadgeFields = z.object({
  name: z.string().trim().min(1).max(32),
  cap: z.number().int().min(1).max(100000),
  image: z.string().max(140000).regex(/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/),
});
adminUserRoutes.get("/badges", async c => {
  requirePermission(requireStaff(c), "settings.community");
  const rows = await c.env.DB.prepare(`SELECT b.*, (SELECT COUNT(*) FROM achievement_grants g
    WHERE g.badge_id=b.id) AS issued FROM achievement_badges b WHERE b.name != ? ORDER BY b.rowid DESC`).bind(staffBadge.name).all();
  return ok(c, rows.results);
});
adminUserRoutes.post("/badges", async c => {
  const actor = requireStaff(c);
  requirePermission(actor, "settings.community");
  requireRecentAuth(actor);
  const b = await parseJson(c, BadgeFields.extend({id:z.string().max(64).optional()}), 145000);
  if (b.name === staffBadge.name) throw new AppError("VALIDATION_FAILED");
  const id = b.id ?? newId("bdg");
  const db = c.env.DB;
  const save = b.id ? db.prepare(`UPDATE achievement_badges SET name=?,cap=?,image=? WHERE id=? AND name!=?
    AND ? >= (SELECT COUNT(*) FROM achievement_grants WHERE badge_id=?)`).bind(b.name,b.cap,b.image,id,staffBadge.name,b.cap,id)
    : db.prepare("INSERT INTO achievement_badges(id,name,cap,image) VALUES(?,?,?,?)").bind(id,b.name,b.cap,b.image);
  await runBatch(db,[save,guardChanged(db,"VERSION_CONFLICT"),auditStmt(db,{actor,action:b.id?"achievement.edit":"achievement.create",targetType:"badge",targetId:id,after:{name:b.name,cap:b.cap},requestId:c.get("requestId"),at:nowMs()})]);
  return ok(c,{id});
});
