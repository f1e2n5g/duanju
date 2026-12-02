import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { newId } from "../lib/ids";
import { DAY, iso, nowMs } from "../lib/time";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { clientIp } from "../lib/client-info";
import { loadSettings } from "../services/settings";
import { grantActivityPoints, dayStartOf } from "../services/engagement";
import {
  contentInfo, coverView, eligibility, isPlace, mediaIdsOf, myState, nominationOpen, optionViews, parseTiers, phaseOf, PLACE_LABELS, PLACES_FIXED,
  pollVisible, resolveContent, rulesView, settlePoll, tally, totals, voteDate, type OptionRow, type PollRow,
} from "../services/polls";
import { attachSiteMediaStmts } from "./site-media";

export const pollRoutes = new Hono<AppBindings>();
export const adminPollRoutes = new Hono<AppBindings>();

const POLL_ID = /^vt_[a-z0-9]{10,40}$/;
const OPTION_ID = /^vo_[a-z0-9]{10,40}$/;
const MAX_OPTIONS = 200;
const POST_POLL_MAX_OPTIONS = 50;

const canManage = (a: Actor | null) => !!a?.staff && decide(a, "polls.manage").allowed;
const canModeratePosts = (a: Actor | null) => !!a?.staff && (decide(a, "polls.manage").allowed || decide(a, "community.moderate").allowed);

async function loadPoll(db: D1Database, id: string | undefined): Promise<PollRow> {
  if (!id || !POLL_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const p = await db.prepare(`SELECT * FROM polls WHERE id = ?1`).bind(id).first<PollRow>();
  if (!p) throw new AppError("RESOURCE_NOT_FOUND");
  return p;
}
const activeOptions = async (db: D1Database, pollId: string) =>
  (await db.prepare(`SELECT * FROM poll_options WHERE poll_id = ?1 AND status = 'active' ORDER BY sort_order, created_at`).bind(pollId).all<OptionRow>()).results;

/** 结果是否对这位观众可见 */
function resultsVisible(p: PollRow, phase: string, votedEver: boolean, manager: boolean) {
  if (manager || phase === "ended" || phase === "settled") return true;
  if (p.results_visibility === "always") return true;
  if (p.results_visibility === "after_vote") return votedEver;
  return false;
}

/** 完整投票视图（详情页 / 嵌入卡片共用） */
async function pollDetail(c: Context<AppBindings>, p: PollRow) {
  const db = c.env.DB;
  const actor = c.get("actor") ?? null;
  const now = nowMs();
  const phase = phaseOf(p, now);
  const manager = p.kind === "official" ? canManage(actor) : canModeratePosts(actor);
  const [elig, mine] = await Promise.all([eligibility(db, actor, p, now), actor ? myState(db, actor.userId, p, now) : Promise.resolve(null)]);
  const visible = resultsVisible(p, phase, !!mine?.voted_ever, manager);
  let counts: Awaited<ReturnType<typeof tally>> | null = null;
  let tot = { votes: 0, voters: 0 };
  if (visible) {
    if (p.settled_at) {
      const r = await db.prepare(`SELECT option_id, votes, voters, 0 AS paid FROM poll_results WHERE poll_id = ?1`).bind(p.id).all<{ option_id: string; votes: number; voters: number; paid: number }>();
      counts = new Map(r.results.map((x) => [x.option_id, x]));
      tot = { votes: r.results.reduce((a, x) => a + x.votes, 0), voters: (await totals(db, p)).voters };
    } else {
      counts = await tally(db, p);
      tot = await totals(db, p);
    }
  }
  const options = await optionViews(db, p, await activeOptions(db, p.id), { visible, counts, total: tot.votes, viewerId: actor?.userId ?? null });
  const myNoms = actor && p.nominations
    ? (await db.prepare(`SELECT id, label, status, review_note, created_at FROM poll_options WHERE poll_id = ?1 AND nominated_by = ?2 ORDER BY created_at`).bind(p.id, actor.userId).all<{ id: string; label: string; status: string; review_note: string; created_at: number }>()).results
    : [];
  const winners = p.settled_at
    ? (await db.prepare(`SELECT option_id, rank, label, votes, points FROM poll_results WHERE poll_id = ?1 AND rank <= 3 ORDER BY rank`).bind(p.id).all()).results
    : [];
  return {
    id: p.id,
    kind: p.kind,
    post_id: p.post_id,
    title: p.title,
    description: p.description,
    cover: await coverView(db, p.cover_media_id),
    phase,
    start_at: iso(p.start_at),
    end_at: iso(p.end_at),
    settled_at: iso(p.settled_at),
    layout: p.layout,
    rules: rulesView(p),
    results_visible: visible,
    totals: visible ? { votes: p.show_counts || manager ? tot.votes : null, voters: tot.voters } : null,
    options,
    winners,
    nominations: { open: nominationOpen(p, now), mine: myNoms.map((n) => ({ ...n, created_at: iso(n.created_at) })) },
    me: actor
      ? { ...elig, ...mine!, points: (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(actor.userId).first<number>("balance")) ?? 0 }
      : { ...elig },
    can_manage: manager,
  };
}

/** 列表摘要 */
async function summaries(db: D1Database, rows: PollRow[], actorId: string | null) {
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const stats = await db
    .prepare(`SELECT poll_id, COUNT(DISTINCT user_id) AS voters FROM poll_votes WHERE poll_id IN (SELECT value FROM json_each(?1)) AND voided_at IS NULL GROUP BY poll_id`)
    .bind(ids)
    .all<{ poll_id: string; voters: number }>();
  const voters = new Map(stats.results.map((s) => [s.poll_id, s.voters]));
  const opts = await db
    .prepare(`SELECT poll_id, id, label, media_json, content_id, sort_order FROM poll_options WHERE poll_id IN (SELECT value FROM json_each(?1)) AND status = 'active' ORDER BY poll_id, sort_order, created_at`)
    .bind(ids)
    .all<{ poll_id: string; id: string; label: string; media_json: string; content_id: string | null; sort_order: number }>();
  const mine = actorId
    ? new Set((await db.prepare(`SELECT DISTINCT poll_id FROM poll_votes WHERE user_id = ?1 AND poll_id IN (SELECT value FROM json_each(?2))`).bind(actorId, ids).all<{ poll_id: string }>()).results.map((x) => x.poll_id))
    : new Set<string>();
  const now = nowMs();
  const out = [];
  for (const p of rows) {
    const list = opts.results.filter((o) => o.poll_id === p.id);
    const thumbs = list
      .slice(0, 4)
      .map((o) => { const m = mediaIdsOf(o)[0]; return m ? `/api/v1/site-media/${m}` : o.content_id ? `/api/v1/contents/${o.content_id}/poster` : null; });
    out.push({
      id: p.id, title: p.title, description: [...p.description].slice(0, 120).join(""), cover: p.cover_media_id ? `/api/v1/site-media/${p.cover_media_id}` : null,
      phase: phaseOf(p, now), start_at: iso(p.start_at), end_at: iso(p.end_at), vote_mode: p.vote_mode,
      option_count: list.length, option_labels: list.slice(0, 4).map((o) => o.label), thumbs,
      voters: voters.get(p.id) ?? 0, voted: mine.has(p.id), nominations_open: nominationOpen(p, now),
      paid_votes: p.vote_mode === "tickets" && p.paid_vote_cost > 0, rewards: parseTiers(p.reward_tiers_json).length > 0 && p.reward_target !== "none",
    });
  }
  return out;
}

// ── 前台 ────────────────────────────────────────────────────────
pollRoutes.get("/polls", async (c) => {
  const db = c.env.DB;
  const actor = c.get("actor") ?? null;
  const { values: s } = await loadSettings(db);
  if (!s["polls.enabled"]) return ok(c, { enabled: false, active: [], upcoming: [], ended: [] });
  const place = c.req.query("place") ?? "center";
  if (!isPlace(place)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_place" });
  const now = nowMs();
  // 挂载位置只显示进行中、即将开始与结束 7 天内的；投票中心显示全部（已结束的最多 30 个）
  const rows = (await db
    .prepare(
      `SELECT p.* FROM polls p JOIN poll_placements pl ON pl.poll_id = p.id AND pl.place = ?1
       WHERE p.kind = 'official' AND p.status = 'published' AND (?1 = 'center' OR p.end_at > ?2)
       ORDER BY pl.sort, p.end_at DESC LIMIT 80`,
    )
    .bind(place, now - 7 * DAY)
    .all<PollRow>()).results;
  const list = await summaries(db, rows, actor?.userId ?? null);
  c.header("Cache-Control", "private, no-store");
  return ok(c, {
    enabled: true,
    active: list.filter((x) => x.phase === "open").sort((a, b) => Date.parse(a.end_at!) - Date.parse(b.end_at!)),
    upcoming: list.filter((x) => x.phase === "upcoming"),
    ended: list.filter((x) => x.phase === "ended" || x.phase === "settled").sort((a, b) => Date.parse(b.end_at!) - Date.parse(a.end_at!)).slice(0, 30),
  });
});

pollRoutes.get("/polls/:id", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const actor = c.get("actor") ?? null;
  const manager = p.kind === "official" ? canManage(actor) : canModeratePosts(actor);
  if (!(await pollVisible(db, p)) && !manager && !(p.kind === "post" && actor && p.created_by === actor.userId)) throw new AppError("RESOURCE_NOT_FOUND");
  c.header("Cache-Control", "private, no-store");
  return ok(c, await pollDetail(c, p));
});

const Pick = z.object({ option_id: z.string().regex(OPTION_ID), count: z.number().int().min(1).max(1000) });
const Vote = z.object({ picks: z.array(Pick).max(50).default([]), paid: z.array(Pick).max(50).default([]) }).strict();

pollRoutes.post("/polls/:id/votes", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const body = await parseJson(c, Vote);
  const { values: s } = await loadSettings(db);
  if (!s["polls.enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "polls_disabled", user_message: "投票暂未开放" });
  if (!(await pollVisible(db, p))) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  const phase = phaseOf(p, now);
  if (phase === "upcoming") throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_started", user_message: "投票还没开始" });
  if (phase !== "open") throw new AppError("INVALID_STATE_TRANSITION", { reason: "ended", user_message: "投票已经结束了" });
  const elig = await eligibility(db, actor, p, now);
  if (!elig.eligible) throw new AppError("PERMISSION_DENIED", { reason: `not_eligible_${elig.reason}`, user_message: elig.message ?? "你暂时不能参加这个投票" });
  await rateLimit(db, `pollvote:${actor.userId}`, 60, 60_000, { reason: "vote_rate", user_message: "投得太快了，歇一下再来" });

  const options = new Set((await activeOptions(db, p.id)).map((o) => o.id));
  const freeTotal = body.picks.reduce((a, x) => a + x.count, 0);
  const paidTotal = body.paid.reduce((a, x) => a + x.count, 0);
  if (!freeTotal && !paidTotal) throw new AppError("VALIDATION_FAILED", { reason: "empty_vote", user_message: "请先选择要投的选项" });
  for (const x of [...body.picks, ...body.paid]) if (!options.has(x.option_id)) throw new AppError("VALIDATION_FAILED", { reason: "option_gone", user_message: "有选项已经不在了，请刷新后重投" });
  const mine = await myState(db, actor.userId, p, now);
  const date = voteDate(now);

  if (p.vote_mode === "ballot") {
    const ids = body.picks.map((x) => x.option_id);
    if (body.paid.length) throw new AppError("VALIDATION_FAILED", { reason: "no_paid_in_ballot" });
    if (new Set(ids).size !== ids.length || body.picks.some((x) => x.count !== 1)) throw new AppError("VALIDATION_FAILED", { reason: "ballot_duplicate" });
    if (ids.length > p.max_choices) throw new AppError("VALIDATION_FAILED", { reason: "too_many_choices", user_message: `最多只能选 ${p.max_choices} 项` });
    if (mine.ballot_done) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_voted", user_message: p.ballot_daily ? "今天已经投过了，明天再来吧" : "你已经投过票了" });
  } else {
    if (freeTotal > mine.free_left) throw new AppError("RATE_LIMITED", { reason: "free_votes_used", user_message: mine.free_left ? `今天还剩 ${mine.free_left} 张免费票` : "今天的免费票用完了，明天再来吧" });
    if (!p.allow_repeat) {
      const todayFree = new Set((await db.prepare(`SELECT DISTINCT option_id FROM poll_votes WHERE poll_id = ?1 AND user_id = ?2 AND business_date = ?3 AND paid = 0`).bind(p.id, actor.userId, date).all<{ option_id: string }>()).results.map((x) => x.option_id));
      if (body.picks.some((x) => x.count > 1 || todayFree.has(x.option_id)) || new Set(body.picks.map((x) => x.option_id)).size !== body.picks.length) {
        throw new AppError("VALIDATION_FAILED", { reason: "no_repeat", user_message: "每个选项每天只能投 1 张免费票，请分给不同的选项" });
      }
    }
    if (paidTotal) {
      if (p.paid_vote_cost <= 0) throw new AppError("VALIDATION_FAILED", { reason: "paid_disabled", user_message: "这个投票不能用积分加票" });
      if (paidTotal > mine.paid_left) throw new AppError("RATE_LIMITED", { reason: "paid_votes_used", user_message: mine.paid_left ? `今天最多还能加 ${mine.paid_left} 票` : "今天的加票次数用完了" });
    }
  }

  const batchId = newId("vb");
  const staff = actor.staff ? 1 : 0;
  const ip = ipPrefix(clientIp(c));
  const cost = paidTotal * p.paid_vote_cost;
  const ledgerId = cost ? newId("pl") : null;
  const label = new Map((await activeOptions(db, p.id)).map((o) => [o.id, o.label]));
  const stmts: D1PreparedStatement[] = [
    guardSql(db, "INVALID_STATE_TRANSITION", `EXISTS (SELECT 1 FROM polls WHERE id = ?2 AND status = 'published' AND settled_at IS NULL AND start_at <= ?3 AND end_at > ?3)`, p.id, now),
  ];
  if (freeTotal) {
    stmts.push(
      p.vote_mode === "ballot"
        ? guardSql(db, "INVALID_STATE_TRANSITION", `NOT EXISTS (SELECT 1 FROM poll_votes WHERE poll_id = ?2 AND user_id = ?3 AND paid = 0 AND (?4 = '' OR business_date = ?4))`, p.id, actor.userId, p.ballot_daily ? date : "")
        : guardSql(db, "RATE_LIMITED", `(SELECT COUNT(*) FROM poll_votes WHERE poll_id = ?2 AND user_id = ?3 AND business_date = ?4 AND paid = 0) + ?5 <= ?6`, p.id, actor.userId, date, freeTotal, p.free_votes_per_day),
    );
  }
  if (paidTotal) {
    stmts.push(
      guardSql(db, "RATE_LIMITED", `(SELECT COUNT(*) FROM poll_votes WHERE poll_id = ?2 AND user_id = ?3 AND business_date = ?4 AND paid = 1) + ?5 <= ?6`, p.id, actor.userId, date, paidTotal, p.paid_votes_per_day),
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
      guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, cost, actor.userId),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
        .bind(ledgerId, actor.userId, -cost, `poll:paid:${batchId}`, `投票「${p.title}」加票 ${paidTotal} 票（${body.paid.map((x) => `${label.get(x.option_id)} ×${x.count}`).join("、")}）`.slice(0, 200), now),
    );
  }
  const ins = db.prepare(`INSERT INTO poll_votes (id, poll_id, option_id, user_id, batch_id, paid, ledger_id, business_date, is_staff, ip_prefix, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`);
  for (const x of body.picks) for (let i = 0; i < x.count; i++) stmts.push(ins.bind(newId("vv"), p.id, x.option_id, actor.userId, batchId, 0, null, date, staff, ip, now));
  for (const x of body.paid) for (let i = 0; i < x.count; i++) stmts.push(ins.bind(newId("vv"), p.id, x.option_id, actor.userId, batchId, 1, ledgerId, date, staff, ip, now));
  await runBatch(db, stmts);

  // 投票送积分：每个投票每天第一次投免费票时发一次，全站每日上限（尽力而为）
  let rewarded = 0;
  if (freeTotal && p.vote_reward_points > 0 && s["polls.vote_reward_daily_max"] > 0 && p.kind === "official") {
    const okGrant = await grantActivityPoints(c.env, {
      userId: actor.userId,
      points: p.vote_reward_points,
      sourceKey: `poll:reward:${p.id}:${date}`,
      reason: `参与投票「${p.title}」`,
      cap: {
        sql: `(SELECT COALESCE(SUM(delta), 0) FROM points_ledger WHERE user_id = ?2 AND event_type = 'activity_reward' AND source_key LIKE 'poll:reward:%' AND created_at >= ?3) + ?4 <= ?5`,
        params: [actor.userId, dayStartOf(now), p.vote_reward_points, s["polls.vote_reward_daily_max"]],
      },
    });
    if (okGrant) rewarded = p.vote_reward_points;
  }
  return ok(c, { voted: freeTotal + paidTotal, spent: cost, rewarded, poll: await pollDetail(c, p) }, 201);
});

pollRoutes.delete("/polls/:id/votes/today", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const now = nowMs();
  const mine = await myState(db, actor.userId, p, now);
  if (!mine.can_revoke) throw new AppError("INVALID_STATE_TRANSITION", { reason: "cannot_revoke", user_message: "这个投票不能撤回" });
  await db
    .prepare(`DELETE FROM poll_votes WHERE poll_id = ?1 AND user_id = ?2 AND paid = 0 AND voided_at IS NULL AND (?3 = '' OR business_date = ?3)`)
    .bind(p.id, actor.userId, p.ballot_daily ? voteDate(now) : "")
    .run();
  return ok(c, { revoked: true, poll: await pollDetail(c, p) });
});

const Nomination = z
  .object({
    label: z.string().trim().min(1).max(60),
    description: z.string().trim().max(500).default(""),
    media_ids: z.array(z.string().max(64)).max(5).default([]),
    content_url: z.string().trim().max(300).default(""),
  })
  .strict();

pollRoutes.post("/polls/:id/nominations", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const body = await parseJson(c, Nomination);
  if (p.kind !== "official" || !nominationOpen(p)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "nominations_closed", user_message: "提名已经截止了" });
  const elig = await eligibility(db, actor, p);
  if (!elig.eligible) throw new AppError("PERMISSION_DENIED", { reason: `not_eligible_${elig.reason}`, user_message: (elig.message ?? "").replace("投票", "提名") });
  const used = await db.prepare(`SELECT COUNT(*) AS n FROM poll_options WHERE poll_id = ?1 AND nominated_by = ?2 AND status != 'rejected'`).bind(p.id, actor.userId).first<number>("n");
  if ((used ?? 0) >= p.nominations_per_user) throw new AppError("RATE_LIMITED", { reason: "nomination_limit", user_message: `每人最多提名 ${p.nominations_per_user} 个` });
  if (!p.nomination_media && body.media_ids.length) throw new AppError("VALIDATION_FAILED", { reason: "media_not_allowed", user_message: "这个投票的提名不能附图片或视频" });
  const contentId = body.content_url ? await resolveContent(db, body.content_url) : null;
  if (body.content_url && !contentId) throw new AppError("VALIDATION_FAILED", [{ path: "content_url", message: "找不到这个作品，请贴站内作品的链接", code: "not_found" }]);
  if (contentId) {
    const info = (await contentInfo(db, [contentId])).get(contentId);
    if (!info?.available) throw new AppError("VALIDATION_FAILED", [{ path: "content_url", message: "这个作品还没公开，不能提名", code: "not_public" }]);
  }
  const now = nowMs();
  const id = newId("vo");
  const { stmts, rows } = await attachSiteMediaStmts(db, { ids: body.media_ids, purpose: "poll", refId: p.id, userId: actor.userId, guestKey: null });
  if (rows.filter((m) => m.kind === "video").length > 1) throw new AppError("VALIDATION_FAILED", { reason: "one_video", user_message: "每个提名最多 1 段视频" });
  await runBatch(db, [
    db.prepare(`INSERT INTO poll_options (id, poll_id, label, description, media_json, content_id, status, nominated_by, sort_order, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM poll_options WHERE poll_id = ?2), ?8)`)
      .bind(id, p.id, body.label, body.description, JSON.stringify(body.media_ids), contentId, actor.userId, now),
    ...stmts,
  ]);
  return ok(c, { id, status: "pending" }, 201);
});

// ── 后台 ────────────────────────────────────────────────────────
function requireManager(c: Context<AppBindings>, kind: "official" | "post" = "official") {
  const actor = requireStaff(c);
  if (!(kind === "official" ? canManage(actor) : canModeratePosts(actor))) throw new AppError("PERMISSION_DENIED");
  return actor;
}

const Tier = z.object({ upto: z.number().int().min(1).max(1000), points: z.number().int().min(0).max(100000) });
const tsSchema = z.string().datetime({ offset: true }).transform((v) => Date.parse(v));
export const PollConfig = z
  .object({
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().max(2000).default(""),
    cover_media_id: z.string().max(64).nullable().default(null),
    start_at: tsSchema,
    end_at: tsSchema,
    vote_mode: z.enum(["ballot", "tickets"]).default("ballot"),
    max_choices: z.number().int().min(1).max(50).default(1),
    ballot_daily: z.boolean().default(false),
    free_votes_per_day: z.number().int().min(1).max(100).default(1),
    allow_repeat: z.boolean().default(true),
    allow_revoke: z.boolean().default(false),
    results_visibility: z.enum(["always", "after_vote", "after_end"]).default("after_vote"),
    show_counts: z.boolean().default(true),
    require_email: z.boolean().default(true),
    min_account_days: z.number().int().min(0).max(3650).default(3),
    min_level: z.number().int().min(1).max(20).default(1),
    exclude_staff: z.boolean().default(false),
    paid_vote_cost: z.number().int().min(0).max(100000).default(0),
    paid_votes_per_day: z.number().int().min(0).max(1000).default(0),
    vote_reward_points: z.number().int().min(0).max(1000).default(0),
    reward_target: z.enum(["none", "author", "nominator"]).default("none"),
    reward_tiers: z.array(Tier).max(10).default([]),
    reward_badge_id: z.string().max(64).nullable().default(null),
    reward_badge_ranks: z.number().int().min(0).max(100).default(0),
    nominations: z.boolean().default(false),
    nomination_end_at: tsSchema.nullable().default(null),
    nominations_per_user: z.number().int().min(1).max(20).default(1),
    nomination_media: z.boolean().default(true),
    layout: z.enum(["grid", "list"]).default("grid"),
    shuffle: z.boolean().default(false),
    places: z.array(z.string().max(80)).max(20).default(["center"]),
  })
  .strict();
type Config = z.infer<typeof PollConfig>;

function checkConfig(b: Config) {
  if (b.end_at <= b.start_at) throw new AppError("VALIDATION_FAILED", [{ path: "end_at", message: "结束时间要晚于开始时间", code: "order" }]);
  if (b.end_at - b.start_at > 366 * DAY) throw new AppError("VALIDATION_FAILED", [{ path: "end_at", message: "投票最长一年", code: "too_long" }]);
  if (b.nomination_end_at && b.nomination_end_at > b.end_at) throw new AppError("VALIDATION_FAILED", [{ path: "nomination_end_at", message: "提名截止时间不能晚于投票结束", code: "order" }]);
  if (b.vote_mode === "tickets" && b.paid_vote_cost > 0 && b.paid_votes_per_day < 1) throw new AppError("VALIDATION_FAILED", [{ path: "paid_votes_per_day", message: "开了积分加票，请设每人每天加票上限", code: "cap_required" }]);
  for (const p of b.places) if (!isPlace(p)) throw new AppError("VALIDATION_FAILED", [{ path: "places", message: `挂载位置「${p}」无效`, code: "invalid" }]);
  const tiers = [...b.reward_tiers].sort((x, y) => x.upto - y.upto);
  if (new Set(tiers.map((t) => t.upto)).size !== tiers.length) throw new AppError("VALIDATION_FAILED", [{ path: "reward_tiers", message: "奖励名次重复", code: "dup" }]);
  return tiers;
}
const cfgBinds = (b: Config, tiers: unknown) => [
  b.title, b.description, b.cover_media_id, b.start_at, b.end_at, b.vote_mode, b.max_choices, b.ballot_daily ? 1 : 0, b.free_votes_per_day, b.allow_repeat ? 1 : 0, b.allow_revoke ? 1 : 0,
  b.results_visibility, b.show_counts ? 1 : 0, b.require_email ? 1 : 0, b.min_account_days, b.min_level, b.exclude_staff ? 1 : 0, b.paid_vote_cost, b.paid_votes_per_day, b.vote_reward_points,
  b.reward_target, JSON.stringify(tiers), b.reward_badge_id, b.reward_badge_ranks, b.nominations ? 1 : 0, b.nomination_end_at, b.nominations_per_user, b.nomination_media ? 1 : 0, b.layout, b.shuffle ? 1 : 0,
];
const CFG_COLS = `title, description, cover_media_id, start_at, end_at, vote_mode, max_choices, ballot_daily, free_votes_per_day, allow_repeat, allow_revoke,
  results_visibility, show_counts, require_email, min_account_days, min_level, exclude_staff, paid_vote_cost, paid_votes_per_day, vote_reward_points,
  reward_target, reward_tiers_json, reward_badge_id, reward_badge_ranks, nominations, nomination_end_at, nominations_per_user, nomination_media, layout, shuffle`;
const placeStmts = (db: D1Database, pollId: string, places: string[]) => [
  db.prepare(`DELETE FROM poll_placements WHERE poll_id = ?1`).bind(pollId),
  ...[...new Set(places)].map((pl, i) => db.prepare(`INSERT INTO poll_placements (poll_id, place, sort) VALUES (?1, ?2, ?3)`).bind(pollId, pl, i)),
];

adminPollRoutes.get("/polls/meta", async (c) => {
  requireManager(c);
  const db = c.env.DB;
  const series = (await db.prepare(`SELECT id, title FROM series ORDER BY created_at DESC LIMIT 100`).all<{ id: string; title: string }>()).results;
  const badges = (await db.prepare(`SELECT id, name FROM achievement_badges ORDER BY rowid DESC LIMIT 100`).all<{ id: string; name: string }>()).results;
  return ok(c, { places: [...PLACES_FIXED.map((p) => ({ key: p, label: PLACE_LABELS[p] })), ...series.map((s) => ({ key: `series:${s.id}`, label: `作品页：${s.title}` }))], badges });
});

adminPollRoutes.get("/polls", async (c) => {
  const actor = requireStaff(c);
  if (!canModeratePosts(actor)) throw new AppError("PERMISSION_DENIED");
  const kind = c.req.query("kind") === "post" ? "post" : "official";
  if (kind === "official" && !canManage(actor)) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const rows = (await db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM poll_options o WHERE o.poll_id = p.id AND o.status = 'active') AS options,
              (SELECT COUNT(*) FROM poll_options o WHERE o.poll_id = p.id AND o.status = 'pending') AS pending,
              (SELECT COUNT(DISTINCT v.user_id) FROM poll_votes v WHERE v.poll_id = p.id AND v.voided_at IS NULL) AS voters,
              (SELECT COUNT(*) FROM poll_votes v WHERE v.poll_id = p.id AND v.voided_at IS NULL) AS votes,
              (SELECT group_concat(place) FROM poll_placements pl WHERE pl.poll_id = p.id) AS places,
              r.title AS post_title
       FROM polls p LEFT JOIN contents ct ON ct.id = p.post_id LEFT JOIN content_revisions r ON r.id = ct.published_revision_id
       WHERE p.kind = ?1 ORDER BY CASE WHEN p.settled_at IS NULL THEN 0 ELSE 1 END, p.end_at DESC LIMIT 200`,
    )
    .bind(kind)
    .all<PollRow & { options: number; pending: number; voters: number; votes: number; places: string | null; post_title: string | null }>()).results;
  const now = nowMs();
  return ok(c, rows.map((p) => ({
    id: p.id, kind: p.kind, title: p.title, status: p.status, phase: phaseOf(p, now), start_at: iso(p.start_at), end_at: iso(p.end_at), vote_mode: p.vote_mode,
    options: p.options, pending: p.pending, voters: p.voters, votes: p.votes, places: p.places ? p.places.split(",") : [], post_id: p.post_id, post_title: p.post_title,
  })));
});

adminPollRoutes.get("/polls/resolve", async (c) => {
  requireManager(c);
  const id = await resolveContent(c.env.DB, c.req.query("url") ?? "");
  if (!id) throw new AppError("RESOURCE_NOT_FOUND", { user_message: "找不到这个作品" });
  return ok(c, (await contentInfo(c.env.DB, [id])).get(id));
});

async function adminView(c: Context<AppBindings>, p: PollRow) {
  const db = c.env.DB;
  const options = (await db.prepare(`SELECT * FROM poll_options WHERE poll_id = ?1 ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, sort_order, created_at`).bind(p.id).all<OptionRow>()).results;
  const counts = await tally(db, { id: p.id, exclude_staff: 0 });
  const tot = await totals(db, { id: p.id, exclude_staff: 0 });
  const views = await optionViews(db, p, options, { visible: true, counts, total: tot.votes, viewerId: null, admin: true });
  const places = (await db.prepare(`SELECT place FROM poll_placements WHERE poll_id = ?1 ORDER BY sort`).bind(p.id).all<{ place: string }>()).results.map((x) => x.place);
  return {
    ...rulesView(p), id: p.id, kind: p.kind, post_id: p.post_id, title: p.title, description: p.description, cover: await coverView(db, p.cover_media_id), cover_media_id: p.cover_media_id,
    status: p.status, phase: phaseOf(p), start_at: iso(p.start_at), end_at: iso(p.end_at), settled_at: iso(p.settled_at), layout: p.layout, shuffle: p.shuffle === 1,
    reward_badge_id: p.reward_badge_id, reward_badge_ranks: p.reward_badge_ranks, nomination_end_at: iso(p.nomination_end_at), version: p.version, places,
    options: views.map((v) => ({ ...v, paid_votes: counts.get(v.id)?.paid ?? 0 })), totals: tot,
  };
}

adminPollRoutes.get("/polls/:id", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  requireManager(c, p.kind);
  return ok(c, await adminView(c, p));
});

const NewPoll = PollConfig.extend({
  options: z.array(z.object({ label: z.string().trim().min(1).max(60), description: z.string().trim().max(500).default(""), media_ids: z.array(z.string().max(64)).max(9).default([]), content_url: z.string().trim().max(300).default("") })).max(MAX_OPTIONS).default([]),
});

/** 选项的附件与作品检查：最多 8 张图 + 1 段视频 */
async function optionAttach(db: D1Database, actor: Actor, pollId: string, mediaIds: string[], contentUrl: string) {
  const { stmts, rows } = await attachSiteMediaStmts(db, { ids: mediaIds, purpose: "poll", refId: pollId, userId: actor.userId, guestKey: null, allowStaffAny: true });
  if (rows.filter((m) => m.kind === "video").length > 1) throw new AppError("VALIDATION_FAILED", { reason: "one_video", user_message: "每个选项最多 1 段视频" });
  const contentId = contentUrl ? await resolveContent(db, contentUrl) : null;
  if (contentUrl && !contentId) throw new AppError("VALIDATION_FAILED", [{ path: "content_url", message: `找不到作品：${contentUrl}`, code: "not_found" }]);
  return { stmts, contentId };
}

adminPollRoutes.post("/polls", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const b = await parseJson(c, NewPoll, 256 * 1024);
  const tiers = checkConfig(b);
  const id = newId("vt");
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO polls (id, kind, status, ${CFG_COLS}, created_by, created_at, updated_at) VALUES (?1, 'official', 'draft', ${cfgBinds(b, tiers).map((_, i) => `?${i + 2}`).join(", ")}, ?32, ?33, ?33)`)
      .bind(id, ...cfgBinds(b, tiers), actor.userId, now),
    ...placeStmts(db, id, b.places),
  ];
  if (b.cover_media_id) stmts.push(...(await attachSiteMediaStmts(db, { ids: [b.cover_media_id], purpose: "poll", refId: id, userId: actor.userId, guestKey: null, allowStaffAny: true, kinds: ["image"] })).stmts);
  let i = 0;
  for (const o of b.options) {
    const a = await optionAttach(db, actor, id, o.media_ids, o.content_url);
    stmts.push(
      db.prepare(`INSERT INTO poll_options (id, poll_id, label, description, media_json, content_id, status, sort_order, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?8)`)
        .bind(newId("vo"), id, o.label, o.description, JSON.stringify(o.media_ids), a.contentId, ++i, now),
      ...a.stmts,
    );
  }
  stmts.push(auditStmt(db, { actor, action: "poll.created", targetType: "poll", targetId: id, after: { title: b.title, options: b.options.length }, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  return ok(c, { id }, 201);
});

adminPollRoutes.put("/polls/:id", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  if (p.kind !== "official") throw new AppError("PERMISSION_DENIED");
  const b = await parseJson(c, PollConfig.extend({ expected_version: z.number().int() }), 128 * 1024);
  const tiers = checkConfig(b);
  if (p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { reason: "settled", user_message: "已结算的投票不能再修改" });
  const now = nowMs();
  const started = p.status === "published" && now >= p.start_at;
  // 开始后不能改投票方式与资格（否则已投的票口径不一致）
  if (started && (b.vote_mode !== p.vote_mode || b.max_choices < p.max_choices || (b.ballot_daily ? 1 : 0) !== p.ballot_daily || b.start_at !== p.start_at)) {
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "rules_locked", user_message: "投票开始后，不能修改投票方式、开始时间或减少可选数量" });
  }
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE polls SET (${CFG_COLS}) = (${cfgBinds(b, tiers).map((_, i) => `?${i + 3}`).join(", ")}), updated_at = ?33, version = version + 1 WHERE id = ?1 AND version = ?2`)
      .bind(p.id, b.expected_version, ...cfgBinds(b, tiers), now),
    guardChanged(db, "VERSION_CONFLICT"),
    ...placeStmts(db, p.id, b.places),
  ];
  if (b.cover_media_id && b.cover_media_id !== p.cover_media_id) stmts.push(...(await attachSiteMediaStmts(db, { ids: [b.cover_media_id], purpose: "poll", refId: p.id, userId: actor.userId, guestKey: null, allowStaffAny: true, kinds: ["image"] })).stmts);
  stmts.push(auditStmt(db, { actor, action: "poll.updated", targetType: "poll", targetId: p.id, after: { title: b.title }, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  return ok(c, await adminView(c, (await loadPoll(db, p.id))));
});

adminPollRoutes.post("/polls/:id/status", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const actor = requireManager(c, p.kind);
  const { status } = await parseJson(c, z.object({ status: z.enum(["draft", "published", "hidden"]) }).strict());
  if (p.settled_at && status === "draft") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已结算的投票不能改回草稿" });
  if (status === "published") {
    const n = (await activeOptions(db, p.id)).length;
    if (n < 2) throw new AppError("VALIDATION_FAILED", { reason: "need_options", user_message: "至少要有 2 个选项才能发布" });
  }
  if (status === "draft" && (await db.prepare(`SELECT 1 FROM poll_votes WHERE poll_id = ?1 LIMIT 1`).bind(p.id).first())) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已经有人投票了，不能改回草稿；可以选择「隐藏」" });
  const now = nowMs();
  await db.batch([
    db.prepare(`UPDATE polls SET status = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1`).bind(p.id, status, now),
    auditStmt(db, { actor, action: `poll.${status}`, targetType: "poll", targetId: p.id, before: { status: p.status }, after: { status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: p.id, status });
});

adminPollRoutes.delete("/polls/:id", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  if (p.kind !== "official" || p.status !== "draft" || (await db.prepare(`SELECT 1 FROM poll_votes WHERE poll_id = ?1 LIMIT 1`).bind(p.id).first())) {
    throw new AppError("INVALID_STATE_TRANSITION", { user_message: "只有没人投过票的草稿可以删除" });
  }
  const now = nowMs();
  await db.batch([
    db.prepare(`UPDATE site_media SET status = 'pending', ref_id = NULL, created_at = 0 WHERE ref_id = ?1 AND purpose = 'poll'`).bind(p.id), // 交给定时清理删除文件
    db.prepare(`DELETE FROM polls WHERE id = ?1`).bind(p.id),
    auditStmt(db, { actor, action: "poll.deleted", targetType: "poll", targetId: p.id, before: { title: p.title }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { deleted: true });
});

const OptionInput = z.object({
  label: z.string().trim().min(1).max(60),
  description: z.string().trim().max(500).default(""),
  media_ids: z.array(z.string().max(64)).max(9).default([]),
  content_url: z.string().trim().max(300).default(""),
  sort_order: z.number().int().min(0).max(100000).optional(),
}).strict();

adminPollRoutes.post("/polls/:id/options", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  if (p.kind !== "official" || p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "这个投票不能再加选项" });
  const b = await parseJson(c, OptionInput);
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM poll_options WHERE poll_id = ?1`).bind(p.id).first<number>("n");
  if ((count ?? 0) >= MAX_OPTIONS) throw new AppError("VALIDATION_FAILED", { user_message: `每个投票最多 ${MAX_OPTIONS} 个选项` });
  const a = await optionAttach(db, actor, p.id, b.media_ids, b.content_url);
  const id = newId("vo");
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`INSERT INTO poll_options (id, poll_id, label, description, media_json, content_id, status, sort_order, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', COALESCE(?7, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM poll_options WHERE poll_id = ?2)), ?8)`)
      .bind(id, p.id, b.label, b.description, JSON.stringify(b.media_ids), a.contentId, b.sort_order ?? null, now),
    ...a.stmts,
    auditStmt(db, { actor, action: "poll.option_added", targetType: "poll", targetId: p.id, after: { option: id, label: b.label }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id }, 201);
});

async function loadOption(db: D1Database, pollId: string, id: string | undefined) {
  if (!id || !OPTION_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const o = await db.prepare(`SELECT * FROM poll_options WHERE id = ?1 AND poll_id = ?2`).bind(id, pollId).first<OptionRow>();
  if (!o) throw new AppError("RESOURCE_NOT_FOUND");
  return o;
}
const optionVotes = async (db: D1Database, id: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM poll_votes WHERE option_id = ?1`).bind(id).first<number>("n")) ?? 0;

adminPollRoutes.put("/polls/:id/options/:oid", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const o = await loadOption(db, p.id, c.req.param("oid"));
  const b = await parseJson(c, OptionInput);
  if (p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已结算的投票不能修改选项" });
  if (b.label !== o.label && (await optionVotes(db, o.id)) > 0) throw new AppError("INVALID_STATE_TRANSITION", { reason: "label_locked", user_message: "这个选项已经有人投票，不能改名（说明、图片仍可修改）" });
  const a = await optionAttach(db, actor, p.id, b.media_ids, b.content_url);
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE poll_options SET label = ?2, description = ?3, media_json = ?4, content_id = ?5, sort_order = COALESCE(?6, sort_order) WHERE id = ?1`)
      .bind(o.id, b.label, b.description, JSON.stringify(b.media_ids), a.contentId ?? (b.content_url ? null : null), b.sort_order ?? null),
    ...a.stmts,
    auditStmt(db, { actor, action: "poll.option_updated", targetType: "poll", targetId: p.id, before: { option: o.id, label: o.label }, after: { label: b.label }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: o.id });
});

adminPollRoutes.delete("/polls/:id/options/:oid", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const o = await loadOption(db, p.id, c.req.param("oid"));
  if ((await optionVotes(db, o.id)) > 0) throw new AppError("INVALID_STATE_TRANSITION", { reason: "has_votes", user_message: "这个选项已经有人投票，不能删除" });
  const now = nowMs();
  await db.batch([
    db.prepare(`DELETE FROM poll_options WHERE id = ?1`).bind(o.id),
    auditStmt(db, { actor, action: "poll.option_deleted", targetType: "poll", targetId: p.id, before: { option: o.id, label: o.label }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { deleted: true });
});

adminPollRoutes.post("/polls/:id/options/:oid/review", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const o = await loadOption(db, p.id, c.req.param("oid"));
  const b = await parseJson(c, z.object({ approve: z.boolean(), note: z.string().trim().max(300).default("") }).strict());
  if (o.status !== "pending") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "这条提名已经处理过了" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE poll_options SET status = ?2, review_note = ?3, reviewed_by = ?4, reviewed_at = ?5 WHERE id = ?1 AND status = 'pending'`).bind(o.id, b.approve ? "active" : "rejected", b.note, actor.userId, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...(o.nominated_by
      ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
          .bind(newId("ntf"), o.nominated_by, b.approve ? `你的提名「${o.label}」已上榜` : `你的提名「${o.label}」没有通过`, b.approve ? `投票「${p.title}」` : b.note || `投票「${p.title}」`, `/polls/${p.id}`, `poll:nom:${o.id}`, now)]
      : []),
    auditStmt(db, { actor, action: b.approve ? "poll.nomination_approved" : "poll.nomination_rejected", targetType: "poll", targetId: p.id, after: { option: o.id, note: b.note }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: o.id, status: b.approve ? "active" : "rejected" });
});

adminPollRoutes.post("/polls/:id/end-now", async (c) => {
  const actor = requireManager(c);
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  if (p.status !== "published" || p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "只有已发布、还没结算的投票可以提前结束" });
  const now = nowMs();
  const end = Math.max(p.start_at + 1, Math.min(p.end_at, now));
  await db.batch([
    db.prepare(`UPDATE polls SET end_at = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1`).bind(p.id, end, now),
    auditStmt(db, { actor, action: "poll.ended_early", targetType: "poll", targetId: p.id, before: { end_at: p.end_at }, after: { end_at: end }, requestId: c.get("requestId"), at: now }),
  ]);
  const r = await settlePoll(c.env, { ...p, end_at: end }, now);
  return ok(c, { settled: true, ...r });
});

adminPollRoutes.get("/polls/:id/stats", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  requireManager(c, p.kind);
  const daily = (await db.prepare(`SELECT business_date AS date, COUNT(*) AS votes, COUNT(DISTINCT user_id) AS voters, SUM(paid) AS paid FROM poll_votes WHERE poll_id = ?1 AND voided_at IS NULL GROUP BY business_date ORDER BY business_date`).bind(p.id).all()).results;
  // 可疑：同一天同一网段有 3 位以上不同会员投票
  const suspicious = (await db
    .prepare(
      `SELECT business_date AS date, ip_prefix, COUNT(DISTINCT user_id) AS voters, COUNT(*) AS votes, group_concat(DISTINCT user_id) AS users
       FROM poll_votes WHERE poll_id = ?1 AND voided_at IS NULL AND ip_prefix IS NOT NULL AND ip_prefix != ''
       GROUP BY business_date, ip_prefix HAVING COUNT(DISTINCT user_id) >= 3 ORDER BY voters DESC LIMIT 50`,
    )
    .bind(p.id)
    .all<{ date: string; ip_prefix: string; voters: number; votes: number; users: string }>()).results;
  const offset = Math.max(0, Number(c.req.query("offset")) || 0);
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const voters = (await db
    .prepare(
      `SELECT v.user_id, u.login_name, COALESCE(pi.display_name, u.login_name) AS name, u.created_at AS registered_at, MAX(v.is_staff) AS is_staff,
              COUNT(*) AS votes, SUM(v.paid) AS paid, SUM(CASE WHEN v.voided_at IS NULL THEN 0 ELSE 1 END) AS voided,
              group_concat(DISTINCT v.ip_prefix) AS ips, MAX(v.created_at) AS last_at,
              group_concat(DISTINCT o.label) AS options
       FROM poll_votes v JOIN users u ON u.id = v.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id JOIN poll_options o ON o.id = v.option_id
       WHERE v.poll_id = ?1 AND (?2 = '' OR instr(lower(u.login_name || ' ' || COALESCE(pi.display_name, '')), lower(?2)) > 0)
       GROUP BY v.user_id ORDER BY last_at DESC LIMIT 100 OFFSET ?3`,
    )
    .bind(p.id, q, offset)
    .all<{ user_id: string; login_name: string; name: string; registered_at: number; is_staff: number; votes: number; paid: number; voided: number; ips: string | null; last_at: number; options: string }>()).results;
  return ok(c, {
    daily,
    suspicious: suspicious.map((s) => ({ ...s, users: s.users.split(",") })),
    voters: voters.map((v) => ({ ...v, registered_at: iso(v.registered_at), last_at: iso(v.last_at), is_staff: v.is_staff === 1, ips: v.ips ? v.ips.split(",") : [] })),
  });
});

adminPollRoutes.post("/polls/:id/void", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  const actor = requireManager(c, p.kind);
  const b = await parseJson(c, z.object({ user_ids: z.array(z.string().max(64)).min(1).max(100), reason: z.string().trim().min(2).max(200), refund: z.boolean().default(true) }).strict());
  if (p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已结算的投票不能再作废票（结果已固定）" });
  const now = nowMs();
  const refunds = b.refund
    ? (await db
        .prepare(`SELECT user_id, COUNT(*) AS n FROM poll_votes WHERE poll_id = ?1 AND paid = 1 AND voided_at IS NULL AND user_id IN (SELECT value FROM json_each(?2)) GROUP BY user_id`)
        .bind(p.id, JSON.stringify(b.user_ids))
        .all<{ user_id: string; n: number }>()).results
    : [];
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE poll_votes SET voided_at = ?3, voided_by = ?4, void_reason = ?5 WHERE poll_id = ?1 AND voided_at IS NULL AND user_id IN (SELECT value FROM json_each(?2))`)
      .bind(p.id, JSON.stringify(b.user_ids), now, actor.userId, b.reason),
  ];
  for (const r of refunds) {
    const amount = r.n * p.paid_vote_cost;
    if (amount <= 0) continue;
    stmts.push(
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, actor_id, reason, created_at) VALUES (?1, ?2, ?3, 'reversal', ?4, ?5, ?6, ?7)`)
        .bind(newId("pl"), r.user_id, amount, `poll:refund:${p.id}:${r.user_id}:${now}`, actor.userId, `投票「${p.title}」加票作废退回（${r.n} 票）`, now),
    );
  }
  stmts.push(auditStmt(db, { actor, action: "poll.votes_voided", targetType: "poll", targetId: p.id, after: { users: b.user_ids, refund: b.refund }, reason: b.reason, requestId: c.get("requestId"), at: now }));
  const res = await runBatch(db, stmts);
  return ok(c, { voided: res[0]!.meta.changes, refunded_users: refunds.length });
});

adminPollRoutes.get("/polls/:id/export", async (c) => {
  const db = c.env.DB;
  const p = await loadPoll(db, c.req.param("id"));
  requireManager(c, p.kind);
  const options = (await db.prepare(`SELECT * FROM poll_options WHERE poll_id = ?1 AND status = 'active'`).bind(p.id).all<OptionRow>()).results;
  const counts = await tally(db, p);
  const all = await tally(db, { id: p.id, exclude_staff: 0 });
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["名次", "选项", "计入票数", "人数", "其中积分加票", "全部票数（含员工）"].map(esc).join(",")];
  options
    .map((o) => ({ o, v: counts.get(o.id)?.votes ?? 0, n: counts.get(o.id)?.voters ?? 0, paid: counts.get(o.id)?.paid ?? 0, all: all.get(o.id)?.votes ?? 0 }))
    .sort((a, b) => b.v - a.v || b.n - a.n || a.o.sort_order - b.o.sort_order)
    .forEach((x, i) => lines.push([i + 1, x.o.label, x.v, x.n, x.paid, x.all].map(esc).join(",")));
  return new Response("﻿" + lines.join("\r\n"), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="poll-${p.id}.csv"`, "Cache-Control": "no-store" },
  });
});

// ── 贴吧帖子附投票（会员简易版） ───────────────────────────────────
export const PostPollInput = z
  .object({
    title: z.string().trim().max(80).default(""),
    options: z.array(z.object({ label: z.string().trim().min(1).max(60), media_id: z.string().max(64).nullable().default(null) })).min(2).max(POST_POLL_MAX_OPTIONS),
    max_choices: z.number().int().min(1).max(POST_POLL_MAX_OPTIONS).default(1),
    days: z.number().int().min(1).max(30).default(7),
    results_visibility: z.enum(["always", "after_vote", "after_end"]).default("after_vote"),
  })
  .strict();
export type PostPoll = z.infer<typeof PostPollInput>;

/** 建帖子时一并建立投票（与建帖同一批次） */
export async function postPollStmts(db: D1Database, actor: Actor, postId: string, postTitle: string, b: PostPoll, now: number): Promise<D1PreparedStatement[]> {
  const labels = b.options.map((o) => o.label);
  if (new Set(labels).size !== labels.length) throw new AppError("VALIDATION_FAILED", [{ path: "poll.options", message: "投票选项不能重复", code: "dup" }]);
  if (b.max_choices > b.options.length) throw new AppError("VALIDATION_FAILED", [{ path: "poll.max_choices", message: "可选数量不能多于选项数", code: "range" }]);
  const id = newId("vt");
  const mediaIds = b.options.map((o) => o.media_id).filter((x): x is string => !!x);
  const { stmts } = await attachSiteMediaStmts(db, { ids: mediaIds, purpose: "poll", refId: id, userId: actor.userId, guestKey: null, kinds: ["image"] });
  return [
    db.prepare(
      `INSERT INTO polls (id, kind, post_id, title, status, start_at, end_at, vote_mode, max_choices, results_visibility, require_email, min_account_days, created_by, created_at, updated_at)
       VALUES (?1, 'post', ?2, ?3, 'published', ?4, ?5, 'ballot', ?6, ?7, 1, 3, ?8, ?4, ?4)`,
    ).bind(id, postId, (b.title || postTitle).slice(0, 80), now, now + b.days * DAY, b.max_choices, b.results_visibility, actor.userId),
    ...b.options.map((o, i) =>
      db.prepare(`INSERT INTO poll_options (id, poll_id, label, media_json, status, sort_order, created_at) VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6)`)
        .bind(newId("vo"), id, o.label, JSON.stringify(o.media_id ? [o.media_id] : []), i + 1, now),
    ),
    ...stmts,
  ];
}

/** 帖子的投票 ID（帖子详情用） */
export async function pollIdOfPost(db: D1Database, postId: string): Promise<string | null> {
  return (await db.prepare(`SELECT id FROM polls WHERE post_id = ?1`).bind(postId).first<string>("id")) ?? null;
}

/** 站点信息：投票中心红点用（最新开始的进行中投票） */
export async function latestPoll(db: D1Database, enabled: boolean) {
  if (!enabled) return { enabled: false, latest_id: null, active: 0 };
  const now = nowMs();
  const r = await db
    .prepare(
      `SELECT p.id, (SELECT COUNT(*) FROM polls q JOIN poll_placements x ON x.poll_id = q.id AND x.place = 'center' WHERE q.kind = 'official' AND q.status = 'published' AND q.start_at <= ?1 AND q.end_at > ?1) AS active
       FROM polls p JOIN poll_placements pl ON pl.poll_id = p.id AND pl.place = 'center'
       WHERE p.kind = 'official' AND p.status = 'published' AND p.start_at <= ?1 AND p.end_at > ?1 ORDER BY p.start_at DESC LIMIT 1`,
    )
    .bind(now)
    .first<{ id: string; active: number }>();
  return { enabled: true, latest_id: r?.id ?? null, active: r?.active ?? 0 };
}
