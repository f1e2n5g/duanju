import { hmacSha256, timingSafeEqualStr } from "../lib/crypto";
import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireUser, requireStaff } from "../auth/session";
import { hasRole, requirePermission } from "../auth/authz";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { MINUTE } from "../lib/time";
import { secureRandom } from "../services/card-draw";
import { freePackPlan, packCards } from "./cards";
import { voucherCode } from "./rewards";
import { QUIZ_EVENT as EV, QUIZ_EVENT_1, testEventId,TIER_PRIZE, lotteryPayouts, prizeDefs, tiersOf, type IchibanTier, type PrizeDef, type QuizEventConfig } from "../../shared/quiz-event";

/**
 * 答题一番赏：
 *   GET  /quiz                         活动状态、今天剩几次、进行中的一局、我的签纸、奖池、中奖墙
 *   POST /quiz/attempts                开始一局（服务器抽题、打乱题序和选项）
 *   GET  /quiz/attempts/current        进行中的一局：当前题（断线 / 刷新后续答）
 *   POST /quiz/attempts/:id/answer     交当前题（每题只收第一次；计时以服务器为准）
 *   POST /quiz/tickets/tear            撕下一张签纸（按顺序；撕的那一刻按签箱剩余抽）
 *   GET  /quiz/vouchers/options        A 赏贴图券可选的贴图
 *   POST /quiz/tickets/:id/voucher     用 A 赏贴图券兑换一套贴图
 *   GET  /quiz/answers                 活动结束后公开全部题目的正确答案与解析
 *   GET  /quiz/history                 历届存档（总统计 + 我每届的成绩与奖）
 * 后台（rewards.manage）：GET /admin/quiz  参与、过关、签箱与发奖统计
 */
export const quizRoutes = new Hono<AppBindings>();
export const adminQuizRoutes = new Hono<AppBindings>();

// 读当下设定（测试会切换届次设定）
const startAt = () => Date.parse(EV.startsAt);
const endAt = () => Date.parse(EV.endsAt);
const revealAt = () => Date.parse(EV.revealAt);
const ticketExp = () => Date.parse(EV.ticketExpiresAt);
const graceMs = () => EV.graceSec * 1000;
const COUNTDOWN_MS = 2400;

interface QuestionRow { id: string; kind: string; time_limit_sec: number; scope_label: string; stem: string; options_json: string; answer_option_id: string; explanation: string; excl_group: string | null; batch: number; no: number }
interface Plan { q: string; o: string[] }
interface AttemptRow { id: string; user_id: string; status: string; plan_json: string; total: number; cur: number; q_started_at: number; correct: number; passed: number; rewarded: number; started_at: number; finished_at: number | null; bj_date: string }
interface TicketRow { id: string; event_id: string; user_id: string; batch_id: string; seq: number; status: string; expires_at: number; tier: IchibanTier | null; box_no: number | null; pity: number; prize_title: string | null; grant_ref: string | null; voucher_status: string | null; voucher_reward_id: string | null; voucher_redemption_id: string | null; torn_at: number | null; created_at: number }

const phase = (now: number) => (now < startAt() ? "before" : now >= endAt() ? "ended" : "live");
type Who = Parameters<typeof hasRole>[0] | undefined;
/** 站主预览期间：站主不受开始时间限制；其他人看到的仍是上一届（未撕签纸、A 赏券照常可用） */
const isOwner = (actor: Who) => hasRole(actor ?? null, "owner") || (!!actor?.userId && !!EV.previewUserIds?.includes(actor.userId));
const TEST_ID = () => testEventId(EV.id);

/**
 * 正式开始时：测试期间（开始时间以前）的局数、过关、签纸、签箱、彩票改挂到测试届次下，正式统计从 0 算；
 * 已发的积分、卡包、勋章不回收。可重复执行（只动开始前的纪录）。
 */
let resetDoneFor: string | null = null;
export async function resetPreviewData(db: D1Database): Promise<boolean> {
  if (!EV.ownerOnly || nowMs() < startAt() || resetDoneFor === EV.id) return false;
  const s = startAt(), id = EV.id, t = TEST_ID();
  const r = await db.batch([
    db.prepare(`UPDATE quiz_attempts SET event_id = ?2, status = CASE status WHEN 'active' THEN 'finished' ELSE status END, finished_at = COALESCE(finished_at, ?3) WHERE event_id = ?1 AND started_at < ?3`).bind(id, t, s),
    db.prepare(`UPDATE quiz_pass_rewards SET event_id = ?2 WHERE event_id = ?1 AND created_at < ?3`).bind(id, t, s),
    db.prepare(`UPDATE ichiban_tickets SET event_id = ?2 WHERE event_id = ?1 AND created_at < ?3`).bind(id, t, s),
    db.prepare(`UPDATE ichiban_boxes SET event_id = ?2 WHERE event_id = ?1 AND created_at < ?3`).bind(id, t, s),
    db.prepare(`UPDATE quiz_lottery_tickets SET event_id = ?2 WHERE event_id = ?1 AND created_at < ?3`).bind(id, t, s),
  ]);
  resetDoneFor = id;
  return r.some((x) => (x.meta.changes ?? 0) > 0);
}
/** 站主预览只到开始时间为止：到点自动对所有人开放 */
const previewOn = () => EV.ownerOnly && nowMs() < startAt();
const previewHidden = (actor: Who) => previewOn() && !isOwner(actor);
const phaseFor = (actor: Who, now: number) => (previewOn() ? (isOwner(actor) && now < endAt() ? "live" : "ended") : phase(now));
const evFor = (actor: Who): QuizEventConfig => (previewHidden(actor) ? QUIZ_EVENT_1 : EV);
const evById = (id: string): QuizEventConfig => (id === EV.id || id === TEST_ID() ? EV : QUIZ_EVENT_1);
const prizeOf = (ev: QuizEventConfig, t: IchibanTier): PrizeDef => prizeDefs(ev)[t] ?? { kind: "points", ...TIER_PRIZE[t], points: ev.cPoints };
/** 过关门槛：答对几题（不填＝全对） */
const passNeed = (ev: QuizEventConfig, total: number) => Math.min(total, ev.passCorrect ?? total);
/** 参加资格：活动开始前注册、邮箱已验证（站主不受限） */
async function eligibility(db: D1Database, actor: Who & { userId: string }, ev: QuizEventConfig): Promise<string | null> {
  if (!ev.requireVerifiedBefore || isOwner(actor)) return null;
  const u = await db.prepare(`SELECT created_at, email_verified_at FROM users WHERE id = ?1`).bind(actor.userId).first<{ created_at: number; email_verified_at: number | null }>();
  if (!u) return "账号不存在";
  if (u.created_at >= Date.parse(ev.startsAt)) return "本届只限活动开始前注册的账号参加";
  if (!u.email_verified_at) return "请先在「我的」完成邮箱验证，再来参加挑战";
  return null;
}
const shuffle = <T,>(a: T[]) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(secureRandom() * (i + 1)); [b[i], b[j]] = [b[j]!, b[i]!]; } return b; };

let bankCache: { at: number; ev: string; rows: QuestionRow[] } | null = null;
async function bank(db: D1Database) {
  if (bankCache && bankCache.ev === EV.id && nowMs() - bankCache.at < 60_000) return bankCache.rows;
  const rows = (await db.prepare(`SELECT * FROM quiz_questions WHERE event_id = ?1 ORDER BY batch, no`).bind(EV.id).all<QuestionRow>()).results;
  bankCache = { at: nowMs(), ev: EV.id, rows };
  return rows;
}

/** 抽题：不放回抽 count 题；同一排除组最多 1 题；题序、选项顺序都打乱 */
export function drawPlan(rows: Pick<QuestionRow, "id" | "excl_group" | "options_json">[], count: number): Plan[] {
  const used = new Set<string>();
  const out: Plan[] = [];
  for (const q of shuffle(rows)) {
    if (out.length >= count) break;
    if (q.excl_group) { if (used.has(q.excl_group)) continue; used.add(q.excl_group); }
    out.push({ q: q.id, o: shuffle((JSON.parse(q.options_json) as { id: string }[]).map((x) => x.id)) });
  }
  return out;
}

const limitMs = (q: QuestionRow) => q.time_limit_sec * 1000;
interface Opt { id: string; text: string; img?: string; px?: number; py?: number; fit?: string }
const LETTERS = ["A", "B", "C", "D"];

/** 发给前端的题目：不含答案；选项只给打乱后的位置，用位置作答 */
function questionView(a: AttemptRow, rows: Map<string, QuestionRow>, now: number) {
  const plan = JSON.parse(a.plan_json) as Plan[];
  const p = plan[a.cur]!;
  const q = rows.get(p.q)!;
  const opts = new Map((JSON.parse(q.options_json) as Opt[]).map((o) => [o.id, o]));
  return {
    idx: a.cur, total: a.total, kind: q.kind, scope_label: q.scope_label, stem: q.stem,
    options: p.o.map((id, i) => {
      const o = opts.get(id);
      // 看图题：图片走受控网址（网址不含对错资讯）
      const img = o?.img ? { img_url: `/api/v1/quiz/img/${q.id}/${id}`, full_url: `/api/v1/quiz/img/${q.id}/${id}?full=1`, px: o.px ?? 50, py: o.py ?? 50, fit: o.fit === "contain" ? "contain" : "cover" } : {};
      return { pos: i, letter: LETTERS[i], text: o?.text ?? "", ...img };
    }),
    time_limit_sec: q.time_limit_sec,
    deadline_at: iso(a.q_started_at + limitMs(q)), server_now: iso(now),
  };
}

/** 离开期间超时的题：按时间顺序自动判为超时，下一题从上一题到期时开始算 */
async function catchUp(db: D1Database, a: AttemptRow, rows: Map<string, QuestionRow>, now: number): Promise<AttemptRow> {
  if (a.status !== "active") return a;
  const plan = JSON.parse(a.plan_json) as Plan[];
  let cur = a.cur, startedAt = a.q_started_at;
  const stmts: D1PreparedStatement[] = [];
  while (cur < a.total) {
    const q = rows.get(plan[cur]!.q)!;
    const expire = startedAt + limitMs(q) + graceMs();
    if (now <= expire) break;
    stmts.push(db.prepare(`INSERT OR IGNORE INTO quiz_answers (attempt_id, idx, question_id, chosen, correct, timed_out, elapsed_ms, created_at) VALUES (?1, ?2, ?3, NULL, 0, 1, ?4, ?5)`)
      .bind(a.id, cur, q.id, expire - startedAt, now));
    cur++;
    startedAt = expire;
  }
  if (!stmts.length) return a;
  const done = cur >= a.total;
  stmts.push(db.prepare(`UPDATE quiz_attempts SET cur = ?3, q_started_at = ?4, status = ?5, finished_at = ?6 WHERE id = ?1 AND cur = ?2 AND status = 'active'`)
    .bind(a.id, a.cur, cur, startedAt, done ? "finished" : "active", done ? now : null));
  await runBatch(db, stmts);
  return { ...a, cur, q_started_at: startedAt, status: done ? "finished" : "active", finished_at: done ? now : null };
}

const activeAttempt = (db: D1Database, userId: string) =>
  db.prepare(`SELECT * FROM quiz_attempts WHERE user_id = ?1 AND event_id = ?2 AND status = 'active'`).bind(userId, EV.id).first<AttemptRow>();
const attemptsToday = async (db: D1Database, userId: string, now: number) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM quiz_attempts WHERE user_id = ?1 AND event_id = ?2 AND bj_date = ?3`).bind(userId, EV.id, businessDate(now)).first<number>("n")) ?? 0;
const hasPassReward = async (db: D1Database, userId: string) =>
  !!(await db.prepare(`SELECT 1 FROM quiz_pass_rewards WHERE event_id = ?1 AND user_id = ?2`).bind(EV.id, userId).first());

type BoxRow = { box_no: number; a_left: number; b_left: number; c_left: number; d_left: number };
const boxLeft = (b: BoxRow): Record<IchibanTier, number> => ({ A: b.a_left, B: b.b_left, C: b.c_left, D: b.d_left ?? 0 });
async function currentBox(db: D1Database, ev: QuizEventConfig = EV): Promise<BoxRow> {
  for (let i = 0; i < 3; i++) {
    const b = await db.prepare(`SELECT * FROM ichiban_boxes WHERE event_id = ?1 ORDER BY box_no DESC LIMIT 1`).bind(ev.id).first<BoxRow>();
    if (b && b.a_left + b.b_left + b.c_left + (b.d_left ?? 0) > 0) return b;
    // 不补箱的届次：抽完就停在空箱（之后过关发保底奖）
    if (b && ev.refill === false) return b;
    // 这一箱撕完了：自动开新箱（并发时只会开出一箱）
    const next = (b?.box_no ?? 0) + 1;
    await db.prepare(`INSERT OR IGNORE INTO ichiban_boxes (event_id, box_no, a_left, b_left, c_left, d_left, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
      .bind(ev.id, next, ev.box.A, ev.box.B, ev.box.C, ev.box.D ?? 0, nowMs()).run();
  }
  throw new AppError("INTERNAL_ERROR");
}

const maskName = (n: string) => { const s = [...n.trim()]; if (s.length <= 1) return `${s[0] ?? "*"}***`; return `${s[0]}***${s[s.length - 1]}`; };

function ticketView(t: TicketRow) {
  const def = t.tier ? prizeOf(evById(t.event_id), t.tier) : null;
  const voucher = def?.kind === "sticker_voucher" || def?.kind === "pack_choice";
  const used = t.voucher_status === "used";
  const expired = voucher && !used && t.expires_at < nowMs();
  const packId = t.grant_ref?.startsWith("cpk_") ? t.grant_ref : t.voucher_redemption_id?.startsWith("cpk_") ? t.voucher_redemption_id : null;
  return {
    id: t.id, batch_id: t.batch_id, seq: t.seq, status: t.status, expires_at: iso(t.expires_at), tier: t.tier, pity: !!t.pity,
    prize: t.tier ? (t.prize_title ?? def!.name) : null, box_no: t.box_no, torn_at: iso(t.torn_at), created_at: iso(t.created_at),
    grant_status: !t.tier ? null : voucher ? (used ? (def!.kind === "pack_choice" ? "已领取" : "已兑换") : expired ? "已过期" : "未使用") : "已到账",
    // 还要会员动手的奖：选贴图 / 选卡包
    action: voucher && !used && !expired ? def!.kind : null,
    pack_choices: def?.kind === "pack_choice" ? def.series : null,
    pack_id: packId,
  };
}

// ── 满分彩票：公开开奖 ─────────────────────────────────────────
// 活动前产生随机种子，只公布 SHA-256；开奖时公开种子。
// 排名：每张彩票算 SHA-256(种子 + ":" + 序号)，由小到大排序，第 1 个就是第 1 名。任何人都能自行验证。
interface DrawRow { event_id: string; seed: string; seed_hash: string; created_at: number; drawn_at: number | null; tickets: number | null; pot: number | null }
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const sha256hex = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const drawRow = (db: D1Database, ev: QuizEventConfig) => db.prepare(`SELECT * FROM quiz_lottery_draws WHERE event_id = ?1`).bind(ev.id).first<DrawRow>();

/** 取开奖纪录：没有就产生种子；过了开奖时间还没开就当场开（重复呼叫只会开一次） */
export async function lotteryDraw(db: D1Database, ev: QuizEventConfig = EV): Promise<DrawRow | null> {
  if (!ev.lottery) return null;
  let d = await drawRow(db, ev);
  if (!d) {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    const seed = hex(b);
    await db.prepare(`INSERT OR IGNORE INTO quiz_lottery_draws (event_id, seed, seed_hash, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(ev.id, seed, await sha256hex(seed), nowMs()).run();
    d = (await drawRow(db, ev))!;
  }
  if (!d.drawn_at && nowMs() >= Date.parse(ev.lottery.drawAt)) {
    await runDraw(db, ev, d);
    d = (await drawRow(db, ev))!;
  }
  return d;
}

async function lotteryOrder(db: D1Database, ev: QuizEventConfig, seed: string) {
  const tix = (await db.prepare(`SELECT user_id, serial FROM quiz_lottery_tickets WHERE event_id = ?1`).bind(ev.id).all<{ user_id: string; serial: number }>()).results;
  const keyed = await Promise.all(tix.map(async (t) => ({ ...t, key: await sha256hex(`${seed}:${t.serial}`) })));
  return keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.serial - b.serial));
}

async function runDraw(db: D1Database, ev: QuizEventConfig, d: DrawRow) {
  const order = await lotteryOrder(db, ev, d.seed);
  const pay = lotteryPayouts(ev.lottery!, order.length);
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE quiz_lottery_draws SET drawn_at = ?2, tickets = ?3, pot = ?4 WHERE event_id = ?1 AND drawn_at IS NULL`).bind(ev.id, now, order.length, order.length ? pay.pot : 0),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ];
  pay.ranks.forEach((pts, i) => {
    const t = order[i]!;
    const lid = newId("pl");
    stmts.push(
      db.prepare(`INSERT INTO quiz_lottery_wins (event_id, rank, user_id, serial, points, ledger_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(ev.id, i + 1, t.user_id, t.serial, pts, lid, now),
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(t.user_id, now),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
        .bind(lid, t.user_id, pts, `quiz-lottery:${ev.id}:${t.user_id}`, `${ev.title} · 满分彩票第 ${i + 1} 名`, now),
      db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/quiz', ?5, ?6)`)
        .bind(newId("ntf"), t.user_id, `满分彩票中奖：第 ${i + 1} 名 +${pts} 积分`, `你的 ${String(t.serial).padStart(4, "0")} 号彩票在「${ev.heading}」开奖中排第 ${i + 1} 名，积分已到账。`, `quiz-lottery:${ev.id}`, now),
    );
  });
  try { await runBatch(db, stmts); } catch (e) {
    // 同时有两个请求开奖：只有一个成功
    if (!(e instanceof AppError && e.code === "INVALID_STATE_TRANSITION")) throw e;
  }
}

async function lotteryView(db: D1Database, ev: QuizEventConfig, userId: string | null) {
  if (!ev.lottery) return null;
  const d = (await lotteryDraw(db, ev))!;
  const n = d.drawn_at ? d.tickets ?? 0 : ((await db.prepare(`SELECT COUNT(*) AS n FROM quiz_lottery_tickets WHERE event_id = ?1`).bind(ev.id).first<number>("n")) ?? 0);
  const pay = lotteryPayouts(ev.lottery, n);
  const mine = userId ? await db.prepare(`SELECT serial FROM quiz_lottery_tickets WHERE event_id = ?1 AND user_id = ?2`).bind(ev.id, userId).first<number>("serial") : null;
  let wins: { rank: number; name: string; serial: number; points: number; me: boolean }[] = [];
  let order: number[] = [];
  if (d.drawn_at) {
    wins = (await db.prepare(`SELECT w.rank, w.serial, w.points, w.user_id, COALESCE(pi.display_name, u.login_name) AS name FROM quiz_lottery_wins w JOIN users u ON u.id = w.user_id
        LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE w.event_id = ?1 ORDER BY w.rank`).bind(ev.id).all<{ rank: number; serial: number; points: number; user_id: string; name: string }>()).results
      .map((w) => ({ rank: w.rank, name: maskName(w.name), serial: w.serial, points: w.points, me: w.user_id === userId }));
    order = (await lotteryOrder(db, ev, d.seed)).map((t) => t.serial);
  }
  const L = ev.lottery;
  return {
    draw_at: L.drawAt, seed_hash: d.seed_hash, seed_published_at: iso(d.created_at), drawn: !!d.drawn_at, seed: d.drawn_at ? d.seed : null,
    tickets: n, pot: d.drawn_at ? d.pot ?? 0 : pay.pot, winners: pay.winners,
    payouts: { first: pay.ranks[0] ?? 0, second: pay.ranks[1] ?? 0, third: pay.ranks[2] ?? 0, rest_each: pay.restEach },
    rule: { base: L.base, per_ticket: L.perTicket, cap: L.cap, top: L.top, rest_share: L.restShare, top_ratio: L.topRatio },
    my_serial: mine ?? null, wins, order,
  };
}

quizRoutes.get("/quiz/lottery", async (c) => {
  const actor = c.get("actor");
  const v = await lotteryView(c.env.DB, evFor(actor), actor?.userId ?? null);
  if (!v) throw new AppError("RESOURCE_NOT_FOUND");
  return ok(c, v);
});

// ── 活动状态 ───────────────────────────────────────────────────
quizRoutes.get("/quiz", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  await resetPreviewData(db);
  const now = nowMs();
  // 站主预览期间：其他人看到的是上一届（已结束），未撕签纸与 A 赏券照常可用
  const ev = evFor(actor);
  const current = ev.id === EV.id;
  const [box, feed, stats] = await Promise.all([
    currentBox(db, ev),
    db.prepare(`SELECT t.tier, t.prize_title, t.torn_at, COALESCE(pi.display_name, u.login_name) AS name FROM ichiban_tickets t JOIN users u ON u.id = t.user_id
        LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE t.event_id = ?1 AND t.tier IN ('A','B') ORDER BY t.torn_at DESC LIMIT 30`).bind(ev.id)
      .all<{ tier: IchibanTier; prize_title: string | null; torn_at: number; name: string }>(),
    db.prepare(`SELECT (SELECT COUNT(*) FROM quiz_pass_rewards WHERE event_id = ?1) AS passed, (SELECT COUNT(DISTINCT user_id) FROM quiz_attempts WHERE event_id = ?1) AS players`).bind(ev.id).first<{ passed: number; players: number }>(),
  ]);
  let me = null;
  if (actor) {
    let act: AttemptRow | null = null;
    if (current) {
      const rows = new Map((await bank(db)).map((q) => [q.id, q]));
      act = await activeAttempt(db, actor.userId);
      if (act) act = await catchUp(db, act, rows, now);
    }
    const [used, passed, tickets] = await Promise.all([
      current ? attemptsToday(db, actor.userId, now) : Promise.resolve(0),
      db.prepare(`SELECT 1 FROM quiz_pass_rewards WHERE event_id = ?1 AND user_id = ?2`).bind(ev.id, actor.userId).first().then((x) => !!x),
      // 新一届开始后，上一届没撕完的签纸也一起列出、照样能撕
      db.prepare(`SELECT * FROM ichiban_tickets WHERE user_id = ?1 AND (event_id = ?2 OR (event_id = ?3 AND status = 'unused') OR (event_id = ?4 AND status <> 'unused')) ORDER BY created_at DESC, seq LIMIT 200`).bind(actor.userId, ev.id, QUIZ_EVENT_1.id, current ? TEST_ID() : "-").all<TicketRow>(),
    ]);
    const best = await db.prepare(`SELECT MAX(correct) AS n FROM quiz_attempts WHERE user_id = ?1 AND event_id = ?2 AND status = 'finished'`).bind(actor.userId, ev.id).first<number>("n");
    me = {
      attempts_today: used, attempts_left: current ? Math.max(0, ev.attemptsPerDay - used) : 0, passed, best: best ?? null,
      ineligible: current ? await eligibility(db, actor, ev) : null,
      active: act && act.status === "active" ? { id: act.id, idx: act.cur, total: act.total } : null,
      tickets_unused: tickets.results.filter((t) => t.status === "unused" && t.expires_at > now).length,
      tickets: tickets.results.map(ticketView),
    };
  }
  return ok(c, {
    event: { id: ev.id, title: ev.title, heading: ev.heading, edition: ev.edition, badge_name: ev.badgeName, bank_size: ev.bankSize, picture: ev.picture,
      preview: current && previewOn(), starts_at: ev.startsAt, ends_at: ev.endsAt, reveal_at: ev.revealAt, question_count: ev.questionCount, attempts_per_day: ev.attemptsPerDay,
      pass_points: ev.passPoints, pass_tickets: ev.passTickets, ticket_expires_at: ev.ticketExpiresAt, pass_correct: passNeed(ev, ev.questionCount),
      refill: ev.refill !== false, fallback_tier: ev.fallbackTier ?? null, require_verified: !!ev.requireVerifiedBefore,
      phase: current ? phaseFor(actor, now) : "ended", revealed: now >= Date.parse(ev.revealAt) },
    server_now: iso(now),
    box: { box_no: box.box_no, size: tiersOf(ev).reduce((n, t) => n + (ev.box[t] ?? 0), 0), left: boxLeft(box), per_box: ev.box },
    tiers: tiersOf(ev),
    prizes: Object.fromEntries(tiersOf(ev).map((t) => { const p = prizeOf(ev, t); return [t, { name: p.name, desc: p.desc, kind: p.kind }]; })),
    lottery: await lotteryView(db, ev, actor?.userId ?? null),
    feed: feed.results.map((f) => ({ tier: f.tier, prize: f.prize_title ?? prizeOf(ev, f.tier).name, name: maskName(f.name), at: iso(f.torn_at) })),
    stats: stats ?? { passed: 0, players: 0 },
    me,
  });
});

// ── 看图题的选项图（裁切图 / ?full=1 完整图）：站主预览期间只给站主，公开后开赛才给 ──
quizRoutes.get("/quiz/img/:qid/:opt", async (c) => {
  const actor = c.get("actor");
  if (previewHidden(actor) || (!previewOn() && nowMs() < startAt() && !isOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  const q = (await bank(c.env.DB)).find((x) => x.id === c.req.param("qid"));
  const o = q && (JSON.parse(q.options_json) as Opt[]).find((x) => x.id === c.req.param("opt"));
  if (!o?.img || !/^Q\d{3}_[A-D]$/.test(o.img)) throw new AppError("RESOURCE_NOT_FOUND");
  const obj = await c.env.MEDIA_BUCKET.get(`quiz/pic2612/${c.req.query("full") ? "full" : "f"}/${o.img}.jpg`);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  c.header("Content-Type", "image/jpeg");
  c.header("Cache-Control", "private, max-age=86400");
  return c.body(obj.body);
});

// Prepare the draw without creating an attempt or starting its clock.
quizRoutes.get("/quiz/prepare", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const now = nowMs();
  if (phaseFor(actor, now) !== "live") throw new AppError("REWARD_UNAVAILABLE");
  const bad = await eligibility(db, actor, EV);
  if (bad) throw new AppError("PERMISSION_DENIED", { user_message: bad });
  await resetPreviewData(db);
  const used = await attemptsToday(db, actor.userId, now);
  const active = await activeAttempt(db, actor.userId);
  if (!active && used >= EV.attemptsPerDay) throw new AppError("RATE_LIMITED");
  const plan: Plan[] = active ? JSON.parse(active.plan_json) : drawPlan(await bank(db), EV.questionCount);
  const payload = JSON.stringify([EV.id, businessDate(now), used, previewOn(), active?.id ?? null, plan]);
  const signature = await hmacSha256(c.env.SESSION_SIGNING_KEY, "quiz-prepare:" + actor.userId + ":" + payload);
  const images = plan.slice(active?.cur ?? 0).flatMap(p => p.o.flatMap(id => {
    const url = "/api/v1/quiz/img/" + p.q + "/" + id;
    return [url, url + "?full=1"];
  }));
  c.header("Cache-Control", "no-store");
  return ok(c, { images, payload, signature });
});

// ── 开始一局 ───────────────────────────────────────────────────
quizRoutes.post("/quiz/attempts", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  await resetPreviewData(db);
  const now = nowMs();
  const rows = new Map((await bank(db)).map((q) => [q.id, q]));
  const prepared = c.req.header("content-type")?.includes("application/json") ? await c.req.json().catch(() => ({})) : {};
  function verifyResume(a: AttemptRow) {
    if (prepared?.payload !== undefined) {
      let same = false;
      try { same = JSON.stringify(JSON.parse(prepared.payload)[5]) === a.plan_json; } catch {}
      if (!same) throw new AppError("REWARD_UNAVAILABLE", { user_message: "另一页已开始挑战，请重新准备本局图片" });
    }
  }
  let act = await activeAttempt(db, actor.userId);
  if (act) act = await catchUp(db, act, rows, now);
  if (act && act.status === "active") verifyResume(act);
  if (act && act.status === "active") return ok(c, { attempt_id: act.id, question: questionView(act, rows, now), resumed: true });
  const ph = phaseFor(actor, now);
  if (ph !== "live") throw new AppError("REWARD_UNAVAILABLE", { reason: `event_${ph}`, user_message: ph === "before" ? "活动还没开始" : "活动已结束" });
  const bad = await eligibility(db, actor, EV);
  if (bad) throw new AppError("PERMISSION_DENIED", { reason: "quiz_ineligible", user_message: bad });
  await rateLimit(db, `quiz:${actor.userId}`, 10, 10 * MINUTE, { reason: "quiz_rate", user_message: "操作太频繁，稍后再试" });
  const used = await attemptsToday(db, actor.userId, now);
  if (used >= EV.attemptsPerDay) throw new AppError("RATE_LIMITED", { reason: "quiz_daily_limit", user_message: `今天的 ${EV.attemptsPerDay} 次挑战已用完，明天 0 点再来` });
  let plan: Plan[];
  if (prepared?.payload !== undefined) {
    const { payload, signature } = prepared;
    const stale = () => new AppError("REWARD_UNAVAILABLE", { user_message: "挑战状态已更新，请重新准备图片" });
    if (typeof payload !== "string" || typeof signature !== "string" || payload.length > 30000) throw stale();
    const expected = await hmacSha256(c.env.SESSION_SIGNING_KEY, "quiz-prepare:" + actor.userId + ":" + payload);
    if (!timingSafeEqualStr(expected, signature)) throw stale();
    const [event, day, ordinal, preview, activeId, draw] = JSON.parse(payload);
    if (event !== EV.id || day !== businessDate(now) || ordinal !== used || preview !== previewOn() || activeId) throw stale();
    plan = draw;
  } else {
    plan = drawPlan([...rows.values()], EV.questionCount);
  }
  const id = newId("qa");
  const day = businessDate(now);
  try {
    await runBatch(db, [
      guardSql(db, "RATE_LIMITED", `(SELECT COUNT(*) FROM quiz_attempts WHERE user_id = ?2 AND event_id = ?3 AND bj_date = ?4) < ?5`, actor.userId, EV.id, day, EV.attemptsPerDay),
      // 第 1 题从「3、2、1、开始」倒数结束才起算
      db.prepare(`INSERT INTO quiz_attempts (id, event_id, user_id, bj_date, status, plan_json, total, cur, q_started_at, started_at) VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, 0, ?7, ?8)`)
        .bind(id, EV.id, actor.userId, day, JSON.stringify(plan), plan.length, now + COUNTDOWN_MS, now),
    ]);
  } catch (e) {
    // 两个分页同时开局：唯一索引挡下，回到已开的那一局
    const again = await activeAttempt(db, actor.userId);
    if (again) verifyResume(again);
    if (again) return ok(c, { attempt_id: again.id, question: questionView(again, rows, nowMs()), resumed: true });
    throw e;
  }
  const a = (await db.prepare(`SELECT * FROM quiz_attempts WHERE id = ?1`).bind(id).first<AttemptRow>())!;
  return ok(c, { attempt_id: id, question: questionView(a, rows, now), resumed: false }, 201);
});

quizRoutes.get("/quiz/attempts/current", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const now = nowMs();
  const rows = new Map((await bank(db)).map((q) => [q.id, q]));
  let act = await activeAttempt(db, actor.userId);
  if (act) act = await catchUp(db, act, rows, now);
  if (!act || act.status !== "active") return ok(c, { attempt_id: null, question: null });
  return ok(c, { attempt_id: act.id, question: questionView(act, rows, now) });
});

// ── 作答 ──────────────────────────────────────────────────────
const AnswerBody = z.object({ idx: z.number().int().min(0).max(100), pos: z.number().int().min(0).max(3).nullable() }).strict();

quizRoutes.post("/quiz/attempts/:id/answer", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, AnswerBody);
  const db = c.env.DB;
  const now = nowMs();
  const rows = new Map((await bank(db)).map((q) => [q.id, q]));
  let a = await db.prepare(`SELECT * FROM quiz_attempts WHERE id = ?1 AND user_id = ?2`).bind(c.req.param("id"), actor.userId).first<AttemptRow>();
  if (!a) throw new AppError("RESOURCE_NOT_FOUND");
  // 这一题已经交过（重复提交 / 网络重试）：返回第一次的结果
  const prev = await db.prepare(`SELECT correct, timed_out FROM quiz_answers WHERE attempt_id = ?1 AND idx = ?2`).bind(a.id, body.idx).first<{ correct: number; timed_out: number }>();
  if (prev) return ok(c, await afterAnswer(db, c.env, actor.userId, a.id, rows, { correct: !!prev.correct, timed_out: !!prev.timed_out, replay: true }));
  if (a.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { reason: "attempt_finished", user_message: "这一局已经结束" });
  if (body.idx !== a.cur) {
    a = await catchUp(db, a, rows, now);
    const p2 = await db.prepare(`SELECT correct, timed_out FROM quiz_answers WHERE attempt_id = ?1 AND idx = ?2`).bind(a.id, body.idx).first<{ correct: number; timed_out: number }>();
    if (p2) return ok(c, await afterAnswer(db, c.env, actor.userId, a.id, rows, { correct: !!p2.correct, timed_out: !!p2.timed_out, replay: true }));
    throw new AppError("VALIDATION_FAILED", { reason: "wrong_question", user_message: "题目已经换了，请刷新" });
  }
  const plan = JSON.parse(a.plan_json) as Plan[];
  const p = plan[a.cur]!;
  const q = rows.get(p.q)!;
  const elapsed = now - a.q_started_at;
  const timedOut = body.pos === null || elapsed > limitMs(q) + graceMs();
  const chosen = body.pos === null ? null : p.o[body.pos]!;
  const correct = !timedOut && chosen === q.answer_option_id;
  // 超时的题，下一题从这题到期时开始算（和离线补判一致）
  const nextStart = timedOut && body.pos !== null ? a.q_started_at + limitMs(q) + graceMs() : now;
  const done = a.cur + 1 >= a.total;
  await runBatch(db, [
    db.prepare(`INSERT INTO quiz_answers (attempt_id, idx, question_id, chosen, correct, timed_out, elapsed_ms, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(a.id, a.cur, q.id, timedOut ? null : chosen, correct ? 1 : 0, timedOut ? 1 : 0, elapsed, now),
    db.prepare(`UPDATE quiz_attempts SET cur = cur + 1, q_started_at = ?3, correct = correct + ?4, status = ?5, finished_at = ?6 WHERE id = ?1 AND cur = ?2 AND status = 'active'`)
      .bind(a.id, a.cur, nextStart, correct ? 1 : 0, done ? "finished" : "active", done ? now : null),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  return ok(c, await afterAnswer(db, c.env, actor.userId, a.id, rows, { correct, timed_out: timedOut, replay: false }));
});

/** 交卷后：还有题就给下一题；全部答完就结算（全对且没领过：+50 积分 + 5 张签纸） */
async function afterAnswer(db: D1Database, env: AppBindings["Bindings"], userId: string, attemptId: string, rows: Map<string, QuestionRow>, r: { correct: boolean; timed_out: boolean; replay: boolean }) {
  void env;
  const now = nowMs();
  let a = (await db.prepare(`SELECT * FROM quiz_attempts WHERE id = ?1`).bind(attemptId).first<AttemptRow>())!;
  a = await catchUp(db, a, rows, now);
  if (a.status === "active") return { ...r, next: questionView(a, rows, now), result: null };
  return { ...r, next: null, result: await settle(db, userId, a) };
}

async function settle(db: D1Database, userId: string, a: AttemptRow) {
  const need = passNeed(EV, a.total);
  const passed = a.correct >= need;
  const perfect = a.correct >= a.total;
  const splitRules = need < a.total || !!EV.lottery;
  let rewarded = !!a.rewarded;
  if (passed && !a.passed) await db.prepare(`UPDATE quiz_attempts SET passed = 1 WHERE id = ?1`).bind(a.id).run();
  if (passed && !rewarded && !(await hasPassReward(db, userId))) {
    const now = nowMs();
    const ledgerId = newId("pl");
    const batchId = newId("ib");
    const label = splitRules ? `答对 ${need} 题以上` : `${EV.questionCount} 题全对`;
    const stmts: D1PreparedStatement[] = [
      db.prepare(`INSERT INTO quiz_pass_rewards (event_id, user_id, attempt_id, ledger_id, batch_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(EV.id, userId, a.id, ledgerId, batchId, now),
      db.prepare(`UPDATE quiz_attempts SET rewarded = 1 WHERE id = ?1`).bind(a.id),
      db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/quiz', ?5, ?6)`)
        .bind(newId("ntf"), userId, EV.passPoints ? `答题过关 +${EV.passPoints} 积分` : `答题过关：获得一番赏`,
          `${label}，获得一番赏签纸 ${EV.passTickets} 张${splitRules ? "" : `与「${EV.badgeName}」勋章`}，快去撕开看看！`, `quiz-pass:${EV.id}`, now),
    ];
    if (EV.passPoints > 0) stmts.push(
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(userId, now),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
        .bind(ledgerId, userId, EV.passPoints, `quiz-pass:${EV.id}:${userId}`, `${EV.title} · ${label}`, now),
    );
    // 第一届：全对即得勋章（新规则改成满分时发）
    if (!splitRules) stmts.push(db.prepare(`INSERT OR IGNORE INTO achievement_grants (badge_id, user_id) SELECT id, ?2 FROM achievement_badges WHERE id = ?1`).bind(EV.badgeId, userId));
    for (let i = 1; i <= EV.passTickets; i++) {
      stmts.push(db.prepare(`INSERT INTO ichiban_tickets (id, event_id, user_id, batch_id, seq, status, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'unused', ?6, ?7)`)
        .bind(newId("ibt"), EV.id, userId, batchId, i, ticketExp(), now));
    }
    try { await runBatch(db, stmts); rewarded = true; } catch (e) {
      // 并发交卷：主键挡下重复发奖
      if (!(await hasPassReward(db, userId))) throw e;
    }
  }
  // 满分彩票：每人每届 1 张（序号依先后），并得届次勋章；开奖后不再发
  let lotterySerial: number | null = null;
  let lotteryNew = false;
  if (perfect && EV.lottery) {
    const mine = () => db.prepare(`SELECT serial FROM quiz_lottery_tickets WHERE event_id = ?1 AND user_id = ?2`).bind(EV.id, userId).first<number>("serial");
    lotterySerial = (await mine()) ?? null;
    if (lotterySerial == null) {
      await lotteryDraw(db, EV);
      const now = nowMs();
      try {
        await runBatch(db, [
          guardSql(db, "REWARD_UNAVAILABLE", `NOT EXISTS (SELECT 1 FROM quiz_lottery_draws WHERE event_id = ?2 AND drawn_at IS NOT NULL)`, EV.id),
          db.prepare(`INSERT INTO quiz_lottery_tickets (event_id, user_id, serial, attempt_id, created_at) SELECT ?1, ?2, COALESCE(MAX(serial), 0) + 1, ?3, ?4 FROM quiz_lottery_tickets WHERE event_id = ?1`)
            .bind(EV.id, userId, a.id, now),
          db.prepare(`INSERT OR IGNORE INTO achievement_grants (badge_id, user_id) SELECT id, ?2 FROM achievement_badges WHERE id = ?1`).bind(EV.badgeId, userId),
          db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/quiz', ?5, ?6)`)
            .bind(newId("ntf"), userId, `满分！获得彩票 1 张`, `另得「${EV.badgeName}」勋章。彩票在 ${EV.lottery.drawAt.slice(5, 10).replace("-", "/")} 21:00 公开开奖，记得回来看结果。`, `quiz-lottery-ticket:${EV.id}`, now),
        ]);
        lotteryNew = true;
      } catch (e) {
        // 同时交卷 / 序号撞号：重试一次；已开奖就不发
        if (e instanceof AppError && e.code === "REWARD_UNAVAILABLE") { /* 已开奖 */ }
        else if (!(await mine())) {
          try {
            await db.prepare(`INSERT INTO quiz_lottery_tickets (event_id, user_id, serial, attempt_id, created_at) SELECT ?1, ?2, COALESCE(MAX(serial), 0) + 1, ?3, ?4 FROM quiz_lottery_tickets WHERE event_id = ?1`).bind(EV.id, userId, a.id, nowMs()).run();
            lotteryNew = true;
          } catch { /* 交给下一次 */ }
        }
      }
      lotterySerial = (await mine()) ?? null;
    }
  }
  const timeouts = (await db.prepare(`SELECT COUNT(*) AS n FROM quiz_answers WHERE attempt_id = ?1 AND timed_out = 1`).bind(a.id).first<number>("n")) ?? 0;
  const used = await attemptsToday(db, userId, nowMs());
  return {
    correct: a.correct, total: a.total, passed, timeouts, rewarded, need, perfect,
    lottery: EV.lottery ? { serial: lotterySerial, new: lotteryNew } : null,
    points: rewarded ? EV.passPoints : 0, tickets: rewarded ? EV.passTickets : 0,
    already_rewarded: passed && !rewarded,
    attempts_left: (previewOn() ? nowMs() < endAt() : phase(nowMs()) === "live") ? Math.max(0, EV.attemptsPerDay - used) : 0,
  };
}

// ── 一番赏：撕签纸 ─────────────────────────────────────────────
function pickTier(left: Record<IchibanTier, number>, only: IchibanTier[]): IchibanTier | null {
  const pool = only.filter((t) => left[t] > 0);
  const sum = pool.reduce((s, t) => s + left[t], 0);
  if (!sum) return null;
  let x = secureRandom() * sum;
  for (const t of pool) { x -= left[t]; if (x < 0) return t; }
  return pool[pool.length - 1]!;
}

quizRoutes.post("/quiz/tickets/tear", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  await resetPreviewData(db);
  await rateLimit(db, `ichiban:${actor.userId}`, 60, 10 * MINUTE, { reason: "tear_rate", user_message: "撕得太快了，休息一下" });
  for (let attempt = 0; attempt < 4; attempt++) {
    const now = nowMs();
    // 按顺序撕：最早那批的下一张
    // 撕的是自己当前看得到的那一届的签纸（站主预览期间，其他人撕的是上一届剩下的签纸）
    const seen = evFor(c.get("actor"));
    // 上一届没撕完的签纸先撕（按发放先后）
    const t = await db.prepare(`SELECT * FROM ichiban_tickets WHERE user_id = ?1 AND event_id IN (?2, ?4) AND status = 'unused' AND expires_at > ?3 ORDER BY created_at, batch_id, seq LIMIT 1`)
      .bind(actor.userId, seen.id, now, QUIZ_EVENT_1.id).first<TicketRow>();
    const ev = t ? evById(t.event_id) : seen;
    if (!t) throw new AppError("REWARD_UNAVAILABLE", { reason: "no_ticket", user_message: "没有可以撕的签纸了" });
    const box = await currentBox(db, ev);
    const left = boxLeft(box);
    const tiers = tiersOf(ev);
    // 保底（每批多张时）：同批最后一张、前面都是最低赏 → 从更高的赏里按数量加权抽
    let pity = false;
    const low = tiers[tiers.length - 1]!;
    if (ev.passTickets > 1 && t.seq === ev.passTickets) {
      const prevTiers = (await db.prepare(`SELECT tier FROM ichiban_tickets WHERE batch_id = ?1 AND seq < ?2`).bind(t.batch_id, t.seq).all<{ tier: string | null }>()).results;
      pity = prevTiers.length === ev.passTickets - 1 && prevTiers.every((x) => x.tier === low);
    }
    const drawn = (pity ? pickTier(left, tiers.filter((x) => x !== low)) : null) ?? pickTier(left, tiers);
    // 签箱抽完且不补箱：发保底奖，不扣箱
    const tier: IchibanTier = drawn ?? ev.fallbackTier ?? low;
    const fromBox = !!drawn;
    const usedPity = pity && tier !== low;
    const col = `${tier.toLowerCase()}_left`;
    const label = `一番赏 ${tier} 赏`;
    const def = prizeOf(ev, tier);
    let prizeTitle: string = def.name;
    let grantRef: string | null = null;
    const grant: D1PreparedStatement[] = [];
    const addPoints = (pts: number, why: string) => {
      grantRef = newId("pl");
      grant.push(
        db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
        db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
          .bind(grantRef, actor.userId, pts, `ichiban:${t.id}`, `${label} · ${why}`, now),
      );
    };
    if (def.kind === "points") addPoints(def.points, `${def.points} 积分`);
    else if (def.kind === "pack") {
      const plan = await freePackPlan(db, actor.userId, def.series, `ichiban:${t.id}`, label, now);
      if (plan) { grant.push(...plan.stmts); grantRef = plan.packId; prizeTitle = `${plan.seriesTitle}票根卡包`; }
      else { prizeTitle = `${def.name}（已发完，改发 50 积分）`; addPoints(50, "卡包已发完改发 50 积分"); }
    }
    const voucher = def.kind === "sticker_voucher" || def.kind === "pack_choice";
    try {
      await runBatch(db, [
        ...(fromBox ? [
          db.prepare(`UPDATE ichiban_boxes SET ${col} = ${col} - 1 WHERE event_id = ?1 AND box_no = ?2 AND ${col} > 0`).bind(ev.id, box.box_no),
          guardChanged(db, "OUT_OF_STOCK"),
        ] : []),
        db.prepare(`UPDATE ichiban_tickets SET status = 'torn', tier = ?2, box_no = ?3, pity = ?4, prize_title = ?5, grant_ref = ?6, voucher_status = ?7, torn_at = ?8 WHERE id = ?1 AND status = 'unused'`)
          .bind(t.id, tier, fromBox ? box.box_no : null, usedPity ? 1 : 0, prizeTitle, grantRef, voucher ? "unused" : null, now),
        guardChanged(db, "INVALID_STATE_TRANSITION"),
        ...grant,
      ]);
    } catch (e) {
      // 同时有人撕到这一箱的最后一张 / 发行量冲突 / 同一张被另一个分页撕了：重抽
      if (e instanceof AppError && (e.code === "OUT_OF_STOCK" || e.code === "INVALID_STATE_TRANSITION") && attempt < 3) continue;
      throw e;
    }
    const torn = (await db.prepare(`SELECT * FROM ichiban_tickets WHERE id = ?1`).bind(t.id).first<TicketRow>())!;
    const fresh = await currentBox(db, ev);
    const unused = (await db.prepare(`SELECT COUNT(*) AS n FROM ichiban_tickets WHERE user_id = ?1 AND event_id IN (?2, ?4) AND status = 'unused' AND expires_at > ?3`).bind(actor.userId, seen.id, nowMs(), QUIZ_EVENT_1.id).first<number>("n")) ?? 0;
    const gr = grantRef as string | null;
    return ok(c, {
      ticket: ticketView(torn),
      cards: gr?.startsWith("cpk_") ? await packCards(db, gr) : null,
      tickets_unused: unused,
      box: { box_no: fresh.box_no, left: boxLeft(fresh) },
    });
  }
  throw new AppError("OUT_OF_STOCK");
});

// ── 卡包任选券：选一弹，当场开包 ────────────────────────────────
quizRoutes.post("/quiz/tickets/:id/pack", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, z.object({ series: z.string().regex(/^s\d{1,3}$/) }).strict());
  const db = c.env.DB;
  const now = nowMs();
  const t = await db.prepare(`SELECT * FROM ichiban_tickets WHERE id = ?1 AND user_id = ?2`).bind(c.req.param("id"), actor.userId).first<TicketRow>();
  const def = t?.tier ? prizeOf(evById(t.event_id), t.tier) : null;
  if (!t || def?.kind !== "pack_choice") throw new AppError("RESOURCE_NOT_FOUND");
  if (t.voucher_status === "used") throw new AppError("INVALID_STATE_TRANSITION", { reason: "voucher_used", user_message: "这张任选券已经用过了" });
  if (t.expires_at <= now) throw new AppError("REWARD_UNAVAILABLE", { reason: "voucher_expired", user_message: "任选券已过期" });
  if (!def.series.includes(body.series)) throw new AppError("VALIDATION_FAILED", { reason: "series_invalid", user_message: "只能从指定的几弹里选" });
  const label = `一番赏 ${t.tier} 赏 · 卡包任选`;
  const plan = await freePackPlan(db, actor.userId, body.series, `ichiban-pick:${t.id}`, label, now);
  if (!plan) throw new AppError("OUT_OF_STOCK", { reason: "series_sold_out", user_message: "这一弹的票根已经发完了，请换一弹" });
  await runBatch(db, [
    db.prepare(`UPDATE ichiban_tickets SET voucher_status = 'used', voucher_reward_id = ?2, voucher_redemption_id = ?3, prize_title = ?4 WHERE id = ?1 AND voucher_status = 'unused'`)
      .bind(t.id, body.series, plan.packId, `${plan.seriesTitle}票根卡包（任选）`),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...plan.stmts,
  ]);
  return ok(c, { pack_id: plan.packId, series_title: plan.seriesTitle, cards: await packCards(db, plan.packId) });
});

// ── A 赏：贴图兑换券 ───────────────────────────────────────────
interface StickerRow { id: string; title: string; cost: number; version: number; cover_key: string | null; preview_keys: string; per_user_limit: number; mine: number }
const fileOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);
async function voucherOptions(db: D1Database, userId: string) {
  const now = nowMs();
  return (await db.prepare(`SELECT r.id, r.title, r.cost, r.version, r.cover_key, r.preview_keys, r.per_user_limit,
        (SELECT COUNT(*) FROM reward_redemptions rd WHERE rd.reward_id = r.id AND rd.user_id = ?2 AND rd.status != 'revoked') AS mine
      FROM rewards r WHERE r.status = 'on_sale' AND r.category = 'wechat' AND r.pack_key IS NOT NULL AND (r.sale_ends_at IS NULL OR r.sale_ends_at > ?1)
        AND r.bundle_series_id IS NULL AND NOT EXISTS (SELECT 1 FROM campaign_gifts g WHERE g.reward_id = r.id)
        AND (r.stock_total IS NULL OR r.redeemed_count < r.stock_total)
      ORDER BY r.sort_order DESC, r.created_at DESC LIMIT 100`).bind(now, userId).all<StickerRow>()).results.filter((r) => r.mine < r.per_user_limit);
}

quizRoutes.get("/quiz/vouchers/options", async (c) => {
  const actor = requireUser(c);
  const rows = await voucherOptions(c.env.DB, actor.userId);
  return ok(c, rows.map((r) => {
    const cover = r.cover_key ?? (JSON.parse(r.preview_keys || "[]") as string[])[0];
    return { id: r.id, title: r.title, cost: r.cost, cover_url: cover ? `/api/v1/rewards/${r.id}/images/${fileOf(cover)}` : null };
  }));
});

quizRoutes.post("/quiz/tickets/:id/voucher", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, z.object({ reward_id: z.string().regex(/^rw_[a-z0-9]{10,40}$/) }).strict());
  const db = c.env.DB;
  const now = nowMs();
  const t = await db.prepare(`SELECT * FROM ichiban_tickets WHERE id = ?1 AND user_id = ?2`).bind(c.req.param("id"), actor.userId).first<TicketRow>();
  if (!t || !t.tier || prizeOf(evById(t.event_id), t.tier).kind !== "sticker_voucher") throw new AppError("RESOURCE_NOT_FOUND");
  if (t.voucher_status === "used") throw new AppError("INVALID_STATE_TRANSITION", { reason: "voucher_used", user_message: "这张兑换券已经用过了" });
  if (t.expires_at <= now) throw new AppError("REWARD_UNAVAILABLE", { reason: "voucher_expired", user_message: "兑换券已过期" });
  const r = (await voucherOptions(db, actor.userId)).find((x) => x.id === body.reward_id);
  if (!r) throw new AppError("REWARD_UNAVAILABLE", { reason: "voucher_reward_invalid", user_message: "这套贴图不能兑换（可能已下架或你已经拥有），请换一套" });
  const rdId = newId("rd");
  const gift = newId("pl");
  const ledgerId = newId("pl");
  const code = voucherCode();
  await runBatch(db, [
    db.prepare(`UPDATE ichiban_tickets SET voucher_status = 'used', voucher_reward_id = ?2, voucher_redemption_id = ?3 WHERE id = ?1 AND voucher_status = 'unused'`).bind(t.id, r.id, rdId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
    // 账目两清：券面值先记活动奖励，再按正常兑换扣回
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
      .bind(gift, actor.userId, r.cost, `ichiban-voucher:${t.id}`, `一番赏 ${t.tier} 赏 · 贴图兑换券（${r.title}）`, now),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
      .bind(ledgerId, actor.userId, -r.cost, `redeem:${rdId}`, `兑换「${r.title}」（贴图兑换券）`, now),
    db.prepare(`INSERT INTO reward_redemptions (id, reward_id, user_id, reward_version, title_snapshot, cost, code, status, idempotency_key, ledger_id, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'issued', ?8, ?9, ?10)`)
      .bind(rdId, r.id, actor.userId, r.version, `${r.title}（一番赏 ${t.tier} 赏）`, r.cost, code, `ichiban:${t.id}`, ledgerId, now),
    db.prepare(`UPDATE rewards SET redeemed_count = redeemed_count + 1 WHERE id = ?1`).bind(r.id),
    db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards?tab=mine', ?5, ?6)`)
      .bind(newId("ntf"), actor.userId, `贴图兑换成功`, `「${r.title}」核销码 ${code}，可在“我的兑换”预览和下载`, `redeem:${rdId}`, now),
  ]);
  return ok(c, { redemption_id: rdId, title: r.title, code });
});

// ── 活动结束后公开答案 ─────────────────────────────────────────
quizRoutes.get("/quiz/answers", async (c) => {
  const ev = c.req.query("event");
  let rows: QuestionRow[];
  if (ev && ev !== EV.id) {
    // 往届：只要已存档就公开
    if (!(await c.env.DB.prepare(`SELECT 1 FROM quiz_editions WHERE event_id = ?1`).bind(ev).first())) throw new AppError("RESOURCE_NOT_FOUND");
    rows = (await c.env.DB.prepare(`SELECT * FROM quiz_questions WHERE event_id = ?1 ORDER BY batch, no`).bind(ev).all<QuestionRow>()).results;
  } else {
    if (nowMs() < revealAt()) throw new AppError("REWARD_UNAVAILABLE", { reason: "not_revealed", user_message: "活动结束后才公开答案" });
    rows = await bank(c.env.DB);
  }
  return ok(c, rows.map((q) => {
    const opts = JSON.parse(q.options_json) as { id: string; text: string }[];
    return { id: q.id, scope_label: q.scope_label, stem: q.stem, options: opts.map((o) => o.text), answer: opts.find((o) => o.id === q.answer_option_id)?.text ?? "", explanation: q.explanation };
  }));
});

// ── 历届存档：统计按原始纪录即时计算（纪录永久保留），登录会员附自己的成绩与奖 ──
quizRoutes.get("/quiz/history", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const eds = (await db.prepare(`SELECT * FROM quiz_editions ORDER BY edition DESC`).all<{ event_id: string; edition: number; title: string; starts_at: string; ends_at: string; badge_name: string | null; config_json: string; stats_json: string }>()).results;
  const out = await Promise.all(eds.map(async (e) => {
    const s = await db.prepare(`SELECT (SELECT COUNT(DISTINCT user_id) FROM quiz_attempts WHERE event_id = ?1) AS players, (SELECT COUNT(*) FROM quiz_attempts WHERE event_id = ?1) AS attempts,
        (SELECT COUNT(*) FROM quiz_pass_rewards WHERE event_id = ?1) AS passed, (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND status = 'torn') AS torn,
        (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND tier = 'A') AS tier_a, (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND tier = 'B') AS tier_b,
        (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND tier = 'C') AS tier_c,
        (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND tier = 'D') AS tier_d, (SELECT COUNT(*) FROM quiz_lottery_tickets WHERE event_id = ?1) AS lottery`).bind(e.event_id).first();
    let me = null;
    if (actor?.userId) {
      const [m, prizes] = await Promise.all([
        db.prepare(`SELECT COUNT(*) AS attempts, MAX(correct) AS best, MAX(passed) AS passed, MIN(CASE WHEN passed = 1 THEN finished_at END) AS passed_at FROM quiz_attempts WHERE event_id = ?1 AND user_id = ?2 AND status = 'finished'`).bind(e.event_id, actor.userId).first<{ attempts: number; best: number | null; passed: number | null; passed_at: number | null }>(),
        db.prepare(`SELECT tier, prize_title, torn_at FROM ichiban_tickets WHERE event_id = ?1 AND user_id = ?2 AND status = 'torn' ORDER BY torn_at`).bind(e.event_id, actor.userId).all<{ tier: IchibanTier; prize_title: string | null; torn_at: number }>(),
      ]);
      me = { attempts: m?.attempts ?? 0, best: m?.best ?? null, passed: !!m?.passed, passed_at: iso(m?.passed_at ?? null),
        prizes: prizes.results.map((p) => ({ tier: p.tier, prize: p.prize_title ?? prizeOf(evById(e.event_id), p.tier).name, at: iso(p.torn_at) })) };
    }
    return { event_id: e.event_id, edition: e.edition, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at, badge_name: e.badge_name, config: JSON.parse(e.config_json), stats: s, me };
  }));
  return ok(c, out);
});

// ── 后台统计 ──────────────────────────────────────────────────
adminQuizRoutes.get("/quiz", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "rewards.manage", { modes: ["all", "addon"] });
  const db = c.env.DB;
  const [s, tiers, boxes, hard] = await Promise.all([
    db.prepare(`SELECT (SELECT COUNT(*) FROM quiz_attempts WHERE event_id = ?1) AS attempts, (SELECT COUNT(DISTINCT user_id) FROM quiz_attempts WHERE event_id = ?1) AS players,
        (SELECT COUNT(*) FROM quiz_pass_rewards WHERE event_id = ?1) AS passed, (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1) AS tickets,
        (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND status = 'torn') AS torn,
        (SELECT COUNT(*) FROM ichiban_tickets WHERE event_id = ?1 AND tier = 'A' AND voucher_status = 'used') AS vouchers_used`).bind(EV.id).first(),
    db.prepare(`SELECT tier, COUNT(*) AS n, SUM(pity) AS pity FROM ichiban_tickets WHERE event_id = ?1 AND tier IS NOT NULL GROUP BY tier`).bind(EV.id).all(),
    db.prepare(`SELECT box_no, a_left, b_left, c_left FROM ichiban_boxes WHERE event_id = ?1 ORDER BY box_no`).bind(EV.id).all(),
    db.prepare(`SELECT a.question_id, q.stem, COUNT(*) AS n, SUM(a.correct) AS ok FROM quiz_answers a JOIN quiz_questions q ON q.id = a.question_id
        GROUP BY a.question_id HAVING n >= 3 ORDER BY CAST(SUM(a.correct) AS REAL) / COUNT(*) LIMIT 10`).all(),
  ]);
  return ok(c, { event: EV, stats: s, tiers: tiers.results, boxes: boxes.results, hardest: hard.results });
});
