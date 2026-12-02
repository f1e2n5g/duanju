import type { Actor, Env } from "../env";
import { AppError, guardChanged } from "../lib/http";
import { newId } from "../lib/ids";
import { DAY, iso, nowMs } from "../lib/time";
import { levelBonus } from "./member-growth";
import { loadSettings, type SiteSettings } from "./settings";
import { loadSiteMedia, siteMediaView, type SiteMediaRow } from "../routes/site-media";

/**
 * 投票系统（站主 2026-11-28）
 * - 一套投票引擎，挂到全站各处（poll_placements）：投票中心、首页、卡包页、贴吧、每周必看、二创页、某部作品页。
 * - 两种投票方式：ballot 选票制（单选 / 多选；每天一张或整场一张）、tickets 打榜制（每天 N 张免费票，可再用积分加票）。
 * - 选项：文字、图片（可多张）、短视频、连结站内作品；会员可提名（审核后上榜）。
 * - 资格：默认邮箱已验证 + 注册满 3 天；员工可投但会标记，结算时可排除。
 * - 结果：默认投过票才看得到；结束后自动结算，按名次给作者 / 提名人发积分与勋章，并通知参与者。
 * 积分：加票扣分（redemption，来源键 poll:paid:<批次>）；投票送分（activity_reward，每投票每天一次，全站每日上限）；
 *      结算奖励（activity_reward，来源键 poll:win:<投票>:<选项>，唯一键保证只发一次）。
 */

export const PLACES_FIXED = ["center", "home", "cards", "community", "weekly", "discover"] as const;
export const PLACE_LABELS: Record<string, string> = {
  center: "投票中心", home: "首页", cards: "票根卡包页", community: "贴吧首页", weekly: "每周必看", discover: "二创页",
};
const PLACE_RE = /^(center|home|cards|community|weekly|discover|series:[A-Za-z0-9_-]{1,60})$/;
export const isPlace = (p: string) => PLACE_RE.test(p);

export interface PollRow {
  id: string; kind: "official" | "post"; post_id: string | null; title: string; description: string; cover_media_id: string | null;
  status: "draft" | "published" | "hidden"; start_at: number; end_at: number;
  vote_mode: "ballot" | "tickets"; max_choices: number; ballot_daily: number; free_votes_per_day: number; allow_repeat: number; allow_revoke: number;
  results_visibility: "always" | "after_vote" | "after_end"; show_counts: number;
  require_email: number; min_account_days: number; min_level: number; exclude_staff: number;
  paid_vote_cost: number; paid_votes_per_day: number; vote_reward_points: number;
  reward_target: "none" | "author" | "nominator"; reward_tiers_json: string; reward_badge_id: string | null; reward_badge_ranks: number;
  nominations: number; nomination_end_at: number | null; nominations_per_user: number; nomination_media: number;
  layout: "grid" | "list"; shuffle: number; settled_at: number | null; created_by: string | null; created_at: number; updated_at: number; version: number;
}
export interface OptionRow {
  id: string; poll_id: string; label: string; description: string; media_json: string; content_id: string | null;
  status: "active" | "pending" | "rejected"; nominated_by: string | null; review_note: string; sort_order: number; created_at: number;
}
export interface RewardTier { upto: number; points: number }

export const parseTiers = (json: string): RewardTier[] => {
  try {
    const v = JSON.parse(json) as RewardTier[];
    return Array.isArray(v) ? v.filter((t) => Number.isInteger(t.upto) && Number.isInteger(t.points)).sort((a, b) => a.upto - b.upto) : [];
  } catch {
    return [];
  }
};
export const pointsForRank = (tiers: RewardTier[], rank: number) => tiers.find((t) => rank <= t.upto)?.points ?? 0;

export type Phase = "draft" | "hidden" | "upcoming" | "open" | "ended" | "settled";
export function phaseOf(p: Pick<PollRow, "status" | "start_at" | "end_at" | "settled_at">, now = nowMs()): Phase {
  if (p.status === "draft") return "draft";
  if (p.status === "hidden") return "hidden";
  if (p.settled_at) return "settled";
  if (now < p.start_at) return "upcoming";
  if (now < p.end_at) return "open";
  return "ended";
}

/** 投票日（北京时间） */
export const voteDate = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);

/** 贴吧投票跟随帖子：帖子公开时才算可见 */
export async function pollVisible(db: D1Database, p: PollRow): Promise<boolean> {
  if (p.status !== "published") return false;
  if (p.kind === "official") return true;
  const c = await db.prepare(`SELECT publication_status FROM contents WHERE id = ?1`).bind(p.post_id).first<string>("publication_status");
  return c === "published";
}

export interface Eligibility { eligible: boolean; reason: null | "login" | "demo" | "email" | "new_account" | "level"; message: string | null }
export async function eligibility(db: D1Database, actor: Actor | null, p: PollRow, now = nowMs()): Promise<Eligibility> {
  const no = (reason: NonNullable<Eligibility["reason"]>, message: string): Eligibility => ({ eligible: false, reason, message });
  if (!actor) return no("login", "登录后才能投票");
  if (actor.isDemo) return no("demo", "演示账号不能投票");
  const u = await db.prepare(`SELECT created_at, email_verified_at FROM users WHERE id = ?1`).bind(actor.userId).first<{ created_at: number; email_verified_at: number | null }>();
  if (!u) return no("login", "登录后才能投票");
  if (p.require_email && !u.email_verified_at) return no("email", "验证邮箱后才能投票");
  if (p.min_account_days > 0 && now - u.created_at < p.min_account_days * DAY) {
    const left = Math.ceil((u.created_at + p.min_account_days * DAY - now) / DAY);
    return no("new_account", `注册满 ${p.min_account_days} 天才能投票（还差 ${left} 天）`);
  }
  if (p.min_level > 1) {
    const level = (await levelBonus(db, actor.identityId)) + 1;
    if (level < p.min_level) return no("level", `会员等级达到 Lv.${p.min_level} 才能投票（你现在是 Lv.${level}）`);
  }
  return { eligible: true, reason: null, message: null };
}

export interface MyState { voted_ever: boolean; today_free_used: number; free_left: number; paid_today: number; paid_left: number; ballot_done: boolean; can_revoke: boolean; today: Record<string, number> }
export async function myState(db: D1Database, userId: string, p: PollRow, now = nowMs()): Promise<MyState> {
  const date = voteDate(now);
  const rows = await db
    .prepare(`SELECT option_id, paid, business_date, voided_at FROM poll_votes WHERE poll_id = ?1 AND user_id = ?2`)
    .bind(p.id, userId)
    .all<{ option_id: string; paid: number; business_date: string; voided_at: number | null }>();
  const todayRows = rows.results.filter((r) => r.business_date === date);
  const freeToday = todayRows.filter((r) => !r.paid).length;
  const freeEver = rows.results.filter((r) => !r.paid).length;
  const paidToday = todayRows.filter((r) => r.paid).length;
  const today: Record<string, number> = {};
  for (const r of todayRows) if (!r.voided_at) today[r.option_id] = (today[r.option_id] ?? 0) + 1;
  const ballotDone = p.vote_mode === "ballot" && (p.ballot_daily ? freeToday > 0 : freeEver > 0);
  const freeLeft = p.vote_mode === "ballot" ? (ballotDone ? 0 : 1) : Math.max(0, p.free_votes_per_day - freeToday);
  const paidLeft = p.vote_mode === "tickets" && p.paid_vote_cost > 0 ? Math.max(0, p.paid_votes_per_day - paidToday) : 0;
  const open = phaseOf(p, now) === "open";
  return {
    voted_ever: rows.results.length > 0,
    today_free_used: freeToday,
    free_left: freeLeft,
    paid_today: paidToday,
    paid_left: paidLeft,
    ballot_done: ballotDone,
    can_revoke: open && p.allow_revoke === 1 && p.vote_mode === "ballot" && (p.ballot_daily ? freeToday > 0 : freeEver > 0),
    today,
  };
}

export interface Tally { option_id: string; votes: number; voters: number; paid: number }
export async function tally(db: D1Database, p: Pick<PollRow, "id" | "exclude_staff">): Promise<Map<string, Tally>> {
  const r = await db
    .prepare(
      `SELECT option_id, COUNT(*) AS votes, COUNT(DISTINCT user_id) AS voters, SUM(paid) AS paid FROM poll_votes
       WHERE poll_id = ?1 AND voided_at IS NULL AND (?2 = 0 OR is_staff = 0) GROUP BY option_id`,
    )
    .bind(p.id, p.exclude_staff)
    .all<Tally>();
  return new Map(r.results.map((t) => [t.option_id, t]));
}
export async function totals(db: D1Database, p: Pick<PollRow, "id" | "exclude_staff">) {
  return (await db
    .prepare(`SELECT COUNT(*) AS votes, COUNT(DISTINCT user_id) AS voters FROM poll_votes WHERE poll_id = ?1 AND voided_at IS NULL AND (?2 = 0 OR is_staff = 0)`)
    .bind(p.id, p.exclude_staff)
    .first<{ votes: number; voters: number }>()) ?? { votes: 0, voters: 0 };
}

/** 选项连结的站内作品：标题、类型、前台链接、封面；已下架的标记 available=false */
export async function contentInfo(db: D1Database, ids: string[]) {
  const out = new Map<string, { id: string; kind: string; title: string; link: string; poster: string; available: boolean; author_user_id: string | null }>();
  if (!ids.length) return out;
  const r = await db
    .prepare(
      `SELECT c.id, c.kind, c.created_by, c.publication_status, COALESCE(r.title, '') AS title, (SELECT e.id FROM episodes e WHERE e.content_id = c.id LIMIT 1) AS episode_id
       FROM contents c LEFT JOIN content_revisions r ON r.id = COALESCE(c.published_revision_id, (SELECT x.id FROM content_revisions x WHERE x.content_id = c.id ORDER BY x.revision_no DESC LIMIT 1))
       WHERE c.id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify([...new Set(ids)]))
    .all<{ id: string; kind: string; created_by: string | null; publication_status: string; title: string; episode_id: string | null }>();
  for (const c of r.results) {
    const link = c.kind === "fan_work" ? `/posts/${c.id}` : c.kind === "post" ? `/community/p/${c.id}` : c.episode_id ? `/watch/${c.episode_id}` : `/posts/${c.id}`;
    out.set(c.id, { id: c.id, kind: c.kind, title: c.title, link, poster: `/api/v1/contents/${c.id}/poster`, available: c.publication_status === "published", author_user_id: c.created_by });
  }
  return out;
}

/** 从网址或路径找出站内作品：/posts/ct_… /community/p/ct_… /watch/<集 ID>；或直接给 ct_… */
export async function resolveContent(db: D1Database, raw: string): Promise<string | null> {
  const s = raw.trim();
  if (!s) return null;
  let path = s;
  try { path = new URL(s, "https://x.invalid").pathname; } catch { /* 当成路径 */ }
  const ct = /(ct_[a-z0-9]{10,40})/.exec(path)?.[1];
  if (ct) return (await db.prepare(`SELECT id FROM contents WHERE id = ?1`).bind(ct).first<string>("id")) ?? null;
  const ep = /\/watch\/([A-Za-z0-9_-]{4,60})/.exec(path)?.[1];
  if (ep) return (await db.prepare(`SELECT content_id FROM episodes WHERE id = ?1`).bind(ep).first<string>("content_id")) ?? null;
  return null;
}

const fnv = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
};

export interface MediaView { id: string; kind: "image" | "video"; url: string; mime: string; width: number | null; height: number | null; duration_ms: number | null; size_bytes: number }
export function mediaIdsOf(o: Pick<OptionRow, "media_json">): string[] {
  try {
    const v = JSON.parse(o.media_json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 选项展示（含附件、作品、票数）。visible = 是否显示结果 */
export async function optionViews(db: D1Database, p: PollRow, options: OptionRow[], o: { visible: boolean; counts: Map<string, Tally> | null; total: number; viewerId: string | null; admin?: boolean }) {
  const media = await loadSiteMedia(db, options.flatMap(mediaIdsOf));
  const contents = await contentInfo(db, options.map((x) => x.content_id).filter((x): x is string => !!x));
  const nominators = options.filter((x) => x.nominated_by).map((x) => x.nominated_by!);
  const names = new Map<string, string>();
  if (nominators.length) {
    const r = await db
      .prepare(`SELECT u.id, COALESCE(pi.display_name, u.login_name) AS name FROM users u LEFT JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify([...new Set(nominators)]))
      .all<{ id: string; name: string }>();
    for (const x of r.results) names.set(x.id, x.name);
  }
  let list = options.map((x) => {
    const t = o.counts?.get(x.id);
    const votes = t?.votes ?? 0;
    return {
      id: x.id,
      label: x.label,
      description: x.description,
      status: x.status,
      sort_order: x.sort_order,
      media: mediaIdsOf(x).map((id) => media.get(id)).filter((m): m is SiteMediaRow => !!m).map(siteMediaView),
      content: x.content_id ? (() => { const c = contents.get(x.content_id!); return c ? { id: c.id, kind: c.kind, title: c.title, link: c.link, poster: c.poster, available: c.available } : null; })() : null,
      nominator: x.nominated_by ? names.get(x.nominated_by) ?? "会员" : null,
      ...(o.admin ? { nominated_by: x.nominated_by, review_note: x.review_note } : {}),
      ...(o.visible
        ? { votes: p.show_counts || o.admin ? votes : null, voters: p.show_counts || o.admin ? t?.voters ?? 0 : null, percent: o.total ? Math.round((votes / o.total) * 1000) / 10 : 0 }
        : {}),
    };
  });
  if (o.visible) {
    const ranked = [...list].sort((a, b) => (o.counts?.get(b.id)?.votes ?? 0) - (o.counts?.get(a.id)?.votes ?? 0) || (o.counts?.get(b.id)?.voters ?? 0) - (o.counts?.get(a.id)?.voters ?? 0) || a.sort_order - b.sort_order);
    const rankOf = new Map(ranked.map((x, i) => [x.id, i + 1]));
    list = list.map((x) => ({ ...x, rank: rankOf.get(x.id)! }));
  }
  if (p.shuffle && !o.admin) list.sort((a, b) => fnv(a.id + (o.viewerId ?? "")) - fnv(b.id + (o.viewerId ?? "")));
  else list.sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label));
  return list;
}

export async function coverView(db: D1Database, id: string | null) {
  if (!id) return null;
  const m = (await loadSiteMedia(db, [id])).get(id);
  return m ? siteMediaView(m) : null;
}

export function rulesView(p: PollRow) {
  return {
    vote_mode: p.vote_mode,
    max_choices: p.max_choices,
    ballot_daily: p.ballot_daily === 1,
    free_votes_per_day: p.free_votes_per_day,
    allow_repeat: p.allow_repeat === 1,
    allow_revoke: p.allow_revoke === 1,
    results_visibility: p.results_visibility,
    show_counts: p.show_counts === 1,
    require_email: p.require_email === 1,
    min_account_days: p.min_account_days,
    min_level: p.min_level,
    exclude_staff: p.exclude_staff === 1,
    paid_vote_cost: p.paid_vote_cost,
    paid_votes_per_day: p.paid_votes_per_day,
    vote_reward_points: p.vote_reward_points,
    reward_target: p.reward_target,
    reward_tiers: parseTiers(p.reward_tiers_json),
    reward_badge_ranks: p.reward_badge_id ? p.reward_badge_ranks : 0,
    nominations: p.nominations === 1,
    nomination_end_at: iso(p.nomination_end_at ?? p.end_at),
    nominations_per_user: p.nominations_per_user,
    nomination_media: p.nomination_media === 1,
  };
}

export const nominationOpen = (p: PollRow, now = nowMs()) =>
  p.nominations === 1 && p.status === "published" && !p.settled_at && now < (p.nomination_end_at ?? p.end_at) && now < p.end_at;

// ── 结算 ────────────────────────────────────────────────────────
export async function settlePoll(env: Env, p: PollRow, now = nowMs()): Promise<{ options: number; rewarded: number }> {
  const db = env.DB;
  if (p.settled_at) throw new AppError("INVALID_STATE_TRANSITION", { reason: "already_settled" });
  const options = (await db.prepare(`SELECT * FROM poll_options WHERE poll_id = ?1 AND status = 'active'`).bind(p.id).all<OptionRow>()).results;
  const counts = await tally(db, p);
  const ranked = [...options].sort(
    (a, b) => (counts.get(b.id)?.votes ?? 0) - (counts.get(a.id)?.votes ?? 0) || (counts.get(b.id)?.voters ?? 0) - (counts.get(a.id)?.voters ?? 0) || a.sort_order - b.sort_order,
  );
  const tiers = parseTiers(p.reward_tiers_json);
  const contents = await contentInfo(db, ranked.map((o) => o.content_id).filter((x): x is string => !!x));
  const rows = ranked.map((o, i) => {
    const votes = counts.get(o.id)?.votes ?? 0;
    const recipient =
      p.reward_target === "author" ? (o.content_id && contents.get(o.content_id)?.available ? contents.get(o.content_id)!.author_user_id : null)
      : p.reward_target === "nominator" ? o.nominated_by
      : null;
    const pts = recipient && votes > 0 ? pointsForRank(tiers, i + 1) : 0;
    return { o, rank: i + 1, votes, voters: counts.get(o.id)?.voters ?? 0, recipient, pts };
  });
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE polls SET settled_at = ?2, updated_at = ?2 WHERE id = ?1 AND settled_at IS NULL AND status = 'published'`).bind(p.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    ...rows.map((r) =>
      db.prepare(`INSERT INTO poll_results (poll_id, option_id, rank, label, votes, voters, points, recipient_user_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
        .bind(p.id, r.o.id, r.rank, r.o.label, r.votes, r.voters, r.pts, r.recipient),
    ),
  ];
  for (const r of rows.filter((x) => x.pts > 0)) {
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(r.recipient, now),
      db.prepare(`INSERT OR IGNORE INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
        .bind(newId("pl"), r.recipient, r.pts, `poll:win:${p.id}:${r.o.id}`, `投票「${p.title}」第 ${r.rank} 名：${r.o.label}`, now),
    );
  }
  for (const r of rows.filter((x) => x.recipient && x.votes > 0 && (x.pts > 0 || (p.reward_badge_id && x.rank <= p.reward_badge_ranks)))) {
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`)
        .bind(newId("ntf"), r.recipient, `投票「${p.title}」第 ${r.rank} 名${r.pts > 0 ? ` +${r.pts} 积分` : ""}`, `「${r.o.label}」获得 ${r.votes} 票${p.reward_target === "nominator" ? "（你提名的）" : ""}`, `/polls/${p.id}`, `poll:win:${p.id}:${r.o.id}`, now),
    );
    if (p.reward_badge_id && r.rank <= p.reward_badge_ranks) {
      stmts.push(db.prepare(`INSERT OR IGNORE INTO achievement_grants (badge_id, user_id) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM achievement_badges WHERE id = ?1)`).bind(p.reward_badge_id, r.recipient));
    }
  }
  // 通知所有参与者（作废的票不算）
  stmts.push(
    db
      .prepare(
        `INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
         SELECT 'ntf_' || lower(hex(randomblob(12))), user_id, 'system', '你参与的投票结果公布了', '「' || ?2 || '」已结束，来看看最终排名', '/polls/' || ?1, 'poll:result:' || ?1 || ':' || user_id, ?3
         FROM (SELECT DISTINCT user_id FROM poll_votes WHERE poll_id = ?1 AND voided_at IS NULL)`,
      )
      .bind(p.id, p.title, now),
  );
  await db.batch(stmts);
  return { options: rows.length, rewarded: rows.filter((x) => x.pts > 0).length };
}

/** 定时任务入口：到期的投票逐一结算 */
export async function runPolls(env: Env, now: number): Promise<{ polls_settled: number; polls_rewarded: number }> {
  const out = { polls_settled: 0, polls_rewarded: 0 };
  const due = await env.DB.prepare(`SELECT * FROM polls WHERE status = 'published' AND settled_at IS NULL AND end_at <= ?1 ORDER BY end_at LIMIT 5`).bind(now).all<PollRow>();
  for (const p of due.results) {
    try {
      const r = await settlePoll(env, p, now);
      out.polls_settled++;
      out.polls_rewarded += r.rewarded;
    } catch (e) {
      const still = await env.DB.prepare(`SELECT settled_at FROM polls WHERE id = ?1`).bind(p.id).first<number | null>("settled_at");
      if (!still) console.error(JSON.stringify({ level: "error", job: "polls", poll: p.id, message: String((e as Error)?.message ?? e).slice(0, 300) }));
    }
  }
  return out;
}

export async function pollSettings(db: D1Database): Promise<SiteSettings> {
  return (await loadSettings(db)).values;
}
