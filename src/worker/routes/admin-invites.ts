import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requirePermission } from "../auth/authz";
import { requireStaff } from "../auth/session";
import { DAY, businessDate, iso, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { randomToken } from "../lib/crypto";
import { auditStmt } from "../lib/audit";
import { inviteLink } from "../services/invites";

/**
 * 注册邀请（后台）：邀请码 / 邀请链接，均有使用次数上限，可设到期、可随时作废。
 * 只有“注册方式”设为对应模式时才能用来注册（邀请码 → invite_code，邀请链接 → invite_link）。
 */
export const adminInviteRoutes = new Hono<AppBindings>();

// 邀请码字符表：去掉易混淆的 0/O、1/I/L
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function newInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let s = "";
  for (let i = 0; i < 12; i++) s += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

const InviteCreate = z
  .object({
    kind: z.enum(["code", "link"]),
    max_uses: z.number().int().min(1, "至少 1 次").max(100000, "最多 100000 次"),
    expires_in_days: z.number().int().min(0).max(365).default(0), // 0 = 不过期
    count: z.number().int().min(1).max(50).default(1), // 一次生成几个
    note: z.string().trim().max(100).default(""),
  })
  .strict();

adminInviteRoutes.get("/registration-invites", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const rows = await c.env.DB.prepare(
    `SELECT i.id, i.kind, i.code, i.note, i.max_uses, i.used_count, i.expires_at, i.revoked_at, i.created_at, u.login_name AS created_by_login
     FROM registration_invites i JOIN users u ON u.id = i.created_by ORDER BY i.created_at DESC LIMIT 300`,
  ).all<{ id: string; kind: "code" | "link"; code: string; note: string; max_uses: number; used_count: number; expires_at: number | null; revoked_at: number | null; created_at: number; created_by_login: string }>();
  const now = nowMs();
  return ok(
    c,
    rows.results.map((r) => ({
      ...r,
      url: r.kind === "link" ? inviteLink(c.env.PUBLIC_SITE_ORIGIN, r.code) : null,
      status: r.revoked_at ? "revoked" : r.expires_at != null && r.expires_at <= now ? "expired" : r.used_count >= r.max_uses ? "used_up" : "active",
      remaining: Math.max(0, r.max_uses - r.used_count),
      expires_at: iso(r.expires_at),
      revoked_at: iso(r.revoked_at),
      created_at: iso(r.created_at),
    })),
  );
});

adminInviteRoutes.post("/registration-invites", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const body = await parseJson(c, InviteCreate);
  const db = c.env.DB;
  const now = nowMs();
  const expiresAt = body.expires_in_days > 0 ? now + body.expires_in_days * DAY : null;
  const created: Array<{ id: string; code: string; url: string | null }> = [];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < body.count; i++) {
    const id = newId("rinv");
    const code = body.kind === "code" ? newInviteCode() : randomToken(18);
    created.push({ id, code, url: body.kind === "link" ? inviteLink(c.env.PUBLIC_SITE_ORIGIN, code) : null });
    stmts.push(
      db
        .prepare(`INSERT INTO registration_invites (id, kind, code, note, max_uses, used_count, expires_at, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8)`)
        .bind(id, body.kind, code, body.note, body.max_uses, expiresAt, actor.userId, now),
    );
  }
  stmts.push(
    auditStmt(db, { actor, action: "user.registration_invite_created", targetType: "registration_invite", targetId: created.map((x) => x.id).join(",").slice(0, 200), after: { kind: body.kind, count: body.count, max_uses: body.max_uses, expires_at: iso(expiresAt), note: body.note }, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  return ok(c, { kind: body.kind, max_uses: body.max_uses, expires_at: iso(expiresAt), items: created }, 201);
});

adminInviteRoutes.post("/registration-invites/:id/revoke", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const db = c.env.DB;
  const id = c.req.param("id");
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE registration_invites SET revoked_at = ?2, revoked_by = ?3 WHERE id = ?1 AND revoked_at IS NULL`).bind(id, now, actor.userId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, { actor, action: "user.registration_invite_revoked", targetType: "registration_invite", targetId: id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, revoked: true });
});

/**
 * 会员邀请统计：会员个人邀请码（WK…）带来的注册与奖励。
 * 汇总 / 每日趋势（北京时间）/ 邀请排行 / 明细（可按邀请人、状态筛选）。积分取实际入账的流水。
 */
adminInviteRoutes.get("/member-referrals/stats", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const db = c.env.DB;
  const days = Math.min(90, Math.max(1, Number(c.req.query("days") ?? "30") || 30));
  const status = c.req.query("status") ?? "all";
  const inviter = (c.req.query("inviter") ?? "").trim().replace(/^@/, "").slice(0, 40);
  const offset = Math.max(0, Number(c.req.query("offset") ?? "0") || 0);
  const now = nowMs();
  const todayStart = nextBusinessDayStartUtc(now) - DAY;
  const since = todayStart - (days - 1) * DAY;
  const name = (alias: string) => `(SELECT display_name FROM public_identities WHERE owner_user_id = ${alias} AND kind = 'personal' LIMIT 1)`;
  const pts = (role: "inviter" | "invitee") => `COALESCE((SELECT SUM(delta) FROM points_ledger WHERE source_key = 'invite:${role}:' || r.invitee_user_id), 0)`;

  const conds: string[] = [];
  const params: unknown[] = [];
  if (["pending", "rewarded", "capped", "same_ip", "inactive"].includes(status)) { params.push(status); conds.push(`r.status = ?${params.length}`); }
  if (inviter) { params.push(inviter.toLowerCase()); conds.push(`lower(ir.login_name) = ?${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

  const [totals, codes, dayRows, top, total, items] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS registered, COUNT(DISTINCT inviter_user_id) AS inviters,
              SUM(status = 'rewarded') AS rewarded, SUM(status = 'pending') AS pending, SUM(status = 'same_ip') AS same_ip,
              SUM(status = 'capped') AS capped, SUM(status = 'inactive') AS inactive,
              SUM(created_at >= ?1) AS today
       FROM member_referrals`,
    ).bind(todayStart).first<Record<string, number | null>>(),
    db.prepare(`SELECT COUNT(*) AS n FROM member_invite_codes`).first<{ n: number }>(),
    db.prepare(`SELECT created_at, status FROM member_referrals WHERE created_at >= ?1`).bind(since).all<{ created_at: number; status: string }>(),
    db.prepare(
      `SELECT r.inviter_user_id, ir.login_name, ${name("r.inviter_user_id")} AS display_name, COUNT(*) AS registered, SUM(r.status = 'rewarded') AS rewarded,
              SUM(r.status = 'same_ip') AS same_ip, MAX(r.created_at) AS last_at,
              COALESCE((SELECT SUM(delta) FROM points_ledger WHERE user_id = r.inviter_user_id AND source_key LIKE 'invite:inviter:%'), 0) AS points
       FROM member_referrals r JOIN users ir ON ir.id = r.inviter_user_id
       GROUP BY r.inviter_user_id ORDER BY registered DESC, rewarded DESC LIMIT 20`,
    ).all<{ inviter_user_id: string; login_name: string; display_name: string | null; registered: number; rewarded: number; same_ip: number; last_at: number; points: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM member_referrals r JOIN users ir ON ir.id = r.inviter_user_id ${where}`).bind(...params).first<{ n: number }>(),
    db.prepare(
      `SELECT r.status, r.code, r.created_at, r.settled_at,
              ir.login_name AS inviter_login, ${name("r.inviter_user_id")} AS inviter_name,
              ie.login_name AS invitee_login, ${name("r.invitee_user_id")} AS invitee_name, ie.status AS invitee_status,
              ie.email_verified_at IS NOT NULL AS invitee_email_verified,
              ${pts("inviter")} AS inviter_points, ${pts("invitee")} AS invitee_points
       FROM member_referrals r JOIN users ir ON ir.id = r.inviter_user_id JOIN users ie ON ie.id = r.invitee_user_id
       ${where} ORDER BY r.created_at DESC LIMIT 50 OFFSET ${offset}`,
    ).bind(...params).all<Record<string, unknown> & { created_at: number; settled_at: number | null; invitee_email_verified: number }>(),
  ]);

  const byDay = new Map<string, { day: string; registered: number; rewarded: number }>();
  for (let i = 0; i < days; i++) { const d = businessDate(since + i * DAY + 3600_000); byDay.set(d, { day: d, registered: 0, rewarded: 0 }); }
  for (const r of dayRows.results) {
    const b = byDay.get(businessDate(r.created_at));
    if (!b) continue;
    b.registered++;
    if (r.status === "rewarded") b.rewarded++;
  }
  const points = await db
    .prepare(`SELECT COALESCE(SUM(CASE WHEN source_key LIKE 'invite:inviter:%' THEN delta END), 0) AS inviter, COALESCE(SUM(CASE WHEN source_key LIKE 'invite:invitee:%' THEN delta END), 0) AS invitee FROM points_ledger WHERE source_key LIKE 'invite:%'`)
    .first<{ inviter: number; invitee: number }>();

  return ok(c, {
    totals: {
      codes: codes?.n ?? 0,
      inviters: totals?.inviters ?? 0,
      registered: totals?.registered ?? 0,
      today: totals?.today ?? 0,
      rewarded: totals?.rewarded ?? 0,
      pending: totals?.pending ?? 0,
      same_ip: totals?.same_ip ?? 0,
      capped: totals?.capped ?? 0,
      inactive: totals?.inactive ?? 0,
      inviter_points: points?.inviter ?? 0,
      invitee_points: points?.invitee ?? 0,
    },
    days: [...byDay.values()],
    top: top.results.map((r) => ({ ...r, last_at: iso(r.last_at) })),
    total: total?.n ?? 0,
    items: items.results.map((r) => ({ ...r, invitee_email_verified: !!r.invitee_email_verified, created_at: iso(r.created_at), settled_at: iso(r.settled_at) })),
  });
});

/** 谁用这个邀请注册了 */
adminInviteRoutes.get("/registration-invites/:id/uses", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "user.invite");
  const inv = await c.env.DB.prepare(`SELECT id FROM registration_invites WHERE id = ?1`).bind(c.req.param("id")).first();
  if (!inv) throw new AppError("RESOURCE_NOT_FOUND");
  const rows = await c.env.DB.prepare(
    `SELECT u.id AS user_id, u.login_name, u.status, pi.display_name, x.used_at FROM registration_invite_uses x
     JOIN users u ON u.id = x.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     WHERE x.invite_id = ?1 ORDER BY x.used_at DESC LIMIT 500`,
  )
    .bind(c.req.param("id"))
    .all<{ used_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, used_at: iso(r.used_at) })));
});
