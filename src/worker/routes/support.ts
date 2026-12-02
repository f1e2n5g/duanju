import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { newId } from "../lib/ids";
import { DAY, HOUR, iso, nowMs } from "../lib/time";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { clientIp } from "../lib/client-info";
import { verifyTurnstile } from "../lib/turnstile";
import { loadSettings } from "../services/settings";
import { adminNotice, maskEmail, sendEmail } from "../providers/email";
import { attachSiteMediaStmts, guestKeyHash, loadSiteMedia, siteMediaView } from "./site-media";

/**
 * 客服反馈（站主 2026-11-28）：会员在「我的 › 联系客服」反映问题、上传截图；访客（登录不了时）留联系邮箱也能提交。
 * 新反馈按后台「客服反馈」设置寄到站长信箱（立即寄出或每半小时汇总），后台「客服反馈」查看、回复、结案。
 * 回复后会员收到站内通知；访客的反馈回复寄到其联系邮箱。
 */
export const supportRoutes = new Hono<AppBindings>();
export const adminSupportRoutes = new Hono<AppBindings>();

export const SUPPORT_CATEGORIES = {
  account: "账号与登录",
  points: "积分、兑换与卡包",
  playback: "视频播放",
  fanwork: "二创投稿",
  community: "贴吧与评论",
  bug: "网站故障 / Bug",
  suggestion: "功能建议",
  other: "其他",
} as const;
type Category = keyof typeof SUPPORT_CATEGORIES;
const CATS = Object.keys(SUPPORT_CATEGORIES) as [Category, ...Category[]];
const TICKET_ID = /^st_[a-z0-9]{10,40}$/;
const MAX_IMAGES = 6;
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

interface TicketRow {
  id: string; ticket_no: number; user_id: string | null; category: Category; subject: string; body: string; contact: string;
  page_url: string; device: string; status: "open" | "processing" | "replied" | "closed"; assignee_id: string | null; internal_note: string;
  member_unread: number; last_message_at: number; created_at: number; updated_at: number;
}

const NewTicket = z
  .object({
    category: z.enum(CATS),
    subject: z.string().trim().min(1, "请填写标题").max(80),
    body: z.string().trim().min(5, "请至少写 5 个字说明问题").max(3000),
    contact: z.string().trim().max(120).default(""),
    page_url: z.string().trim().max(300).default(""),
    media_ids: z.array(z.string().max(64)).max(MAX_IMAGES).default([]),
    turnstile_token: z.string().max(2048).optional(),
  })
  .strict();

const ticketSummary = (t: TicketRow) => ({
  id: t.id, ticket_no: t.ticket_no, category: t.category, category_label: SUPPORT_CATEGORIES[t.category], subject: t.subject,
  status: t.status, unread: t.member_unread === 1, created_at: iso(t.created_at), last_message_at: iso(t.last_message_at),
});

async function ticketMedia(db: D1Database, ticketId: string) {
  const r = await db.prepare(`SELECT id FROM site_media WHERE ref_id = ?1 AND purpose = 'support' ORDER BY created_at`).bind(ticketId).all<{ id: string }>();
  const m = await loadSiteMedia(db, r.results.map((x) => x.id));
  return r.results.map((x) => siteMediaView(m.get(x.id)!));
}
async function ticketMessages(db: D1Database, ticketId: string) {
  const r = await db
    .prepare(
      `SELECT m.id, m.author, m.body, m.created_at, pi.display_name FROM support_messages m
       LEFT JOIN users u ON u.id = m.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
       WHERE m.ticket_id = ?1 ORDER BY m.created_at, m.id`,
    )
    .bind(ticketId)
    .all<{ id: string; author: "member" | "staff"; body: string; created_at: number; display_name: string | null }>();
  return r.results.map((m) => ({ id: m.id, author: m.author, body: m.body, created_at: iso(m.created_at), name: m.author === "staff" ? "官方客服" : m.display_name }));
}

async function memberName(db: D1Database, userId: string | null) {
  if (!userId) return null;
  return db
    .prepare(`SELECT u.login_name, pi.display_name, u.email FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id = ?1`)
    .bind(userId)
    .first<{ login_name: string; display_name: string | null; email: string | null }>();
}

/** 寄一封新反馈提醒给站长（立即模式）。以 notified_at IS NULL 为守卫，重复调用不会重复寄 */
async function notifyNewTicket(env: Env, ticketId: string) {
  const { values: s } = await loadSettings(env.DB);
  const to = s["support.notify_email"];
  if (!to || s["support.notify_mode"] !== "instant") return;
  const claim = await env.DB.prepare(`UPDATE support_tickets SET notified_at = ?2 WHERE id = ?1 AND notified_at IS NULL RETURNING *`).bind(ticketId, nowMs()).first<TicketRow>();
  if (!claim) return;
  const who = await memberName(env.DB, claim.user_id);
  const media = await env.DB.prepare(`SELECT COUNT(*) AS n FROM site_media WHERE ref_id = ?1`).bind(ticketId).first<number>("n");
  const link = new URL(`/admin/support?t=${ticketId}`, env.PUBLIC_SITE_ORIGIN).href;
  const n = adminNotice(`新客服反馈 #${claim.ticket_no}（${SUPPORT_CATEGORIES[claim.category]}）`, [
    `标题：${claim.subject}`,
    `来自：${who ? `${who.display_name ?? who.login_name}（@${who.login_name}）` : `访客（${claim.contact}）`}`,
    `内容：${[...claim.body].slice(0, 200).join("")}${[...claim.body].length > 200 ? "…" : ""}`,
    ...(media ? [`附截图 ${media} 张，请到后台查看`] : []),
  ], link);
  try {
    await sendEmail(env, to, n.subject, n.text, n.html);
  } catch (e) {
    // 寄送失败：放回去，由半小时汇总补寄
    await env.DB.prepare(`UPDATE support_tickets SET notified_at = NULL WHERE id = ?1`).bind(ticketId).run();
    throw e;
  }
}

/** 定时任务（每半小时）：把还没寄过提醒的反馈汇总成一封（汇总模式；立即模式寄送失败的也在这里补寄） */
export async function notifySupportDigest(env: Env, now: number): Promise<number> {
  const { values: s } = await loadSettings(env.DB);
  const to = s["support.notify_email"];
  if (!to) return 0;
  const claim = crypto.randomUUID();
  // 立即模式下只补寄 10 分钟前还没寄出的，避免和刚提交时的即时寄送撞车
  const before = s["support.notify_mode"] === "instant" ? now - 10 * 60_000 : now;
  const r = await env.DB.prepare(`UPDATE support_tickets SET notify_claim = ?1, notified_at = ?2 WHERE notified_at IS NULL AND created_at <= ?3`).bind(claim, now, before).run();
  if (!r.meta.changes) return 0;
  const rows = await env.DB.prepare(`SELECT * FROM support_tickets WHERE notify_claim = ?1 ORDER BY ticket_no`).bind(claim).all<TicketRow>();
  const link = new URL("/admin/support", env.PUBLIC_SITE_ORIGIN).href;
  const n = adminNotice(`有 ${rows.results.length} 条新的客服反馈`, rows.results.slice(0, 20).map((t) => `#${t.ticket_no}（${SUPPORT_CATEGORIES[t.category]}）${t.subject}`), link);
  try {
    await sendEmail(env, to, n.subject, n.text, n.html);
  } catch (e) {
    await env.DB.prepare(`UPDATE support_tickets SET notified_at = NULL, notify_claim = NULL WHERE notify_claim = ?1`).bind(claim).run();
    throw e;
  }
  await env.DB.prepare(`UPDATE support_tickets SET notify_claim = NULL WHERE notify_claim = ?1`).bind(claim).run();
  return rows.results.length;
}

// ── 会员 / 访客 ─────────────────────────────────────────────────
supportRoutes.get("/support/config", async (c) => {
  const { values: s } = await loadSettings(c.env.DB);
  return ok(c, {
    enabled: s["support.enabled"],
    guest_allowed: s["support.guest_allowed"],
    max_images: MAX_IMAGES,
    categories: CATS.map((k) => ({ key: k, label: SUPPORT_CATEGORIES[k] })),
  });
});

supportRoutes.post("/support/tickets", async (c) => {
  const db = c.env.DB;
  const actor = c.get("actor") ?? null;
  const body = await parseJson(c, NewTicket);
  const { values: s } = await loadSettings(db);
  if (!s["support.enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "support_disabled", user_message: "客服反馈暂未开放" });
  const ip = clientIp(c);
  let guestKey: string | null = null;
  if (!actor) {
    if (!s["support.guest_allowed"]) throw new AppError("AUTH_REQUIRED");
    if (!EMAIL.test(body.contact)) throw new AppError("VALIDATION_FAILED", [{ path: "contact", message: "没登录时请留下联系邮箱，客服会回复到这个邮箱", code: "email_required" }]);
    await verifyTurnstile(c.env, body.turnstile_token, "support", ip);
    await rateLimit(db, `support:guest:${ipPrefix(ip)}`, 5, HOUR, { reason: "support_rate", user_message: "提交太频繁了，请稍后再试" });
    guestKey = await guestKeyHash(c);
  } else {
    await rateLimit(db, `support:user:${actor.userId}`, 10, DAY, { reason: "support_rate", user_message: "今天已经提交了很多条反馈，请等客服回复，或在原反馈里补充说明" });
  }
  const now = nowMs();
  const id = newId("st");
  const { stmts } = await attachSiteMediaStmts(db, { ids: body.media_ids, purpose: "support", refId: id, userId: actor?.userId ?? null, guestKey, kinds: ["image"] });
  const device = (c.req.header("User-Agent") ?? "").slice(0, 200);
  let pageUrl = "";
  try {
    if (body.page_url) {
      const u = new URL(body.page_url, c.env.PUBLIC_SITE_ORIGIN);
      if (u.origin === new URL(c.env.PUBLIC_SITE_ORIGIN).origin) pageUrl = (u.pathname + u.search).slice(0, 300);
    }
  } catch { /* 忽略无效链接 */ }
  const ins = await runBatch(db, [
    db
      .prepare(
        `INSERT INTO support_tickets (id, ticket_no, user_id, category, subject, body, contact, page_url, device, ip_prefix, status, last_message_at, created_at, updated_at)
         VALUES (?1, (SELECT COALESCE(MAX(ticket_no), 1000) + 1 FROM support_tickets), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'open', ?10, ?10, ?10) RETURNING ticket_no`,
      )
      .bind(id, actor?.userId ?? null, body.category, body.subject, body.body, body.contact, pageUrl, device, ipPrefix(ip), now),
    ...stmts,
  ]);
  const ticketNo = (ins[0]!.results[0] as { ticket_no: number }).ticket_no;
  c.executionCtx.waitUntil(notifyNewTicket(c.env, id).catch((e) => console.error(JSON.stringify({ level: "error", job: "support_notify", message: String((e as Error)?.message ?? e).slice(0, 200) }))));
  return ok(c, { id, ticket_no: ticketNo, guest: !actor }, 201);
});

supportRoutes.get("/support/tickets", async (c) => {
  const actor = requireUser(c);
  const r = await c.env.DB.prepare(`SELECT * FROM support_tickets WHERE user_id = ?1 ORDER BY last_message_at DESC LIMIT 50`).bind(actor.userId).all<TicketRow>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, r.results.map(ticketSummary));
});

async function myTicket(c: Context<AppBindings>, actor: Actor): Promise<TicketRow> {
  const id = c.req.param("id") ?? "";
  if (!TICKET_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const t = await c.env.DB.prepare(`SELECT * FROM support_tickets WHERE id = ?1 AND user_id = ?2`).bind(id, actor.userId).first<TicketRow>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  return t;
}

supportRoutes.get("/support/tickets/:id", async (c) => {
  const actor = requireUser(c);
  const t = await myTicket(c, actor);
  if (t.member_unread) await c.env.DB.prepare(`UPDATE support_tickets SET member_unread = 0 WHERE id = ?1`).bind(t.id).run();
  c.header("Cache-Control", "private, no-store");
  return ok(c, { ...ticketSummary(t), body: t.body, contact: t.contact, page_url: t.page_url, media: await ticketMedia(c.env.DB, t.id), messages: await ticketMessages(c.env.DB, t.id) });
});

supportRoutes.post("/support/tickets/:id/messages", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const t = await myTicket(c, actor);
  const { body } = await parseJson(c, z.object({ body: z.string().trim().min(1).max(3000) }).strict());
  if (t.status === "closed") throw new AppError("INVALID_STATE_TRANSITION", { reason: "ticket_closed", user_message: "这条反馈已结案。还有问题的话，请新建一条反馈" });
  await rateLimit(db, `support:msg:${actor.userId}`, 30, HOUR);
  const now = nowMs();
  await db.batch([
    db.prepare(`INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES (?1, ?2, 'member', ?3, ?4, ?5)`).bind(newId("sg"), t.id, actor.userId, body, now),
    db.prepare(`UPDATE support_tickets SET status = 'open', last_message_at = ?2, updated_at = ?2 WHERE id = ?1`).bind(t.id, now),
  ]);
  return ok(c, { sent: true });
});

// ── 后台 ────────────────────────────────────────────────────────
const fullView = (a: Actor) => decide(a, "user.read").allowed && a.staff?.roles.some((r) => r.roleKey === "owner" || r.roleKey === "superadmin");

adminSupportRoutes.get("/support/tickets", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "support.handle");
  const status = c.req.query("status") ?? "active";
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const cat = c.req.query("category") ?? "";
  const r = await c.env.DB
    .prepare(
      `SELECT t.*, u.login_name, pi.display_name,
              (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id = t.id) AS messages,
              (SELECT COUNT(*) FROM site_media sm WHERE sm.ref_id = t.id) AS images
       FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
       WHERE (?1 = 'all' OR (?1 = 'active' AND t.status IN ('open','processing')) OR t.status = ?1)
         AND (?2 = '' OR t.category = ?2)
         AND (?3 = '' OR instr(lower(t.subject || ' ' || t.body || ' ' || t.contact || ' ' || COALESCE(u.login_name, '') || ' ' || COALESCE(pi.display_name, '')), lower(?3)) > 0 OR CAST(t.ticket_no AS TEXT) = ?3)
       ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'processing' THEN 1 WHEN 'replied' THEN 2 ELSE 3 END, t.last_message_at DESC LIMIT 200`,
    )
    .bind(status, cat, q.replace(/^#/, ""))
    .all<TicketRow & { login_name: string | null; display_name: string | null; messages: number; images: number }>();
  const counts = await c.env.DB.prepare(`SELECT status, COUNT(*) AS n FROM support_tickets GROUP BY status`).all<{ status: string; n: number }>();
  return ok(c, {
    counts: Object.fromEntries(counts.results.map((x) => [x.status, x.n])),
    categories: CATS.map((k) => ({ key: k, label: SUPPORT_CATEGORIES[k] })),
    tickets: r.results.map((t) => ({
      ...ticketSummary(t), member: t.user_id ? { user_id: t.user_id, login_name: t.login_name, display_name: t.display_name } : null,
      contact: t.contact, messages: t.messages, images: t.images, preview: [...t.body].slice(0, 80).join(""),
    })),
  });
});

async function adminTicket(c: Context<AppBindings>): Promise<TicketRow> {
  const id = c.req.param("id") ?? "";
  if (!TICKET_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const t = await c.env.DB.prepare(`SELECT * FROM support_tickets WHERE id = ?1`).bind(id).first<TicketRow>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  return t;
}

adminSupportRoutes.get("/support/tickets/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "support.handle");
  const db = c.env.DB;
  const t = await adminTicket(c);
  const who = await memberName(db, t.user_id);
  const stats = t.user_id
    ? await db.prepare(`SELECT u.created_at, u.status, u.email_verified_at, COALESCE(pa.balance, 0) AS points, (SELECT COUNT(*) FROM support_tickets x WHERE x.user_id = u.id) AS tickets
                        FROM users u LEFT JOIN points_accounts pa ON pa.user_id = u.id WHERE u.id = ?1`).bind(t.user_id).first<{ created_at: number; status: string; email_verified_at: number | null; points: number; tickets: number }>()
    : null;
  const full = fullView(actor);
  return ok(c, {
    ...ticketSummary(t), body: t.body, contact: t.contact, page_url: t.page_url, device: t.device, internal_note: t.internal_note,
    member: who && t.user_id
      ? {
          user_id: t.user_id, login_name: who.login_name, display_name: who.display_name,
          email: who.email ? (full ? who.email : maskEmail(who.email)) : null,
          registered_at: iso(stats?.created_at), account_status: stats?.status, email_verified: !!stats?.email_verified_at, points: stats?.points ?? 0, tickets: stats?.tickets ?? 0,
        }
      : null,
    media: await ticketMedia(db, t.id),
    messages: await ticketMessages(db, t.id),
  });
});

const Reply = z.object({ body: z.string().trim().min(1).max(3000), close: z.boolean().default(false) }).strict();
adminSupportRoutes.post("/support/tickets/:id/reply", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "support.handle");
  const db = c.env.DB;
  const t = await adminTicket(c);
  const body = await parseJson(c, Reply);
  const now = nowMs();
  const status = body.close ? "closed" : "replied";
  await runBatch(db, [
    db.prepare(`INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES (?1, ?2, 'staff', ?3, ?4, ?5)`).bind(newId("sg"), t.id, actor.userId, body.body, now),
    db.prepare(`UPDATE support_tickets SET status = ?2, member_unread = 1, last_message_at = ?3, updated_at = ?3, assignee_id = COALESCE(assignee_id, ?4) WHERE id = ?1`).bind(t.id, status, now, actor.userId),
    ...(t.user_id
      ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
          .bind(newId("ntf"), t.user_id, `客服回复了你的反馈 #${t.ticket_no}`, [...body.body].slice(0, 80).join(""), `/support?t=${t.id}`, `support:${t.id}:${now}`, now)]
      : []),
    auditStmt(db, { actor, action: body.close ? "support.replied_closed" : "support.replied", targetType: "support_ticket", targetId: t.id, requestId: c.get("requestId"), at: now }),
  ]);
  // 访客的反馈：回复寄到联系邮箱
  let emailed = false;
  if (!t.user_id && EMAIL.test(t.contact)) {
    const n = adminNotice(`客服回复了你的反馈 #${t.ticket_no}`, [`你反映的问题：${t.subject}`, "", body.body, "", "如还有问题，可以登录后在「我的 › 联系客服」继续反馈。"], new URL("/support", c.env.PUBLIC_SITE_ORIGIN).href);
    try {
      await sendEmail(c.env, t.contact, n.subject, n.text, n.html);
      emailed = true;
    } catch {
      emailed = false;
    }
  }
  return ok(c, { status, emailed });
});

const Patch = z
  .object({
    status: z.enum(["open", "processing", "replied", "closed"]).optional(),
    internal_note: z.string().max(2000).optional(),
  })
  .strict();
adminSupportRoutes.patch("/support/tickets/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "support.handle");
  const db = c.env.DB;
  const t = await adminTicket(c);
  const body = await parseJson(c, Patch);
  const now = nowMs();
  await db.batch([
    db.prepare(`UPDATE support_tickets SET status = COALESCE(?2, status), internal_note = COALESCE(?3, internal_note), updated_at = ?4 WHERE id = ?1`).bind(t.id, body.status ?? null, body.internal_note ?? null, now),
    auditStmt(db, { actor, action: "support.updated", targetType: "support_ticket", targetId: t.id, before: { status: t.status }, after: { status: body.status ?? t.status, note_changed: body.internal_note !== undefined }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: t.id, status: body.status ?? t.status });
});
