import type { Env } from "../env";
import { AppError, guardSql, runBatch } from "../lib/http";
import { MINUTE, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { dayStartOf } from "./engagement";
import type { SiteSettings } from "./settings";
// 站主提供的固定 system prompt 模板（2026-11-27），原样植入，放在平台规则前面
import SYSTEM_TEMPLATE from "../prompts/novel-continue-system.txt?raw";

/**
 * 小说 AI 续写（DeepSeek，站主 2026-11-26 核准）。
 * 计费：开始前先扣分（第一次免费 / 同一篇第一次重写半价），结束后按结果退分：
 * - 系统失败、超时、内容被拦截且写不到一半、正常结束但写不到目标一半 → 全退；
 * - 读者中途停止（连接断开）：10 秒内全退，之后按已写字数比例扣（至少 1 分）。
 * 费用估算按 DeepSeek 官方价（美元 / 百万 token，尖峰价；离峰半价），只用于后台报表与每日费用上限。
 */
export type ContinueLength = "short" | "long";
export const TARGET_CHARS: Record<ContinueLength, number> = { short: 1500, long: 3000 };
const MAX_TOKENS: Record<ContinueLength, number> = { short: 2400, long: 4600 };
const CONTEXT_CHARS = 6000;
const STOP_FREE_MS = 10_000;
const TOTAL_TIMEOUT_MS = 150_000;
const STALE_MS = 10 * MINUTE;

const PRICES: Record<string, { miss: number; hit: number; out: number }> = {
  "deepseek-flash": { miss: 0.3, hit: 0.006, out: 1.2 },
  "deepseek-v4-pro": { miss: 1.32, hit: 0.044, out: 3.96 },
};

/** DeepSeek 尖峰时段：UTC 周一至周五 01:00–04:00、06:00–10:00（北京时间 09–12、14–18 点）；其他时间半价 */
export function isPeak(ms: number): boolean {
  const d = new Date(ms);
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

/** 估算费用（微美元，1 美元 = 1,000,000） */
export function costMicros(model: string, u: { miss: number; hit: number; out: number }, at: number): number {
  const p = PRICES[model] ?? PRICES["deepseek-flash"]!;
  const k = isPeak(at) ? 1 : 0.5;
  return Math.round((u.miss * p.miss + u.hit * p.hit + u.out * p.out) * k);
}

export const countChars = (t: string) => Array.from(t.replace(/\s+/g, "")).length;

/** 读者方向输入检查：不通过直接拒绝，不扣分 */
export function checkDirection(raw: string): string {
  const t = raw.replace(/\s+/g, " ").trim();
  if (Array.from(t).length > 100) throw new AppError("VALIDATION_FAILED", { reason: "direction_too_long", user_message: "续写方向最多 100 个字" });
  if (/(https?:\/\/|www\.|\.com\b|\.cn\b|微信|vx|qq\s*[:：]?\s*\d|\d{7,})/i.test(t)) {
    throw new AppError("VALIDATION_FAILED", { reason: "direction_rejected", user_message: "续写方向里不能有网址、联系方式或长串数字，已为你保留积分" });
  }
  return t;
}

export interface Quote {
  price: number;
  pricing: "full" | "free_first" | "rewrite_half";
}

export async function quoteFor(db: D1Database, s: SiteSettings, userId: string, length: ContinueLength, parentId: string | null): Promise<Quote> {
  const full = length === "short" ? s["ai.continue_short_cost"] : s["ai.continue_long_cost"];
  if (s["ai.continue_first_free"]) {
    const used = await db.prepare(`SELECT 1 FROM ai_continuations WHERE user_id = ?1 AND pricing = 'free_first' AND status != 'failed' LIMIT 1`).bind(userId).first();
    if (!used) return { price: 0, pricing: "free_first" };
  }
  if (parentId) {
    const done = await db.prepare(`SELECT 1 FROM ai_continuations WHERE parent_id = ?1 AND pricing = 'rewrite_half' AND status != 'failed' LIMIT 1`).bind(parentId).first();
    if (!done) return { price: Math.ceil(full / 2), pricing: "rewrite_half" };
  }
  return { price: full, pricing: "full" };
}

export async function usageToday(db: D1Database, userId: string) {
  const start = dayStartOf(nowMs());
  const [mine, site] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n FROM ai_continuations WHERE user_id = ?1 AND created_at >= ?2 AND status != 'failed'`).bind(userId, start).first<{ n: number }>(),
    db.prepare(`SELECT COALESCE(SUM(cost_usd_micros), 0) AS c FROM ai_continuations WHERE created_at >= ?1`).bind(start).first<{ c: number }>(),
  ]);
  return { count: mine?.n ?? 0, siteMicros: site?.c ?? 0 };
}

/** 退分：price - finalCharge（> 0 时写一笔 reversal 流水） */
function refundStmts(db: D1Database, row: { id: string; user_id: string; price: number; ledger_id: string | null }, finalCharge: number, now: number) {
  const refund = row.price - finalCharge;
  if (refund <= 0 || !row.ledger_id) return { stmts: [] as D1PreparedStatement[], refundLedgerId: null as string | null };
  const id = newId("pl");
  return {
    refundLedgerId: id,
    stmts: [
      db
        .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, ref_ledger_id, reason, created_at) VALUES (?1, ?2, ?3, 'reversal', ?4, ?5, ?6, ?7)`)
        .bind(id, row.user_id, refund, `ai:refund:${row.id}`, row.ledger_id, finalCharge === 0 ? "AI 续写退还积分" : `AI 续写提前停止，退还 ${refund} 积分`, now),
    ],
  };
}

export interface StartArgs {
  userId: string;
  novel: { id: string; title: string; synopsis: string };
  chapter: { id: string; chapter_no: number };
  length: ContinueLength;
  direction: string;
  parentId: string | null;
  quote: Quote;
  model: string;
  /** 已有对话：接着写或重写；null = 新开一段对话 */
  threadId: string | null;
}

export interface HistoryTurn { direction: string; output_text: string }
const HISTORY_CHARS = 9000;
export const MAX_TURNS = 30;

/** 对话里已完成、未被替换的轮次（重写时只取被重写那一轮之前的） */
export async function threadHistory(db: D1Database, threadId: string, beforeTurnId: string | null): Promise<HistoryTurn[]> {
  const rows = await db
    .prepare(
      `SELECT id, direction, output_text, created_at FROM ai_continuations
       WHERE thread_id = ?1 AND superseded = 0 AND status IN ('done','stopped') AND output_chars > 0 ORDER BY created_at`,
    )
    .bind(threadId)
    .all<{ id: string; direction: string; output_text: string; created_at: number }>();
  let list = rows.results;
  if (beforeTurnId) {
    const i = list.findIndex((r) => r.id === beforeTurnId);
    if (i >= 0) list = list.slice(0, i);
  }
  // 只带最近约 9,000 字（更早的内容模型从剧情里已知道，节省费用）
  const out: HistoryTurn[] = [];
  let used = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]!;
    let text = t.output_text;
    if (used + text.length > HISTORY_CHARS) text = "……" + text.slice(Math.max(0, text.length - (HISTORY_CHARS - used)));
    out.unshift({ direction: t.direction, output_text: text });
    used += text.length;
    if (used >= HISTORY_CHARS) break;
  }
  return out;
}

/** 扣分并建立记录（积分不足时整批回滚） */
export async function createContinuation(db: D1Database, a: StartArgs): Promise<{ id: string; threadId: string }> {
  const id = newId("aic");
  const now = nowMs();
  const ledgerId = a.quote.price > 0 ? newId("pl") : null;
  const threadId = a.threadId ?? newId("ait");
  const title = Array.from(`《${a.novel.title}》第 ${a.chapter.chapter_no} 章之后${a.direction ? `：${a.direction}` : ""}`).slice(0, 60).join("");
  await runBatch(db, [
    ...(a.threadId
      ? [db.prepare(`UPDATE ai_threads SET updated_at = ?2 WHERE id = ?1`).bind(threadId, now)]
      : [
          db
            .prepare(`INSERT INTO ai_threads (id, user_id, novel_id, chapter_id, chapter_no, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`)
            .bind(threadId, a.userId, a.novel.id, a.chapter.id, a.chapter.chapter_no, title, now),
        ]),
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(a.userId, now),
    ...(ledgerId
      ? [
          guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, a.quote.price, a.userId),
          db
            .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
            .bind(ledgerId, a.userId, -a.quote.price, `ai:${id}`, `AI 续写《${a.novel.title}》第 ${a.chapter.chapter_no} 章之后${a.quote.pricing === "rewrite_half" ? "（重写半价）" : ""}`, now),
        ]
      : []),
    db
      .prepare(
        `INSERT INTO ai_continuations (id, user_id, novel_id, chapter_id, chapter_no, parent_id, length, direction, price, pricing, charged, ledger_id, status, target_chars, model, created_at, thread_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?9, ?11, 'running', ?12, ?13, ?14, ?15)`,
      )
      .bind(id, a.userId, a.novel.id, a.chapter.id, a.chapter.chapter_no, a.parentId, a.length, a.direction, a.quote.price, a.quote.pricing, ledgerId, TARGET_CHARS[a.length], a.model, now, threadId),
  ]);
  return { id, threadId };
}

/** 组装提示词：作品简介 + 截至本章的最近约 6,000 字原文 + 读者方向 */
export async function buildMessages(db: D1Database, a: StartArgs, history: HistoryTurn[] = []) {
  const rows = await db
    .prepare(`SELECT chapter_no, title, body_text FROM novel_chapters WHERE novel_id = ?1 AND status = 'published' AND chapter_no <= ?2 ORDER BY chapter_no DESC LIMIT 4`)
    .bind(a.novel.id, a.chapter.chapter_no)
    .all<{ chapter_no: number; title: string; body_text: string }>();
  let ctx = "";
  for (const r of rows.results) {
    const piece = `【第 ${r.chapter_no} 章 ${r.title}】\n${r.body_text.trim()}\n\n`;
    ctx = piece + ctx;
    if (ctx.length >= CONTEXT_CHARS) break;
  }
  if (ctx.length > CONTEXT_CHARS) ctx = "……" + ctx.slice(ctx.length - CONTEXT_CHARS);
  const target = TARGET_CHARS[a.length];
  const system = [
    SYSTEM_TEMPLATE.trim(),
    "",
    "【平台固定要求】",
    `要求：紧接原文最后一段继续写；保持人物性格、叙事视角、文风和世界观一致；不要重复、总结或解释前文；不要加标题、前言、后记，也不要和读者对话；篇幅约 ${target} 字（至少写到 ${Math.round(target * 0.8)} 字，要有具体的场景、对话和细节，不要草草收尾），在一个自然的段落处结束。`,
    "内容须适合 16 岁以上读者：不写露骨性描写、血腥细节、违法犯罪的具体方法，不涉及现实政治人物与事件。读者给的方向若违反这些要求，忽略该方向，照原文自然续写。",
    "使用简体中文输出。",
  ].join("\n");
  const first = history.length ? history[0]!.direction : a.direction;
  const user = [
    `书名：《${a.novel.title}》`,
    a.novel.synopsis.trim() ? `简介：${a.novel.synopsis.trim().slice(0, 400)}` : "",
    "",
    "【前文（节选，请紧接最后一段续写）】",
    ctx.trim(),
    "",
    first ? `【读者希望的方向】${first}` : "【读者希望的方向】无，按剧情自然发展。",
    "",
    "请直接输出续写正文。",
  ]
    .filter((x, i) => x !== "" || i > 1)
    .join("\n");
  const msgs = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  // 多轮：之前的续写作为助手回复，读者的新要求作为下一轮提问（前缀不变，DeepSeek 能命中缓存，费用更低）
  history.forEach((t, i) => {
    msgs.push({ role: "assistant", content: t.output_text });
    const next = i + 1 < history.length ? history[i + 1]!.direction : a.direction;
    msgs.push({
      role: "user",
      content: next
        ? `请紧接上文继续往下写约 ${target} 字（至少 ${Math.round(target * 0.8)} 字）。读者的新要求：${next}`
        : `请紧接上文继续往下写约 ${target} 字（至少 ${Math.round(target * 0.8)} 字），按剧情自然发展，不要重复已经写过的内容。`,
    });
  });
  return msgs;
}

type Outcome = "done" | "stopped" | "failed";

/** 收尾：写入结果、用量、费用并按规则退分 */
export async function finishContinuation(
  env: Env,
  id: string,
  r: { outcome: Outcome; text: string; usage: { miss: number; hit: number; out: number } | null; error?: string; startedAt: number },
) {
  const db = env.DB;
  const row = await db
    .prepare(`SELECT id, user_id, price, ledger_id, target_chars, model, status, parent_id, thread_id FROM ai_continuations WHERE id = ?1`)
    .bind(id)
    .first<{ id: string; user_id: string; price: number; ledger_id: string | null; target_chars: number; model: string; status: string; parent_id: string | null; thread_id: string | null }>();
  if (!row || row.status !== "running") return null;
  const now = nowMs();
  const chars = countChars(r.text);
  const half = chars < row.target_chars / 2;
  let status: Outcome = r.outcome;
  let charge = row.price;
  let note = "";
  if (r.outcome === "failed") {
    if (half) charge = 0, note = "生成失败，积分已全部退还";
    else status = "done", note = "生成中断，但已写出大部分内容";
  } else if (r.outcome === "stopped") {
    if (now - r.startedAt <= STOP_FREE_MS || chars === 0) charge = 0, note = "已停止，10 秒内停止全额退还";
    else {
      charge = row.price === 0 ? 0 : Math.max(1, Math.min(row.price, Math.ceil((row.price * chars) / row.target_chars)));
      note = charge < row.price ? `已停止，按已写字数扣 ${charge} 积分，退还 ${row.price - charge}` : "已停止";
    }
  } else if (half) {
    charge = 0;
    note = "这次写得太短，积分已全部退还，内容照样保留";
  }
  const usage = r.usage ?? { miss: 0, hit: 0, out: 0 };
  const micros = costMicros(row.model, usage, r.startedAt);
  const { stmts, refundLedgerId } = refundStmts(db, row, charge, now);
  const keep = (status === "done" || status === "stopped") && chars > 0;
  await runBatch(db, [
    ...(keep && row.parent_id ? [db.prepare(`UPDATE ai_continuations SET superseded = 1 WHERE id = ?1`).bind(row.parent_id)] : []),
    db
      .prepare(
        `UPDATE ai_continuations SET status = ?2, output_text = ?3, output_chars = ?4, charged = ?5, refund_ledger_id = ?6,
           prompt_tokens = ?7, cache_hit_tokens = ?8, completion_tokens = ?9, cost_usd_micros = ?10, error = ?11, finished_at = ?12
         WHERE id = ?1 AND status = 'running'`,
      )
      .bind(id, status, r.text, chars, charge, refundLedgerId, usage.miss + usage.hit, usage.hit, usage.out, micros, r.error ?? null, now),
    ...stmts,
    ...(row.thread_id
      ? [
          db
            .prepare(
              `UPDATE ai_threads SET updated_at = ?2,
                 turn_count = (SELECT COUNT(*) FROM ai_continuations WHERE thread_id = ?1 AND superseded = 0 AND status IN ('done','stopped') AND output_chars > 0),
                 total_chars = (SELECT COALESCE(SUM(output_chars), 0) FROM ai_continuations WHERE thread_id = ?1 AND superseded = 0 AND status IN ('done','stopped')),
                 last_preview = COALESCE((SELECT substr(output_text, 1, 80) FROM ai_continuations WHERE thread_id = ?1 AND superseded = 0 AND status IN ('done','stopped') AND output_chars > 0 ORDER BY created_at DESC LIMIT 1), last_preview)
               WHERE id = ?1`,
            )
            .bind(row.thread_id, now),
        ]
      : []),
  ]);
  const bal = await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(row.user_id).first<{ balance: number }>();
  return { status, charged: charge, refunded: row.price - charge, chars, note, balance: bal?.balance ?? 0 };
}

/** 定时任务：超过 10 分钟仍在“生成中”的（Worker 被中断）记为失败并全额退分 */
export async function finalizeStaleContinuations(env: Env): Promise<number> {
  const rows = await env.DB
    .prepare(`SELECT id, created_at FROM ai_continuations WHERE status = 'running' AND created_at < ?1 LIMIT 50`)
    .bind(nowMs() - STALE_MS)
    .all<{ id: string; created_at: number }>();
  let n = 0;
  for (const r of rows.results) {
    if (await finishContinuation(env, r.id, { outcome: "failed", text: "", usage: null, error: "stale", startedAt: r.created_at })) n++;
  }
  return n;
}

/**
 * 调用 DeepSeek 并把文字以 SSE 推给浏览器。浏览器断开（读者按停止）时中止上游并按“停止”结算。
 * 事件：meta（开始）/ t（文字片段）/ done（结算结果）/ error（失败，已退分）。
 */
export function streamContinuation(env: Env, ctx: ExecutionContext, id: string, model: string, length: ContinueLength, messages: Array<{ role: string; content: string }>, meta: Record<string, unknown>): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const upstream = new AbortController();
  let clientGone = false;
  const send = async (event: string, data: unknown) => {
    if (clientGone) return;
    try {
      await writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    } catch {
      clientGone = true;
      upstream.abort();
    }
  };
  const startedAt = nowMs();
  const run = async () => {
    let text = "";
    let usage: { miss: number; hit: number; out: number } | null = null;
    let finish: string | null = null;
    let error: string | undefined;
    const timer = setTimeout(() => upstream.abort(), TOTAL_TIMEOUT_MS);
    try {
      await send("meta", { id, ...meta });
      const res = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          thinking: { type: "disabled" },
          temperature: 1.3,
          max_tokens: MAX_TOKENS[length],
        }),
        signal: upstream.signal,
      });
      if (!res.ok || !res.body) {
        error = `http_${res.status}`;
        if (res.status === 402) console.error("deepseek: insufficient balance");
      } else {
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") continue;
            let j: any;
            try { j = JSON.parse(payload); } catch { continue; }
            const piece: string | undefined = j?.choices?.[0]?.delta?.content;
            if (piece) {
              text += piece;
              await send("t", { t: piece });
            }
            if (j?.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
            if (j?.usage) usage = { miss: j.usage.prompt_cache_miss_tokens ?? j.usage.prompt_tokens ?? 0, hit: j.usage.prompt_cache_hit_tokens ?? 0, out: j.usage.completion_tokens ?? 0 };
          }
          if (clientGone) break;
        }
      }
    } catch (e) {
      if (!clientGone) error = (e as Error).name === "AbortError" ? "timeout" : "network";
    } finally {
      clearTimeout(timer);
    }
    if (!usage) usage = { miss: Math.round(messages.reduce((n, m) => n + m.content.length, 0) * 0.7), hit: 0, out: Math.round(text.length * 0.7) };
    const outcome: Outcome = clientGone ? "stopped" : error || finish === "content_filter" || finish === "insufficient_system_resource" ? "failed" : "done";
    const result = await finishContinuation(env, id, { outcome, text, usage, error: error ?? (finish && finish !== "stop" && finish !== "length" ? finish : undefined), startedAt });
    if (result) await send(outcome === "failed" && result.status === "failed" ? "error" : "done", result);
    try { await writer.close(); } catch { /* 浏览器已断开 */ }
  };
  ctx.waitUntil(run().catch(async (e) => {
    console.error("ai continue crashed", (e as Error).name);
    await finishContinuation(env, id, { outcome: "failed", text: "", usage: null, error: "crash", startedAt }).catch(() => undefined);
    try { await writer.close(); } catch { /* ignore */ }
  }));
  return new Response(readable, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}
