import { Hono } from "hono";
import { z } from "zod";
import { requireStaff } from "../auth/session";
import type { AppBindings } from "../env";
import { auditStmt } from "../lib/audit";
import { timingSafeEqualStr } from "../lib/crypto";
import { AppError, ok, parseJson } from "../lib/http";
import { DAY, HOUR, iso, nowMs } from "../lib/time";
import { activeBlockIps, findSuspects, normalizeIp, readSyncState, syncAndRecord } from "../services/ip-blocks";

export const ipBlockAdminRoutes = new Hono<AppBindings>();
export const ipBlockInternalRoutes = new Hono<AppBindings>();

/** 广州主机每 5 分钟拉取有效封锁清单（纯文本，一行一个 IP），与统计上报共用密钥 */
ipBlockInternalRoutes.get("/blocklist", async (c) => {
  const secret = c.env.GUANGZHOU_STATS_SECRET;
  const supplied = c.req.header("X-Guangzhou-Stats-Auth");
  if (!secret || !supplied || !timingSafeEqualStr(secret, supplied)) throw new AppError("PERMISSION_DENIED");
  const ips = await activeBlockIps(c.env.DB, nowMs());
  return c.text(ips.join("\n") + (ips.length ? "\n" : ""), 200, { "Cache-Control": "no-store" });
});

function requireOwner(c: Parameters<typeof requireStaff>[0]) {
  const actor = requireStaff(c);
  if (!actor.staff.roles.some((r) => r.roleKey === "owner")) throw new AppError("PERMISSION_DENIED");
  c.header("Cache-Control", "private, no-store");
  return actor;
}

function ipParam(raw: string) {
  const ip = normalizeIp(raw);
  if (!ip) throw new AppError("VALIDATION_FAILED", { reason: "invalid_ip", user_message: "IP 格式不正确" });
  return ip;
}

interface BlockRow { ip: string; source: string; reason: string; failures: number; admin_failures: number; created_at: number; expires_at: number | null; released_at: number | null; release_reason: string | null }
const blockView = (b: BlockRow) => ({ ...b, created_at: iso(b.created_at), expires_at: iso(b.expires_at), released_at: iso(b.released_at) });

ipBlockAdminRoutes.get("/ip-blocks", async (c) => {
  requireOwner(c);
  const db = c.env.DB;
  const now = nowMs();
  const cols = `ip, source, reason, failures, admin_failures, created_at, expires_at, released_at, release_reason`;
  const [active, history, allow, recent] = await db.batch([
    db.prepare(`SELECT ${cols} FROM ip_blocks WHERE released_at IS NULL AND (expires_at IS NULL OR expires_at > ?1) ORDER BY created_at DESC`).bind(now),
    db.prepare(`SELECT ${cols} FROM ip_blocks WHERE released_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?1) ORDER BY coalesce(released_at, expires_at) DESC LIMIT 50`).bind(now),
    db.prepare(`SELECT ip, note, created_at FROM ip_allowlist ORDER BY created_at DESC`),
    db.prepare(`SELECT ip, COUNT(*) AS failures, MAX(created_at) AS last_at FROM login_events WHERE event = 'login_failed' AND created_at > ?1
      AND ip NOT IN (SELECT ip FROM ip_blocks WHERE released_at IS NULL AND (expires_at IS NULL OR expires_at > ?2))
      GROUP BY ip ORDER BY failures DESC LIMIT 15`).bind(now - DAY, now),
  ]);
  const suspects = await findSuspects(db, now, HOUR);
  return ok(c, {
    rules: { window_minutes: 60, fail_limit: 10, admin_fail_limit: 5, auto_days: 30 },
    active: (active!.results as unknown as BlockRow[]).map(blockView),
    history: (history!.results as unknown as BlockRow[]).map(blockView),
    allowlist: (allow!.results as { ip: string; note: string; created_at: number }[]).map((a) => ({ ...a, created_at: iso(a.created_at) })),
    recent_failures: (recent!.results as { ip: string; failures: number; last_at: number }[]).map((r) => ({ ...r, last_at: iso(r.last_at) })),
    pending_suspects: suspects.length,
    sync: await readSyncState(c.env).then((s) => s && { ...s, at: iso(s.at) }),
  });
});

const BlockBody = z.object({ ip: z.string().max(45), days: z.number().int().min(1).max(3650).nullable(), reason: z.string().trim().min(1).max(200) });
ipBlockAdminRoutes.post("/ip-blocks", async (c) => {
  const actor = requireOwner(c);
  const body = await parseJson(c, BlockBody);
  const ip = ipParam(body.ip);
  const db = c.env.DB;
  const now = nowMs();
  if (await db.prepare(`SELECT 1 FROM ip_allowlist WHERE ip = ?1`).bind(ip).first()) {
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "allowlisted", user_message: "该 IP 在白名单中，请先移出白名单" });
  }
  const expires = body.days === null ? null : now + body.days * DAY;
  await db.batch([
    db.prepare(`INSERT INTO ip_blocks (ip, source, reason, created_by, created_at, expires_at, notified_at) VALUES (?1, 'manual', ?2, ?3, ?4, ?5, ?4)
      ON CONFLICT(ip) DO UPDATE SET source = 'manual', reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at,
        expires_at = excluded.expires_at, released_at = NULL, released_by = NULL, release_reason = NULL, notified_at = excluded.notified_at`)
      .bind(ip, body.reason, actor.userId, now, expires),
    auditStmt(db, { actor, action: "ip_block.create", targetType: "ip", targetId: ip, after: { days: body.days }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  const sync = await syncAndRecord(c.env, now);
  return ok(c, { ip, expires_at: iso(expires), sync: { ...sync, at: iso(sync.at) } }, 201);
});

const ReleaseBody = z.object({ allow: z.boolean().default(false), note: z.string().trim().max(120).default("") });
ipBlockAdminRoutes.post("/ip-blocks/:ip/release", async (c) => {
  const actor = requireOwner(c);
  const ip = ipParam(decodeURIComponent(c.req.param("ip")));
  const body = await parseJson(c, ReleaseBody);
  const db = c.env.DB;
  const now = nowMs();
  const res = await db.prepare(`UPDATE ip_blocks SET released_at = ?2, released_by = ?3, release_reason = ?4
    WHERE ip = ?1 AND released_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)`).bind(ip, now, actor.userId, body.note || "后台解封").run();
  if (!res.meta.changes && !body.allow) throw new AppError("RESOURCE_NOT_FOUND");
  const stmts = [auditStmt(db, { actor, action: "ip_block.release", targetType: "ip", targetId: ip, after: { allow: body.allow }, reason: body.note || null, requestId: c.get("requestId"), at: now })];
  if (body.allow) stmts.push(db.prepare(`INSERT INTO ip_allowlist (ip, note, created_by, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(ip) DO UPDATE SET note = excluded.note`).bind(ip, body.note || "解封时加入", actor.userId, now));
  await db.batch(stmts);
  const sync = await syncAndRecord(c.env, now);
  return ok(c, { ip, sync: { ...sync, at: iso(sync.at) } });
});

const AllowBody = z.object({ ip: z.string().max(45), note: z.string().trim().max(120).default("") });
ipBlockAdminRoutes.post("/ip-allowlist", async (c) => {
  const actor = requireOwner(c);
  const body = await parseJson(c, AllowBody);
  const ip = ipParam(body.ip);
  const db = c.env.DB;
  const now = nowMs();
  await db.batch([
    db.prepare(`INSERT INTO ip_allowlist (ip, note, created_by, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(ip) DO UPDATE SET note = excluded.note`).bind(ip, body.note, actor.userId, now),
    db.prepare(`UPDATE ip_blocks SET released_at = ?2, released_by = ?3, release_reason = '加入白名单' WHERE ip = ?1 AND released_at IS NULL`).bind(ip, now, actor.userId),
    auditStmt(db, { actor, action: "ip_allowlist.add", targetType: "ip", targetId: ip, reason: body.note || null, requestId: c.get("requestId"), at: now }),
  ]);
  const sync = await syncAndRecord(c.env, now);
  return ok(c, { ip, sync: { ...sync, at: iso(sync.at) } }, 201);
});

ipBlockAdminRoutes.delete("/ip-allowlist/:ip", async (c) => {
  const actor = requireOwner(c);
  const ip = ipParam(decodeURIComponent(c.req.param("ip")));
  const db = c.env.DB;
  const now = nowMs();
  const res = await db.prepare(`DELETE FROM ip_allowlist WHERE ip = ?1`).bind(ip).run();
  if (!res.meta.changes) throw new AppError("RESOURCE_NOT_FOUND");
  await auditStmt(db, { actor, action: "ip_allowlist.remove", targetType: "ip", targetId: ip, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { ip });
});
