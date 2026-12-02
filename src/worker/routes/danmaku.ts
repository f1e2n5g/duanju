import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { DAY, MINUTE, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { loadSettings, viewerAccess } from "../services/settings";
import { requireVerifiedEmail } from "../services/limits";
import { DANMAKU_MAX_LEN, DANMAKU_POOL, DANMAKU_UNLOCKS, DANMAKU_WHITE, type DanmakuUnlock } from "../../shared/danmaku";

/**
 * 弹幕：
 *   GET    /contents/:id/danmaku       弹幕池（最近 DANMAKU_POOL 条，按时间点排序；紧凑数组）
 *   POST   /contents/:id/danmaku       发送（评论总开关 / 禁言 / 邮箱验证 / 频率限制）
 *   DELETE /danmaku/:id                删除自己的弹幕；工作人员可隐藏任意弹幕
 *   GET    /danmaku/unlocks            我已解锁的颜色功能、价格、余额
 *   POST   /danmaku/unlocks            扣积分永久解锁（纯色 / 七彩动态，七彩需先解锁纯色）
 * 后台（community.moderate）：
 *   GET    /admin/danmaku              最近弹幕（可按关键词、内容筛选）
 *   POST   /admin/danmaku/:id/hide     隐藏 / 恢复
 */
export const danmakuRoutes = new Hono<AppBindings>();
export const adminDanmakuRoutes = new Hono<AppBindings>();

async function assertInteractable(db: D1Database, contentId: string) {
  if (!/^ct_[a-z0-9]{10,40}$/.test(contentId)) throw new AppError("RESOURCE_NOT_FOUND");
  const c = await db
    .prepare(`SELECT c.id FROM contents c LEFT JOIN series s ON s.id = c.primary_series_id WHERE c.id = ?1 AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')`)
    .bind(contentId)
    .first();
  if (!c) throw new AppError("RESOURCE_NOT_FOUND");
}

/** 去掉换行与控制字符，压缩连续空白 */
const CONTROL_CHARS = new RegExp("[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]", "g");
export function cleanDanmaku(s: string) {
  return s.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
}

danmakuRoutes.get("/contents/:id/danmaku", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  await assertInteractable(db, id);
  const rows = await db
    .prepare(`SELECT * FROM (SELECT id, t_ms, mode, color, fx, body_text, user_id FROM danmaku WHERE content_id = ?1 AND status = 'visible' ORDER BY created_at DESC LIMIT ?2) ORDER BY t_ms`)
    .bind(id, DANMAKU_POOL)
    .all<{ id: string; t_ms: number; mode: number; color: number; fx: number; body_text: string; user_id: string }>();
  const me = actor?.userId;
  return ok(c, { items: rows.results.map((r) => {
    const base = [r.id, r.t_ms, r.mode, r.color, r.body_text, r.user_id === me ? 1 : 0];
    return r.fx ? [...base, 1] : base;
  }) });
});

const SendBody = z.object({
  t_ms: z.number().int().min(0).max(86_400_000),
  text: z.string().max(200),
  mode: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(0),
  color: z.number().int().min(0).max(0xffffff).default(0xffffff),
  fx: z.union([z.literal(0), z.literal(1)]).default(0),
}).strict();

const unlocksOf = async (db: D1Database, userId: string) =>
  new Set((await db.prepare(`SELECT feature FROM user_unlocks WHERE user_id = ?1`).bind(userId).all<{ feature: DanmakuUnlock }>()).results.map((r) => r.feature));
const balanceOf = async (db: D1Database, userId: string) =>
  (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;

danmakuRoutes.get("/danmaku/unlocks", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const staff = decide(actor, "community.moderate").allowed;
  const have = await unlocksOf(db, actor.userId);
  return ok(c, {
    unlocked: staff ? Object.keys(DANMAKU_UNLOCKS) : [...have],
    staff_free: staff,
    prices: DANMAKU_UNLOCKS,
    balance: await balanceOf(db, actor.userId),
  });
});

const UnlockBody = z.object({ feature: z.enum(["danmaku_color", "danmaku_rainbow"]), cost: z.number().int().min(0) }).strict();

danmakuRoutes.post("/danmaku/unlocks", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, UnlockBody);
  const db = c.env.DB;
  const def = DANMAKU_UNLOCKS[body.feature];
  if (body.cost !== def.cost) throw new AppError("REWARD_UNAVAILABLE", { reason: "price_changed", user_message: "价格有变动，请刷新后再试" });
  const have = await unlocksOf(db, actor.userId);
  if (have.has(body.feature)) return ok(c, { unlocked: [...have], balance: await balanceOf(db, actor.userId), already: true });
  if (def.requires && !have.has(def.requires)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "unlock_requires", user_message: `需先解锁「${DANMAKU_UNLOCKS[def.requires].label}」` });
  const now = nowMs();
  const ledgerId = newId("pl");
  await runBatch(db, [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
    guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, def.cost, actor.userId),
    ...(def.requires ? [guardSql(db, "INVALID_STATE_TRANSITION", `EXISTS (SELECT 1 FROM user_unlocks WHERE user_id = ?2 AND feature = ?3)`, actor.userId, def.requires)] : []),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
      .bind(ledgerId, actor.userId, -def.cost, `unlock:${body.feature}:${actor.userId}`, `解锁「${def.label}」`, now),
    db.prepare(`INSERT INTO user_unlocks (user_id, feature, cost, ledger_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(actor.userId, body.feature, def.cost, ledgerId, now),
  ]);
  return ok(c, { unlocked: [...(await unlocksOf(db, actor.userId))], balance: await balanceOf(db, actor.userId), already: false }, 201);
});

danmakuRoutes.post("/contents/:id/danmaku", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const contentId = c.req.param("id");
  const body = await parseJson(c, SendBody);
  const text = cleanDanmaku(body.text);
  if (!text) throw new AppError("VALIDATION_FAILED", { reason: "empty", user_message: "弹幕不能为空" });
  if ([...text].length > DANMAKU_MAX_LEN) throw new AppError("VALIDATION_FAILED", { reason: "too_long", user_message: `弹幕最多 ${DANMAKU_MAX_LEN} 个字` });
  const { values: s } = await loadSettings(db);
  if (!s["community.comments_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "comments_disabled", user_message: "互动功能暂时关闭" });
  await assertInteractable(db, contentId);
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: "你已被禁言，暂时不能发弹幕" });
  await requireVerifiedEmail(db, actor, "comment", s);
  // 颜色付费：白色免费；其他颜色要解锁「纯色」，七彩动态要解锁「七彩」（工作人员不受限）
  if ((body.color !== DANMAKU_WHITE || body.fx) && !decide(actor, "community.moderate").allowed) {
    const have = await unlocksOf(db, actor.userId);
    if (body.color !== DANMAKU_WHITE && !have.has("danmaku_color")) throw new AppError("PERMISSION_DENIED", { reason: "danmaku_color_locked", user_message: `彩色弹幕需先用 ${DANMAKU_UNLOCKS.danmaku_color.cost} 积分解锁「纯色」` });
    if (body.fx && !have.has("danmaku_rainbow")) throw new AppError("PERMISSION_DENIED", { reason: "danmaku_rainbow_locked", user_message: `七彩弹幕需先用 ${DANMAKU_UNLOCKS.danmaku_rainbow.cost} 积分解锁` });
  }
  await rateLimit(db, `danmaku:${actor.userId}`, 12, MINUTE, { reason: "danmaku_rate", user_message: "发得太快了，休息一下再发" });
  await rateLimit(db, `danmaku-day:${actor.userId}`, 500, DAY, { reason: "danmaku_daily", user_message: "今天发的弹幕已达上限，明天再来" });
  // 同一人 30 秒内重复发同一句：拒绝刷屏
  const dup = await db.prepare(`SELECT 1 FROM danmaku WHERE user_id = ?1 AND body_text = ?2 AND created_at > ?3 LIMIT 1`).bind(actor.userId, text, nowMs() - 30_000).first();
  if (dup) throw new AppError("RATE_LIMITED", { reason: "duplicate", user_message: "刚刚发过同样的弹幕了" });
  const now = nowMs();
  const id = newId("dm");
  await runBatch(db, [
    db.prepare(`INSERT INTO danmaku (id, content_id, user_id, t_ms, body_text, mode, color, fx, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?9, ?8, ?8)`)
      .bind(id, contentId, actor.userId, body.t_ms, text, body.mode, body.color, now, body.fx),
  ]);
  return ok(c, { item: body.fx ? [id, body.t_ms, body.mode, body.color, text, 1, 1] : [id, body.t_ms, body.mode, body.color, text, 1] }, 201);
});

danmakuRoutes.delete("/danmaku/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const d = await db.prepare(`SELECT id, user_id, status, body_text, content_id FROM danmaku WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; user_id: string; status: string; body_text: string; content_id: string }>();
  if (!d || d.status !== "visible") throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  if (d.user_id === actor.userId) {
    await db.prepare(`UPDATE danmaku SET status = 'deleted', updated_at = ?2 WHERE id = ?1`).bind(d.id, now).run();
    return ok(c, { deleted: true });
  }
  if (!decide(actor, "community.moderate").allowed) throw new AppError("PERMISSION_DENIED");
  await runBatch(db, [
    db.prepare(`UPDATE danmaku SET status = 'hidden', hidden_by = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'visible'`).bind(d.id, actor.userId, now),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "danmaku.hidden", targetType: "danmaku", targetId: d.id, before: { text: d.body_text, content_id: d.content_id }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { deleted: true });
});

adminDanmakuRoutes.get("/danmaku", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon", "readonly"] });
  const q = (c.req.query("q") ?? "").trim().slice(0, 40);
  const status = c.req.query("status") === "hidden" ? "hidden" : "visible";
  const params: unknown[] = [status];
  let where = "d.status = ?1";
  if (q) { params.push(`%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`); where += ` AND (d.body_text LIKE ?2 ESCAPE '\\' OR u.login_name LIKE ?2 ESCAPE '\\')`; }
  const rows = await c.env.DB.prepare(
    `SELECT d.id, d.t_ms, d.body_text, d.mode, d.color, d.status, d.created_at, d.content_id, u.id AS user_id, u.login_name, u.muted_until,
            COALESCE(pi.display_name, u.login_name) AS display_name, r.title AS content_title, e.episode_no, c.kind
     FROM danmaku d JOIN users u ON u.id = d.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
     JOIN contents c ON c.id = d.content_id LEFT JOIN content_revisions r ON r.id = c.published_revision_id LEFT JOIN episodes e ON e.content_id = c.id
     WHERE ${where} ORDER BY d.created_at DESC LIMIT 200`,
  ).bind(...params).all<{ created_at: number; muted_until: number | null } & Record<string, unknown>>();
  const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM danmaku WHERE status = 'visible'`).first<{ n: number }>();
  return ok(c, { total: total?.n ?? 0, items: rows.results.map((r) => ({ ...r, created_at: iso(r.created_at), muted_until: iso(r.muted_until) })) });
});

const HideBody = z.object({ hidden: z.boolean(), reason: z.string().trim().max(200).default("") }).strict();

adminDanmakuRoutes.post("/danmaku/:id/hide", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon"] });
  const body = await parseJson(c, HideBody);
  const db = c.env.DB;
  const d = await db.prepare(`SELECT id, status, body_text, content_id FROM danmaku WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; status: string; body_text: string; content_id: string }>();
  if (!d || d.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  const from = body.hidden ? "visible" : "hidden";
  const to = body.hidden ? "hidden" : "visible";
  if (d.status !== from) throw new AppError("INVALID_STATE_TRANSITION");
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE danmaku SET status = ?2, hidden_by = ?3, updated_at = ?4 WHERE id = ?1 AND status = ?5`).bind(d.id, to, body.hidden ? actor.userId : null, now, from),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: body.hidden ? "danmaku.hidden" : "danmaku.restored", targetType: "danmaku", targetId: d.id, before: { text: d.body_text, content_id: d.content_id }, reason: body.reason || null, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: d.id, status: to });
});
