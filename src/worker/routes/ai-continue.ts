import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { requirePermission } from "../auth/authz";
import { DAY, businessDate, iso, nowMs } from "../lib/time";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { loadSettings } from "../services/settings";
import { requireVerifiedEmail } from "../services/limits";
import { dayStartOf } from "../services/engagement";
import {
  TARGET_CHARS,
  buildMessages,
  checkDirection,
  createContinuation,
  quoteFor,
  streamContinuation,
  usageToday,
  MAX_TURNS,
  threadHistory,
  type ContinueLength,
} from "../services/ai-continue";

export const aiContinueRoutes = new Hono<AppBindings>();
export const adminAiContinueRoutes = new Hono<AppBindings>();

const NOVEL_ID = /^nv_[a-z0-9]{10,40}$/;
const AIC_ID = /^aic_[a-z0-9]{10,40}$/;
const AIT_ID = /^ait_[a-z0-9]{10,40}$/;

interface ThreadRow { id: string; user_id: string; novel_id: string; chapter_id: string; chapter_no: number; title: string; turn_count: number; total_chars: number; last_preview: string; created_at: number; updated_at: number; deleted_at: number | null }

async function loadOwnThread(db: D1Database, userId: string, id: string): Promise<ThreadRow> {
  if (!AIT_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const t = await db.prepare(`SELECT * FROM ai_threads WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`).bind(id, userId).first<ThreadRow>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  return t;
}

/** 对话中当前有效的最后一轮（用来判断“重写”只能针对最后一轮） */
async function lastTurnId(db: D1Database, threadId: string) {
  return (await db
    .prepare(`SELECT id FROM ai_continuations WHERE thread_id = ?1 AND superseded = 0 AND status IN ('done','stopped') AND output_chars > 0 ORDER BY created_at DESC LIMIT 1`)
    .bind(threadId)
    .first<{ id: string }>())?.id ?? null;
}

const threadView = (t: ThreadRow, novelTitle?: string) => ({
  id: t.id, novel_id: t.novel_id, novel_title: novelTitle, chapter_no: t.chapter_no, title: t.title, turn_count: t.turn_count, total_chars: t.total_chars,
  last_preview: t.last_preview, created_at: iso(t.created_at), updated_at: iso(t.updated_at),
});

const balanceOf = async (db: D1Database, userId: string) =>
  (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;

interface NovelLite { id: string; title: string; synopsis: string; visibility: string; publication_status: string; ai_continue_enabled: number }

async function loadTarget(db: D1Database, novelId: string, chapterNo: number) {
  if (!NOVEL_ID.test(novelId) || !Number.isInteger(chapterNo) || chapterNo < 1) throw new AppError("RESOURCE_NOT_FOUND");
  const n = await db
    .prepare(`SELECT id, title, synopsis, visibility, publication_status, ai_continue_enabled FROM novels WHERE id = ?1`)
    .bind(novelId)
    .first<NovelLite>();
  if (!n || n.publication_status !== "published" || n.visibility !== "public") throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db
    .prepare(`SELECT id, chapter_no FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2 AND status = 'published'`)
    .bind(novelId, chapterNo)
    .first<{ id: string; chapter_no: number }>();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  return { n, ch };
}

/** 续写前报价：要花多少、还剩多少、今天还能用几次（页面上显示） */
aiContinueRoutes.get("/novels/:id/continuations/quote", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const threadId = c.req.query("thread_id") || null;
  const thread = threadId ? await loadOwnThread(db, actor.userId, threadId) : null;
  const { n } = await loadTarget(db, c.req.param("id"), thread ? thread.chapter_no : Number(c.req.query("chapter_no") ?? "1"));
  const parentId = c.req.query("parent_id") || null;
  const [short, long, used, balance] = await Promise.all([
    quoteFor(db, s, actor.userId, "short", parentId),
    quoteFor(db, s, actor.userId, "long", parentId),
    usageToday(db, actor.userId),
    balanceOf(db, actor.userId),
  ]);
  const budget = s["ai.continue_daily_budget_cents"];
  return ok(c, {
    enabled: s["ai.continue_enabled"] && n.ai_continue_enabled === 1,
    configured: !!c.env.DEEPSEEK_API_KEY,
    novel_enabled: n.ai_continue_enabled === 1,
    budget_reached: budget > 0 && used.siteMicros >= budget * 10_000,
    balance,
    today_used: used.count,
    daily_max: s["ai.continue_daily_max"],
    options: {
      short: { ...short, target_chars: TARGET_CHARS.short },
      long: { ...long, target_chars: TARGET_CHARS.long },
    },
  });
});

const StartBody = z
  .object({
    chapter_no: z.number().int().min(1).optional(),
    thread_id: z.string().regex(AIT_ID).nullable().default(null),
    length: z.enum(["short", "long"]),
    direction: z.string().max(400).default(""),
    parent_id: z.string().regex(AIC_ID).nullable().default(null),
    expected_price: z.number().int().min(0),
  })
  .strict();

/** 开始续写：校验 → 扣分 → 以 SSE 流式返回文字 */
aiContinueRoutes.post("/novels/:id/continuations", async (c) => {
  const actor = requireUser(c);
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  const db = c.env.DB;
  const body = await parseJson(c, StartBody);
  const { values: s } = await loadSettings(db);
  if (!s["ai.continue_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "ai_disabled", user_message: "AI 续写暂未开放" });
  if (!c.env.DEEPSEEK_API_KEY) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "deepseek", user_message: "AI 续写服务尚未接入，请稍后再来" });
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until) });
  await requireVerifiedEmail(db, actor, "ai", s);
  const thread = body.thread_id ? await loadOwnThread(db, actor.userId, body.thread_id) : null;
  if (thread && thread.novel_id !== c.req.param("id")) throw new AppError("RESOURCE_NOT_FOUND");
  if (!thread && !body.chapter_no) throw new AppError("VALIDATION_FAILED", [{ path: "chapter_no", message: "缺少章节", code: "required" }]);
  const { n, ch } = await loadTarget(db, c.req.param("id"), thread ? thread.chapter_no : body.chapter_no!);
  if (n.ai_continue_enabled !== 1) throw new AppError("PERMISSION_DENIED", { reason: "novel_ai_off", user_message: "作者关闭了这部作品的 AI 续写" });
  const direction = checkDirection(body.direction);
  await rateLimit(db, `aic:${actor.userId}`, 6, 60_000, { reason: "ai_rate", user_message: "续写太频繁了，请一分钟后再试" });

  const used = await usageToday(db, actor.userId);
  if (used.count >= s["ai.continue_daily_max"]) throw new AppError("RATE_LIMITED", { reason: "ai_daily", user_message: `今天的 ${s["ai.continue_daily_max"]} 次续写已用完，明天再来吧` });
  const budget = s["ai.continue_daily_budget_cents"];
  if (budget > 0 && used.siteMicros >= budget * 10_000) throw new AppError("RATE_LIMITED", { reason: "ai_budget", user_message: "今天的 AI 续写额度已用完，明天再来吧" });
  const running = await db
    .prepare(`SELECT 1 FROM ai_continuations WHERE user_id = ?1 AND status = 'running' AND created_at > ?2 LIMIT 1`)
    .bind(actor.userId, nowMs() - 5 * 60_000)
    .first();
  if (running) throw new AppError("INVALID_STATE_TRANSITION", { reason: "ai_running", user_message: "上一篇还在生成，请等它写完" });

  let parentId: string | null = null;
  if (body.parent_id) {
    // 重写：只能重写对话里最后一轮
    if (!thread || (await lastTurnId(db, thread.id)) !== body.parent_id) throw new AppError("INVALID_STATE_TRANSITION", { reason: "rewrite_last_only", user_message: "只能重写最后一段，请刷新后再试" });
    parentId = body.parent_id;
  } else if (thread && thread.turn_count >= MAX_TURNS) {
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "thread_full", user_message: `这段对话已经写了 ${MAX_TURNS} 轮，请新开一段对话` });
  }
  const length = body.length as ContinueLength;
  const quote = await quoteFor(db, s, actor.userId, length, parentId);
  if (quote.price !== body.expected_price) throw new AppError("REWARD_UNAVAILABLE", { reason: "price_changed", user_message: "价格有变动，请确认后再试" });
  const model = s["ai.continue_model"];
  // 重写沿用被重写那一轮的方向（读者另填了新方向则用新的）
  const parentDir = parentId ? (await db.prepare(`SELECT direction FROM ai_continuations WHERE id = ?1`).bind(parentId).first<{ direction: string }>())?.direction ?? "" : "";
  const args = { userId: actor.userId, novel: { id: n.id, title: n.title, synopsis: n.synopsis }, chapter: ch, length, direction: direction || parentDir, parentId, quote, model, threadId: thread?.id ?? null };
  const history = thread ? await threadHistory(db, thread.id, parentId) : [];
  const messages = await buildMessages(db, args, history);
  const { id, threadId } = await createContinuation(db, args); // 积分不足时这里抛 INSUFFICIENT_POINTS，不会开始生成
  return streamContinuation(c.env, c.executionCtx as ExecutionContext, id, model, length, messages, {
    thread_id: threadId,
    parent_id: parentId,
    direction: args.direction,
    price: quote.price,
    pricing: quote.pricing,
    target_chars: TARGET_CHARS[length],
    balance: await balanceOf(db, actor.userId),
  });
});

/** 我的续写对话（可按作品筛选） */
aiContinueRoutes.get("/me/ai-threads", async (c) => {
  const actor = requireUser(c);
  const novelId = c.req.query("novel_id");
  const rows = await c.env.DB
    .prepare(
      `SELECT t.*, n.title AS novel_title FROM ai_threads t JOIN novels n ON n.id = t.novel_id
       WHERE t.user_id = ?1 AND t.deleted_at IS NULL ${novelId ? "AND t.novel_id = ?2" : ""}
       ORDER BY t.updated_at DESC LIMIT 100`,
    )
    .bind(...(novelId ? [actor.userId, novelId] : [actor.userId]))
    .all<ThreadRow & { novel_title: string }>();
  return ok(c, { items: rows.results.map((t) => threadView(t, t.novel_title)) });
});

/** 一段对话的全部轮次（被重写替换的旧版本不显示） */
aiContinueRoutes.get("/me/ai-threads/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const t = await loadOwnThread(db, actor.userId, c.req.param("id"));
  const [n, turns] = await Promise.all([
    db.prepare(`SELECT title, ai_continue_enabled FROM novels WHERE id = ?1`).bind(t.novel_id).first<{ title: string; ai_continue_enabled: number }>(),
    db
      .prepare(
        `SELECT id, parent_id, length, direction, status, pricing, price, charged, output_text, output_chars, created_at FROM ai_continuations
         WHERE thread_id = ?1 AND superseded = 0 AND status != 'running' ORDER BY created_at`,
      )
      .bind(t.id)
      .all<Record<string, unknown> & { created_at: number }>(),
  ]);
  return ok(c, {
    thread: threadView(t, n?.title),
    novel_ai_enabled: n?.ai_continue_enabled === 1,
    turns: turns.results.map((r) => ({ ...r, created_at: iso(r.created_at) })),
  });
});

/** 删除对话（只是从列表里移除；扣分流水不受影响） */
aiContinueRoutes.delete("/me/ai-threads/:id", async (c) => {
  const actor = requireUser(c);
  const t = await loadOwnThread(c.env.DB, actor.userId, c.req.param("id"));
  await c.env.DB.prepare(`UPDATE ai_threads SET deleted_at = ?2 WHERE id = ?1`).bind(t.id, nowMs()).run();
  return ok(c, { deleted: true });
});

/** 我的续写 */
aiContinueRoutes.get("/me/ai-continuations", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB
    .prepare(
      `SELECT a.id, a.novel_id, n.title AS novel_title, a.chapter_no, a.length, a.direction, a.status, a.pricing, a.price, a.charged, a.output_chars,
              substr(a.output_text, 1, 80) AS preview, a.parent_id, a.created_at
       FROM ai_continuations a JOIN novels n ON n.id = a.novel_id
       WHERE a.user_id = ?1 ORDER BY a.created_at DESC LIMIT 100`,
    )
    .bind(actor.userId)
    .all<Record<string, unknown> & { created_at: number }>();
  return ok(c, { items: rows.results.map((r) => ({ ...r, created_at: iso(r.created_at) })) });
});

aiContinueRoutes.get("/me/ai-continuations/:id", async (c) => {
  const actor = requireUser(c);
  const id = c.req.param("id");
  if (!AIC_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await c.env.DB
    .prepare(
      `SELECT a.id, a.novel_id, n.title AS novel_title, a.chapter_no, a.length, a.direction, a.status, a.pricing, a.price, a.charged, a.output_text, a.output_chars,
              a.target_chars, a.parent_id, a.created_at, a.finished_at
       FROM ai_continuations a JOIN novels n ON n.id = a.novel_id WHERE a.id = ?1 AND a.user_id = ?2`,
    )
    .bind(id, actor.userId)
    .first<Record<string, unknown> & { created_at: number; finished_at: number | null }>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return ok(c, { ...r, created_at: iso(r.created_at), finished_at: r.finished_at ? iso(r.finished_at) : null });
});

/** 后台：每日用量与费用（北京时间按日汇总） */
adminAiContinueRoutes.get("/ai-continuations/stats", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "settings.community");
  const db = c.env.DB;
  const days = Math.min(90, Math.max(1, Number(c.req.query("days") ?? "14") || 14));
  const today0 = dayStartOf(nowMs());
  const since = today0 - (days - 1) * DAY;
  const name = `(SELECT display_name FROM public_identities WHERE owner_user_id = a.user_id AND kind = 'personal' LIMIT 1)`;
  const agg = `COUNT(*) AS calls, SUM(cost_usd_micros) AS cost_usd_micros, SUM(charged) AS points_charged, SUM(output_chars) AS chars`;
  const [totals, hours, byLength, byPricing, byStatus, byModel, topNovels, topMembers, todayRow] = await Promise.all([
    db
      .prepare(
        `SELECT ${agg}, COUNT(DISTINCT user_id) AS users, SUM(prompt_tokens) AS prompt_tokens, SUM(cache_hit_tokens) AS cache_hit_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(status = 'failed') AS failed, SUM(status = 'stopped') AS stopped,
                SUM(pricing = 'free_first') AS free_calls, SUM(CASE WHEN pricing = 'free_first' THEN cost_usd_micros ELSE 0 END) AS free_cost
         FROM ai_continuations WHERE created_at >= ?1`,
      )
      .bind(since)
      .first<Record<string, number | null>>(),
    db
      .prepare(`SELECT CAST(strftime('%H', created_at / 1000, 'unixepoch', '+8 hours') AS INTEGER) AS hour, COUNT(*) AS calls, SUM(cost_usd_micros) AS cost_usd_micros FROM ai_continuations WHERE created_at >= ?1 GROUP BY hour`)
      .bind(since)
      .all<{ hour: number; calls: number; cost_usd_micros: number }>(),
    db.prepare(`SELECT length AS k, ${agg} FROM ai_continuations WHERE created_at >= ?1 GROUP BY k`).bind(since).all(),
    db.prepare(`SELECT pricing AS k, ${agg} FROM ai_continuations WHERE created_at >= ?1 GROUP BY k`).bind(since).all(),
    db.prepare(`SELECT status AS k, ${agg} FROM ai_continuations WHERE created_at >= ?1 GROUP BY k`).bind(since).all(),
    db.prepare(`SELECT model AS k, ${agg} FROM ai_continuations WHERE created_at >= ?1 GROUP BY k`).bind(since).all(),
    db
      .prepare(`SELECT a.novel_id AS id, n.title AS label, COUNT(*) AS calls, COUNT(DISTINCT a.user_id) AS users, SUM(a.cost_usd_micros) AS cost_usd_micros, SUM(a.charged) AS points_charged FROM ai_continuations a JOIN novels n ON n.id = a.novel_id WHERE a.created_at >= ?1 GROUP BY a.novel_id ORDER BY calls DESC, cost_usd_micros DESC LIMIT 10`)
      .bind(since)
      .all(),
    db
      .prepare(`SELECT a.user_id AS id, ${name} AS label, u.login_name, COUNT(*) AS calls, SUM(a.cost_usd_micros) AS cost_usd_micros, SUM(a.charged) AS points_charged, SUM(a.output_chars) AS chars FROM ai_continuations a JOIN users u ON u.id = a.user_id WHERE a.created_at >= ?1 GROUP BY a.user_id ORDER BY calls DESC, cost_usd_micros DESC LIMIT 10`)
      .bind(since)
      .all(),
    db.prepare(`SELECT COALESCE(SUM(cost_usd_micros), 0) AS cost FROM ai_continuations WHERE created_at >= ?1`).bind(today0).first<{ cost: number }>(),
  ]);
  const [rows, recent] = await Promise.all([
    db
      .prepare(
        `SELECT date(created_at / 1000, 'unixepoch', '+8 hours') AS day, COUNT(*) AS calls, COUNT(DISTINCT user_id) AS users,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, SUM(CASE WHEN status = 'stopped' THEN 1 ELSE 0 END) AS stopped,
                SUM(prompt_tokens) AS prompt_tokens, SUM(cache_hit_tokens) AS cache_hit_tokens, SUM(completion_tokens) AS completion_tokens,
                SUM(cost_usd_micros) AS cost_usd_micros, SUM(charged) AS points_charged, SUM(output_chars) AS chars
         FROM ai_continuations WHERE created_at >= ?1 GROUP BY day ORDER BY day DESC`,
      )
      .bind(since)
      .all(),
    db
      .prepare(
        `SELECT a.id, a.created_at, a.status, a.length, a.pricing, a.charged, a.output_chars, a.prompt_tokens, a.completion_tokens, a.cost_usd_micros, a.model, a.error,
                n.title AS novel_title, a.chapter_no, (SELECT display_name FROM public_identities WHERE owner_user_id = a.user_id AND kind = 'personal' LIMIT 1) AS member
         FROM ai_continuations a JOIN novels n ON n.id = a.novel_id ORDER BY a.created_at DESC LIMIT 50`,
      )
      .all<Record<string, unknown> & { created_at: number }>(),
  ]);
  const { values: s } = await loadSettings(db);
  return ok(c, {
    configured: !!c.env.DEEPSEEK_API_KEY,
    enabled: s["ai.continue_enabled"],
    model: s["ai.continue_model"],
    daily_budget_cents: s["ai.continue_daily_budget_cents"],
    today: businessDate(nowMs()),
    range_days: days,
    days: rows.results,
    // 图表用：补齐没有调用的日期（从早到晚）
    series: Array.from({ length: days }, (_, i) => {
      const day = businessDate(since + i * DAY + 3600_000);
      const r = (rows.results as Array<Record<string, unknown>>).find((x) => x.day === day);
      return { day, calls: Number(r?.calls ?? 0), users: Number(r?.users ?? 0), failed: Number(r?.failed ?? 0), stopped: Number(r?.stopped ?? 0), cost_usd_micros: Number(r?.cost_usd_micros ?? 0), points_charged: Number(r?.points_charged ?? 0), chars: Number(r?.chars ?? 0), prompt_tokens: Number(r?.prompt_tokens ?? 0), cache_hit_tokens: Number(r?.cache_hit_tokens ?? 0), completion_tokens: Number(r?.completion_tokens ?? 0) };
    }),
    totals: Object.fromEntries(Object.entries(totals ?? {}).map(([k, v]) => [k, Number(v ?? 0)])),
    today_cost_usd_micros: todayRow?.cost ?? 0,
    hours: Array.from({ length: 24 }, (_, h) => { const r = hours.results.find((x) => x.hour === h); return { hour: h, calls: r?.calls ?? 0, cost_usd_micros: r?.cost_usd_micros ?? 0 }; }),
    breakdown: { length: byLength.results, pricing: byPricing.results, status: byStatus.results, model: byModel.results },
    top_novels: topNovels.results,
    top_members: topMembers.results,
    recent: recent.results.map((r) => ({ ...r, created_at: iso(r.created_at) })),
  });
});

// ── 后台：查看与管理所有会员的续写对话（需「社区管理」权限；每次查看全文都记审计） ──
adminAiContinueRoutes.get("/ai-threads", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate");
  const q = (c.req.query("q") ?? "").trim().slice(0, 40);
  const status = c.req.query("status") ?? "all";
  const offset = Math.max(0, Number(c.req.query("offset") ?? "0") || 0);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (status === "active") conds.push("t.deleted_at IS NULL");
  if (status === "hidden") conds.push("t.deleted_at IS NOT NULL");
  if (q) {
    params.push(`%${q.replace(/[!%_]/g, (m) => `!${m}`)}%`);
    const k = `?${params.length}`;
    conds.push(`(t.title LIKE ${k} ESCAPE '!' OR n.title LIKE ${k} ESCAPE '!' OR u.login_name LIKE ${k} ESCAPE '!' OR pi.display_name LIKE ${k} ESCAPE '!'
      OR EXISTS (SELECT 1 FROM ai_continuations a WHERE a.thread_id = t.id AND (a.direction LIKE ${k} ESCAPE '!' OR a.output_text LIKE ${k} ESCAPE '!')))`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const db = c.env.DB;
  const base = `FROM ai_threads t JOIN novels n ON n.id = t.novel_id JOIN users u ON u.id = t.user_id
    LEFT JOIN public_identities pi ON pi.owner_user_id = t.user_id AND pi.kind = 'personal' ${where}`;
  const [rows, total] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.title, t.chapter_no, t.turn_count, t.total_chars, t.last_preview, t.created_at, t.updated_at, t.deleted_at,
                n.id AS novel_id, n.title AS novel_title, u.id AS user_id, u.login_name, pi.display_name,
                (SELECT COALESCE(SUM(charged), 0) FROM ai_continuations a WHERE a.thread_id = t.id) AS points,
                (SELECT COALESCE(SUM(cost_usd_micros), 0) FROM ai_continuations a WHERE a.thread_id = t.id) AS cost_usd_micros
         ${base} ORDER BY t.updated_at DESC LIMIT 50 OFFSET ${offset}`,
      )
      .bind(...params)
      .all<Record<string, unknown> & { created_at: number; updated_at: number; deleted_at: number | null }>(),
    db.prepare(`SELECT COUNT(*) AS n ${base}`).bind(...params).first<{ n: number }>(),
  ]);
  return ok(c, {
    total: total?.n ?? 0,
    items: rows.results.map((r) => ({ ...r, created_at: iso(r.created_at), updated_at: iso(r.updated_at), deleted_at: r.deleted_at ? iso(r.deleted_at) : null })),
  });
});

adminAiContinueRoutes.get("/ai-threads/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate");
  const id = c.req.param("id");
  if (!AIT_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const t = await db
    .prepare(
      `SELECT t.*, n.title AS novel_title, u.login_name, pi.display_name, u.muted_until FROM ai_threads t JOIN novels n ON n.id = t.novel_id JOIN users u ON u.id = t.user_id
       LEFT JOIN public_identities pi ON pi.owner_user_id = t.user_id AND pi.kind = 'personal' WHERE t.id = ?1`,
    )
    .bind(id)
    .first<ThreadRow & { novel_title: string; login_name: string; display_name: string | null; muted_until: number | null }>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  const turns = await db
    .prepare(
      `SELECT id, parent_id, length, direction, status, pricing, price, charged, output_text, output_chars, superseded, prompt_tokens, completion_tokens, cost_usd_micros, error, created_at
       FROM ai_continuations WHERE thread_id = ?1 ORDER BY created_at`,
    )
    .bind(id)
    .all<Record<string, unknown> & { created_at: number }>();
  await auditStmt(db, { actor, action: "ai_thread.viewed", targetType: "ai_thread", targetId: id, after: { owner: t.user_id }, requestId: c.get("requestId"), at: nowMs() }).run();
  return ok(c, {
    thread: { ...threadView(t, t.novel_title), user_id: t.user_id, login_name: t.login_name, display_name: t.display_name, deleted_at: t.deleted_at ? iso(t.deleted_at) : null, muted_until: t.muted_until ? iso(t.muted_until) : null },
    turns: turns.results.map((r) => ({ ...r, created_at: iso(r.created_at) })),
  });
});

const HideBody = z.object({ hidden: z.boolean(), reason: z.string().trim().min(1).max(200) }).strict();
/** 隐藏（会员那边看不到、也不能接着写）或恢复一段对话 */
adminAiContinueRoutes.post("/ai-threads/:id/hide", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate");
  const id = c.req.param("id");
  if (!AIT_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, HideBody);
  const db = c.env.DB;
  const now = nowMs();
  const r = await db.prepare(`UPDATE ai_threads SET deleted_at = ?2 WHERE id = ?1`).bind(id, body.hidden ? now : null).run();
  if (!r.meta.changes) throw new AppError("RESOURCE_NOT_FOUND");
  await auditStmt(db, { actor, action: body.hidden ? "ai_thread.hidden" : "ai_thread.restored", targetType: "ai_thread", targetId: id, reason: body.reason, requestId: c.get("requestId"), at: now }).run();
  return ok(c, { hidden: body.hidden });
});
