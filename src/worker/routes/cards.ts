import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireUser, requireStaff } from "../auth/session";
import { decide, requirePermission } from "../auth/authz";
import { DAY, MINUTE, iso, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { normalizeLogin } from "../services/users";
import { drawPack } from "../services/card-draw";
import { voucherCode } from "./rewards";
import { requireVerifiedEmail } from "../services/limits";
import { CRAFTABLE, CRAFT_DEFAULT, type CraftRecipe, DISMANTLE_POINTS, RARITIES, RARITY_ODDS, RARITY_RANK, TRADE_DAILY_MAX, TRADE_MAX_OPEN, TRADE_MAX_WANTED, TRADE_MIN_COPIES, TRANSFER_DAILY_MAX, TRANSFER_MIN_COPIES, type CardRarity } from "../../shared/cards";

/**
 * 票根盲盒（会员端）：
 *   GET  /cards                         系列、全部卡款（标题与稀有度公开，剧情文案只给已拥有者）、我的收藏统计、余额、保底进度
 *   POST /cards/packs                   开一包（原子：扣分 + 卡包 + 编号发放；发行量由触发器把关）
 *   GET  /me/cards                      我的全部票根（含编号）
 *   POST /me/cards/dismantle            分解（编号作废，不回卡池），按稀有度返还积分
 *   POST /me/cards/transfer             转赠给其他会员（按登录名）
 *   GET  /me/cards/transfers            转赠记录
 *   GET  /cards/art/:series/:file       卡面原图：持有者 / 工作人员
 *   GET  /cards/teaser/:series/:file    模糊预览（未拥有也可看）
 * 后台（rewards.manage）：
 *   GET  /admin/cards                   系列状态、每款发行 / 剩余 / 分解统计、最近开包
 *   PATCH /admin/cards/series/:id       上下架、价格、保底
 */
export const cardRoutes = new Hono<AppBindings>();
export const adminCardRoutes = new Hono<AppBindings>();

interface SeriesRow { id: string; title: string; subtitle: string; status: string; pack_cost: number; pack_size: number; pity_every: number; version: number; odds_json: string | null; dismantle_json: string | null; sale_starts_at: number | null; bundle_reward_id: string | null; unlocked_pack_cost: number | null; pack_limit: number | null; daily_user_limit: number | null; craft_json?: string | null }

/** 预告中：已设为开售，但开卖时间还没到（看得到、买不了） */
/** 北京时间 11月29日 21:00 */
const fmtBj = (ms: number) => { const d = new Date(ms + 8 * 3600000); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`; };
const isPreview = (s: Pick<SeriesRow, "status" | "sale_starts_at">, now = nowMs()) => s.status === "on_sale" && s.sale_starts_at != null && s.sale_starts_at > now;

interface BundleSticker { id: string; title: string; cost: number; version: number; cover_key: string | null; preview_keys: string; sticker_keys: string; per_user_limit: number }
/** 组合包可搭配的表情：在售未过期的微信表情（非活动赠品）；登录时排除已兑换满的。第一次只能选该弹指定的那套。 */
async function bundleOptions(db: D1Database, s: SeriesRow, userId: string | null) {
  if (!s.bundle_reward_id) return null;
  const now = nowMs();
  const rows = (await db.prepare(`SELECT r.id, r.title, r.cost, r.version, r.cover_key, r.preview_keys, r.sticker_keys, r.per_user_limit,
        ${userId ? `(SELECT COUNT(*) FROM reward_redemptions rd WHERE rd.reward_id = r.id AND rd.user_id = ?2 AND rd.status != 'revoked')` : "0"} AS mine
      FROM rewards r
      WHERE r.status = 'on_sale' AND r.category = 'wechat' AND r.pack_key IS NOT NULL AND (r.sale_ends_at IS NULL OR r.sale_ends_at > ?1)
        AND NOT EXISTS (SELECT 1 FROM campaign_gifts g WHERE g.reward_id = r.id)
        AND (r.bundle_series_id IS NULL OR r.bundle_series_id = ?3)
      ORDER BY CASE WHEN r.id = ?4 THEN 0 ELSE 1 END, r.sort_order DESC, r.created_at DESC LIMIT 100`)
    .bind(now, userId ?? "", s.id, s.bundle_reward_id).all<BundleSticker & { mine: number }>()).results;
  const first = rows.find((r) => r.id === s.bundle_reward_id) ?? null;
  const unlocked = !!userId && !!first && first.mine > 0;
  const view = (r: BundleSticker) => {
    const prev = JSON.parse(r.preview_keys || "[]") as string[];
    const cover = r.cover_key ?? prev[0];
    return { id: r.id, title: r.title, version: r.version, sticker_count: (JSON.parse(r.sticker_keys || "[]") as string[]).length, cover_url: cover ? `/api/v1/rewards/${r.id}/images/${fileOf(cover)}` : null };
  };
  const open = rows.filter((r) => r.mine < r.per_user_limit);
  // 解锁后不再搭配表情，直接按解锁价单买卡包（不限数量）
  const options = unlocked ? [] : open.filter((r) => r.id === s.bundle_reward_id);
  return { first: first ? view(first) : null, unlocked, options: options.map(view), left: options.length, all: rows, unlocked_cost: s.unlocked_pack_cost ?? s.pack_cost };
}

/** 单张概率（0～1）：后台设定的万分比，没设定时用默认值 */
function seriesOdds(s: Pick<SeriesRow, "odds_json">): Record<CardRarity, number> {
  try {
    const v = s.odds_json ? JSON.parse(s.odds_json) as Record<string, number> : null;
    if (v && RARITIES.every((r) => Number.isFinite(v[r]) && v[r]! >= 0)) return Object.fromEntries(RARITIES.map((r) => [r, v[r]! / 10000])) as Record<CardRarity, number>;
  } catch { /* 用默认 */ }
  return RARITY_ODDS;
}
function seriesDismantle(s: Pick<SeriesRow, "dismantle_json"> | null): Record<CardRarity, number> {
  try {
    const v = s?.dismantle_json ? JSON.parse(s.dismantle_json) as Record<string, number> : null;
    if (v && RARITIES.every((r) => Number.isInteger(v[r]) && v[r]! >= 0)) return v as Record<CardRarity, number>;
  } catch { /* 用默认 */ }
  return DISMANTLE_POINTS;
}
/** 各弹的分解积分（按卡所属的弹计算） */
async function dismantleBySeries(db: D1Database): Promise<(seriesId: string) => Record<CardRarity, number>> {
  const rows = (await db.prepare(`SELECT id, dismantle_json FROM card_series`).all<{ id: string; dismantle_json: string | null }>()).results;
  const m = new Map(rows.map((r) => [r.id, seriesDismantle(r)]));
  return (id) => m.get(id) ?? DISMANTLE_POINTS;
}
interface CardRow {
  id: string; series_id: string; code: string; rarity: CardRarity; title: string; episode_label: string; quote: string | null; story: string;
  supply: number; issued_count: number; dismantled_count: number; art_key: string; teaser_key: string; sort_order: number; active: number;
}
interface CopyRow { id: string; card_id: string; serial: number; owner_id: string; status: string; obtained_via: string; obtained_at: number; pack_id: string | null; slot: number | null }

const fileOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);
const artUrl = (c: CardRow) => `/api/v1/cards/art/${c.series_id}/${fileOf(c.art_key)}`;
const teaserUrl = (c: CardRow) => `/api/v1/cards/teaser/${c.series_id}/${fileOf(c.teaser_key)}`;

function cardPublic(c: CardRow, owned: boolean) {
  return {
    id: c.id, code: c.code, rarity: c.rarity, title: c.title, episode: c.episode_label,
    supply: c.supply, issued: c.issued_count, remaining: Math.max(0, c.supply - c.issued_count), dismantled: c.dismantled_count,
    teaser_url: teaserUrl(c),
    quote: owned ? c.quote : null, story: owned ? c.story : null, art_url: owned ? artUrl(c) : null,
  };
}

function copyView(cp: CopyRow, c: CardRow, pts: Record<CardRarity, number> = DISMANTLE_POINTS) {
  return {
    id: cp.id, card_id: c.id, code: c.code, serial: cp.serial, supply: c.supply, rarity: c.rarity, title: c.title, episode: c.episode_label,
    quote: c.quote, story: c.story, art_url: artUrl(c), teaser_url: teaserUrl(c),
    obtained_via: cp.obtained_via, obtained_at: iso(cp.obtained_at), dismantle_points: pts[c.rarity],
  };
}

/**
 * 多弹并存：?series=s2 指定某一弹；不指定时取最新一弹已开售（或暂停）的，草稿只给工作人员看。
 * 工作人员不指定时若还没有任何已开售的弹，就取最早的草稿（按顺序准备）。
 */
async function currentSeries(db: D1Database, staffView = false, wanted?: string | null) {
  let s: SeriesRow | null;
  if (wanted) {
    s = /^[a-z0-9]{1,10}$/.test(wanted) ? await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(wanted).first<SeriesRow>() : null;
    if (s && !staffView && s.status === "draft") s = null;
    if (!s) throw new AppError("RESOURCE_NOT_FOUND", { reason: "series_not_found", user_message: "这一弹还没开放" });
    return s;
  }
  // 默认：最新一弹正在卖的；没有就最新预告中的；再没有才是暂停的
  s = await db.prepare(`SELECT * FROM card_series WHERE status <> 'draft'
      ORDER BY CASE WHEN status = 'on_sale' AND (sale_starts_at IS NULL OR sale_starts_at <= ?1) THEN 0 WHEN status = 'on_sale' THEN 1 ELSE 2 END, created_at DESC LIMIT 1`).bind(nowMs()).first<SeriesRow>();
  if (!s && staffView) s = await db.prepare(`SELECT * FROM card_series ORDER BY created_at LIMIT 1`).first<SeriesRow>();
  if (!s) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "cards_unavailable", user_message: "票根盲盒暂未开放" });
  return s;
}

const seriesList = async (db: D1Database, staffView: boolean) =>
  (await db.prepare(`SELECT id, title, subtitle, status, sale_starts_at FROM card_series ${staffView ? "" : "WHERE status <> 'draft'"} ORDER BY created_at`).all<{ id: string; title: string; subtitle: string; status: string; sale_starts_at: number | null }>()).results
    .map(({ sale_starts_at, ...x }) => ({ ...x, preview: isPreview({ status: x.status, sale_starts_at }), sale_starts_at: iso(sale_starts_at) }));

const loadCards = (db: D1Database, seriesId: string) =>
  db.prepare(`SELECT * FROM cards WHERE series_id = ?1 ORDER BY sort_order`).bind(seriesId).all<CardRow>().then((r) => r.results);

const balanceOf = async (db: D1Database, userId: string) =>
  (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;

/** SSR 以上还剩几张；为 0 时保底暂停 */
function highTierLeft(cards: { rarity: CardRarity; supply: number; issued_count: number }[]): number {
  return cards.reduce((a, x) => a + (RARITY_RANK[x.rarity] >= RARITY_RANK.SSR ? Math.max(0, x.supply - x.issued_count) : 0), 0);
}

async function packsSinceSsr(db: D1Database, userId: string, seriesId: string) {
  const r = await db
    .prepare(`SELECT COUNT(*) AS n FROM card_packs WHERE user_id = ?1 AND series_id = ?2
      AND created_at > COALESCE((SELECT MAX(created_at) FROM card_packs WHERE user_id = ?1 AND series_id = ?2 AND has_ssr = 1), 0)`)
    .bind(userId, seriesId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** 本弹已卖出的包数 */
const packsSold = async (db: D1Database, seriesId: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM card_packs WHERE series_id = ?1`).bind(seriesId).first<number>("n")) ?? 0;
/** 今天（北京时间）这位会员在本弹已开的包数 */
const todayStartUtc = (ms: number) => nextBusinessDayStartUtc(ms) - DAY;
const packsToday = async (db: D1Database, userId: string, seriesId: string, ms: number) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM card_packs WHERE user_id = ?1 AND series_id = ?2 AND created_at >= ?3`).bind(userId, seriesId, todayStartUtc(ms)).first<number>("n")) ?? 0;
/** 活动限量：先用友好的提示拦下，批次里还有 batch_guard 兜底 */
async function checkPackLimits(db: D1Database, s: SeriesRow, userId: string, ms: number) {
  if (s.pack_limit != null && (await packsSold(db, s.id)) >= s.pack_limit) throw new AppError("OUT_OF_STOCK", { reason: "pack_limit_reached", user_message: "本弹卡包已售完" });
  if (s.daily_user_limit != null && (await packsToday(db, userId, s.id, ms)) >= s.daily_user_limit) {
    throw new AppError("RATE_LIMITED", { reason: "daily_user_limit", user_message: `本弹每人每天最多开 ${s.daily_user_limit} 包，明天再来吧` });
  }
}

/** 纸星星余额与流水（余额由 star_ledger 触发器维护，不足时整批中止） */
const starsOf = async (db: D1Database, userId: string) =>
  (await db.prepare(`SELECT balance FROM star_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;
const starStmt = (db: D1Database, userId: string, delta: number, kind: "dismantle" | "craft" | "shop" | "staff", sourceKey: string, reason: string, now: number) =>
  db.prepare(`INSERT INTO star_ledger (id, user_id, delta, kind, source_key, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(newId("sl"), userId, delta, kind, sourceKey, reason, now);
/** 各弹合成配方（只有 N / R） */
function seriesCraft(s: { craft_json?: string | null } | null): Record<"N" | "R", CraftRecipe> {
  try {
    const v = s?.craft_json ? JSON.parse(s.craft_json) as Record<string, CraftRecipe> : null;
    if (v && CRAFTABLE.every((r) => Number.isInteger(v[r]?.cards) && v[r]!.cards >= 1 && Number.isInteger(v[r]?.stars) && v[r]!.stars >= 0)) return { N: v.N!, R: v.R! };
  } catch { /* 用默认 */ }
  return CRAFT_DEFAULT;
}
/** 发一张指定款的新编号（合成 / 星星商店）：须启用中，发行量由触发器把关 */
const issueStmts = (db: D1Database, copyId: string, userId: string, cardId: string, now: number) => [
  db.prepare(`UPDATE cards SET issued_count = issued_count + 1 WHERE id = ?1 AND active = 1`).bind(cardId),
  guardChanged(db, "OUT_OF_STOCK"),
  db.prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, status, obtained_via, obtained_at, created_at)
              SELECT ?1, id, issued_count, ?2, 'owned', 'staff', ?3, ?3 FROM cards WHERE id = ?4`).bind(copyId, userId, now, cardId),
];

const isStaff = (c: Context<AppBindings>) => decide(c.get("actor"), "rewards.manage").allowed;

/** 某人某款“可动用”的票根张数：已拥有且没挂在交换所 */
const freeCountSql = (owner: string, card: string) =>
  `(SELECT COUNT(*) FROM card_copies x WHERE x.owner_id = ${owner} AND x.card_id = ${card} AND x.status = 'owned'
    AND NOT EXISTS (SELECT 1 FROM card_trades t WHERE t.offer_copy_id = x.id AND t.status = 'open'))`;
const freeCopies = async (db: D1Database, userId: string, cardId: string) =>
  (await db.prepare(`SELECT ${freeCountSql("?1", "?2")} AS n`).bind(userId, cardId).first<number>("n")) ?? 0;
const isListed = async (db: D1Database, copyId: string) =>
  !!(await db.prepare(`SELECT 1 FROM card_trades WHERE offer_copy_id = ?1 AND status = 'open'`).bind(copyId).first());

cardRoutes.get("/cards", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const staffView = isStaff(c);
  const s = await currentSeries(db, staffView, c.req.query("series"));
  const [cards, list, bundle] = await Promise.all([loadCards(db, s.id), seriesList(db, staffView), bundleOptions(db, s, actor?.userId ?? null)]);
  const mine = new Map<string, number>();
  let balance: number | null = null;
  let stars: number | null = null;
  let since = 0;
  if (actor) {
    stars = await starsOf(db, actor.userId);
    const [m, b, n] = await Promise.all([
      db.prepare(`SELECT card_id, COUNT(*) AS n FROM card_copies WHERE owner_id = ?1 AND status = 'owned' GROUP BY card_id`).bind(actor.userId).all<{ card_id: string; n: number }>(),
      balanceOf(db, actor.userId),
      packsSinceSsr(db, actor.userId, s.id),
    ]);
    for (const r of m.results) mine.set(r.card_id, r.n);
    balance = b;
    since = n;
  }
  const live = cards.filter((x) => x.active);
  const remaining = live.reduce((a, x) => a + Math.max(0, x.supply - x.issued_count), 0);
  const highLeft = highTierLeft(live);
  const limitHit = s.pack_limit != null && (await packsSold(db, s.id)) >= s.pack_limit;
  // 暂停的卡款：没发行过的对会员隐藏（例如刚新增、还在准备卡面）；已发行的照常出现在集卡册
  const shown = staffView ? cards : cards.filter((x) => x.active || x.issued_count > 0);
  return ok(c, {
    series: {
      id: s.id, title: s.title, subtitle: s.subtitle, status: s.status, pack_cost: s.pack_cost, pack_size: s.pack_size, pity_every: s.pity_every, version: s.version,
      // 剩余张数 / 可开包数只给后台看，会员端只知道卖完没有
      sold_out: remaining < s.pack_size || limitHit,
      daily_user_limit: s.daily_user_limit,
      high_tier_left: highLeft, pity_available: highLeft > 0,
      sale_starts_at: iso(s.sale_starts_at), preview: isPreview(s),
    },
    // 组合包：卡包只和一套表情一起卖；options = 这次可以搭配的表情（第一次只有指定那套）
    bundle: bundle ? { first: bundle.first, unlocked: bundle.unlocked, options: bundle.options, left: bundle.left, unlocked_cost: bundle.unlocked_cost } : null,
    series_list: list,
    odds: seriesOdds(s),
    dismantle_points: seriesDismantle(s),
    craft: seriesCraft(s),
    stars,
    transfer_daily_max: TRANSFER_DAILY_MAX,
    trade: { daily_max: TRADE_DAILY_MAX, max_open: TRADE_MAX_OPEN, max_wanted: TRADE_MAX_WANTED },
    logged_in: !!actor,
    balance,
    // SSR/UR 全部发完时保底暂停：不再显示“下一包必出”，计数照常累积，补卡或新弹后恢复
    pity: actor ? { packs_since_ssr: since, available: highLeft > 0, next_is_pity: highLeft > 0 && since >= s.pity_every } : null,
    cards: shown.map((x) => ({ ...cardPublic(x, mine.has(x.id) || staffView), owned_count: mine.get(x.id) ?? 0, active: !!x.active })),
  });
});

const PackBody = z.object({
  series_id: z.string().max(40), version: z.number().int().min(1), cost: z.number().int().min(1), idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  reward_id: z.string().regex(/^rw_[a-z0-9]{10,40}$/).optional(), // 组合包：这次搭配的表情
}).strict();

async function packResult(db: D1Database, packId: string) {
  const rows = await db.prepare(`${COPY_SELECT} WHERE cp.pack_id = ?1 ORDER BY cp.slot`).bind(packId).all<JoinedRow>();
  const pts = await dismantleBySeries(db);
  return rows.results.map((r) => ({ ...joinedView(r, pts(r.series_id)), is_new: false }));
}

cardRoutes.post("/cards/packs", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, PackBody);
  const db = c.env.DB;
  const replay = await db.prepare(`SELECT id, series_id, pity_used FROM card_packs WHERE user_id = ?1 AND idempotency_key = ?2`).bind(actor.userId, body.idempotency_key).first<{ id: string; series_id: string; pity_used: number }>();
  if (replay) {
    if (replay.series_id !== body.series_id) throw new AppError("IDEMPOTENCY_CONFLICT");
    return ok(c, { pack: { id: replay.id, pity_used: !!replay.pity_used, cards: await packResult(db, replay.id) }, balance: await balanceOf(db, actor.userId), replay: true });
  }
  await rateLimit(db, `cardpack:${actor.userId}`, 30, 10 * MINUTE, { reason: "pack_rate", user_message: "开包太快了，休息几分钟再来" });
  const s = await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(body.series_id).first<SeriesRow>();
  if (!s || s.status !== "on_sale") throw new AppError("REWARD_UNAVAILABLE", { reason: "series_off_sale", user_message: "卡包暂未开售" });
  if (isPreview(s)) throw new AppError("REWARD_UNAVAILABLE", { reason: "series_preview", user_message: `本弹将于 ${fmtBj(s.sale_starts_at!)} 开售，敬请期待` });
  // 组合包：必须带上这次搭配的表情，且在可选范围内（第一次只能是指定那套；每套表情每人限兑次数照旧）
  let sticker: BundleSticker | null = null;
  const b0 = s.bundle_reward_id ? (await bundleOptions(db, s, actor.userId))! : null;
  if (b0?.unlocked && body.reward_id) throw new AppError("VALIDATION_FAILED", { reason: "bundle_already_unlocked", user_message: "你已解锁组合包，之后直接单买卡包即可" });
  if (b0 && !b0.unlocked) {
    if (!body.reward_id) throw new AppError("REWARD_UNAVAILABLE", { reason: "bundle_reward_required", user_message: "请先购买「" + (b0.first?.title ?? "指定表情") + "」组合包，解锁后才能单买卡包" });
    const b = b0;
    if (!b.options.some((o) => o.id === body.reward_id)) {
      throw new AppError("REWARD_UNAVAILABLE", {
        reason: "bundle_reward_invalid",
        user_message: !b.unlocked ? "第一次购买需搭配「" + (b.first?.title ?? "指定表情") + "」" : b.left === 0 ? "可搭配的表情你都已经拥有了，组合包已买满" : "这套表情不能搭配，请刷新后重选",
      });
    }
    sticker = b.all.find((r) => r.id === body.reward_id)!;
  } else if (body.reward_id) throw new AppError("VALIDATION_FAILED", { reason: "not_bundle" });
  const cost = sticker || !s.bundle_reward_id ? s.pack_cost : s.unlocked_pack_cost ?? s.pack_cost;
  if (s.version !== body.version || cost !== body.cost) throw new AppError("REWARD_UNAVAILABLE", { reason: "price_changed" });
  const pity = (await packsSinceSsr(db, actor.userId, s.id)) >= s.pity_every;

  for (let attempt = 0; attempt < 3; attempt++) {
    await checkPackLimits(db, s, actor.userId, nowMs());
    const cards = await loadCards(db, s.id);
    const byId = new Map(cards.map((x) => [x.id, x]));
    const pityOn = pity && highTierLeft(cards.filter((x) => x.active)) > 0; // SSR/UR 发完则保底暂停，计数保留到补卡后
    const picks = drawPack(cards.filter((x) => x.active).map((x) => ({ id: x.id, rarity: x.rarity, remaining: x.supply - x.issued_count })), s.pack_size, { pity: pityOn, odds: seriesOdds(s) });
    if (!picks) throw new AppError("OUT_OF_STOCK", { reason: "series_sold_out", user_message: "本弹票根已全部发行完毕" });
    const hasSsr = picks.some((id) => RARITY_RANK[byId.get(id)!.rarity] >= RARITY_RANK.SSR);
    const pityUsed = pityOn && hasSsr;
    const before = new Set((await db.prepare(`SELECT DISTINCT card_id FROM card_copies WHERE owner_id = ?1 AND status = 'owned'`).bind(actor.userId).all<{ card_id: string }>()).results.map((r) => r.card_id));
    const now = nowMs();
    const packId = newId("cpk");
    const ledgerId = newId("pl");
    const rdId = sticker ? newId("rd") : null;
    const rdCode = sticker ? voucherCode() : null;
    const stmts: D1PreparedStatement[] = [
      guardSql(db, "REWARD_UNAVAILABLE", `EXISTS (SELECT 1 FROM card_series WHERE id = ?2 AND status = 'on_sale' AND version = ?3 AND pack_cost = ?4 AND (sale_starts_at IS NULL OR sale_starts_at <= ?5))`, s.id, s.version, s.pack_cost, now),
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
      guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, cost, actor.userId),
      // 单买卡包须已解锁组合包（并发兜底）
      ...(!sticker && s.bundle_reward_id ? [guardSql(db, "REWARD_UNAVAILABLE", `EXISTS (SELECT 1 FROM reward_redemptions WHERE reward_id = ?2 AND user_id = ?3 AND status != 'revoked')`, s.bundle_reward_id, actor.userId)] : []),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
        .bind(ledgerId, actor.userId, -cost, `cardpack:${packId}`, sticker ? `「${s.title}」组合包：票根卡包 + ${sticker.title}` : `开启「${s.title}」票根卡包`, now),
      // 活动限量兜底：同一批次内再数一次（D1 批次是单一事务，并发也不会超卖）
      guardSql(db, "OUT_OF_STOCK", `(SELECT pack_limit FROM card_series WHERE id = ?2) IS NULL OR (SELECT COUNT(*) FROM card_packs WHERE series_id = ?2) < (SELECT pack_limit FROM card_series WHERE id = ?2)`, s.id),
      guardSql(db, "RATE_LIMITED", `(SELECT daily_user_limit FROM card_series WHERE id = ?2) IS NULL OR (SELECT COUNT(*) FROM card_packs WHERE series_id = ?2 AND user_id = ?3 AND created_at >= ?4) < (SELECT daily_user_limit FROM card_series WHERE id = ?2)`, s.id, actor.userId, todayStartUtc(now)),
      db.prepare(`INSERT INTO card_packs (id, user_id, series_id, cost, ledger_id, idempotency_key, has_ssr, pity_used, created_at, redemption_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`)
        .bind(packId, actor.userId, s.id, cost, ledgerId, body.idempotency_key, hasSsr ? 1 : 0, pityUsed ? 1 : 0, now, rdId),
    ];
    if (sticker) {
      stmts.push(
        // 第一次必须是指定那套：并发时以数据库为准再确认一次
        guardSql(db, "REWARD_UNAVAILABLE", `?2 = ?3 OR EXISTS (SELECT 1 FROM reward_redemptions WHERE reward_id = ?3 AND user_id = ?4 AND status != 'revoked')`, sticker.id, s.bundle_reward_id, actor.userId),
        // 表情兑换单与卡包共用同一笔扣分；在售、价格版本、每人限兑由原有触发器把关
        db.prepare(`INSERT INTO reward_redemptions (id, reward_id, user_id, reward_version, title_snapshot, cost, code, status, idempotency_key, ledger_id, created_at)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'issued', ?8, ?9, ?10)`)
          .bind(rdId, sticker.id, actor.userId, sticker.version, `${sticker.title}（${s.title}组合包）`, sticker.cost, rdCode, `bundle:${body.idempotency_key}`, ledgerId, now),
        db.prepare(`UPDATE rewards SET redeemed_count = redeemed_count + 1 WHERE id = ?1`).bind(sticker.id),
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards?tab=mine', ?5, ?6)`)
          .bind(newId("ntf"), actor.userId, `组合包购买成功 -${s.pack_cost} 积分`, `「${sticker.title}」核销码 ${rdCode}，可在“我的兑换”预览和下载；卡包已开启，票根在集卡册`, `redeem:${rdId}`, now),
      );
    }
    picks.forEach((cardId, slot) => {
      stmts.push(
        db.prepare(`UPDATE cards SET issued_count = issued_count + 1 WHERE id = ?1`).bind(cardId),
        db.prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, status, pack_id, slot, obtained_via, obtained_at, created_at)
                    SELECT ?1, id, issued_count, ?2, 'owned', ?3, ?4, 'pack', ?5, ?5 FROM cards WHERE id = ?6`)
          .bind(newId("cc"), actor.userId, packId, slot, now, cardId),
      );
    });
    try {
      await runBatch(db, stmts);
    } catch (e) {
      if (e instanceof AppError && e.code === "OUT_OF_STOCK" && attempt < 2) continue; // 并发抢到同一款的最后几张：换一组重抽
      if (String((e as Error).message).includes("idempotency_key")) {
        const again = await db.prepare(`SELECT id, pity_used FROM card_packs WHERE user_id = ?1 AND idempotency_key = ?2`).bind(actor.userId, body.idempotency_key).first<{ id: string; pity_used: number }>();
        if (again) return ok(c, { pack: { id: again.id, pity_used: !!again.pity_used, cards: await packResult(db, again.id) }, balance: await balanceOf(db, actor.userId), replay: true });
      }
      throw e;
    }
    const seen = new Set(before);
    const result = (await packResult(db, packId)).map((x) => {
      const isNew = !seen.has(x.card_id);
      seen.add(x.card_id);
      return { ...x, is_new: isNew };
    });
    return ok(c, { pack: { id: packId, pity_used: pityUsed, cards: result }, sticker: sticker ? { id: sticker.id, title: sticker.title, code: rdCode } : null, balance: await balanceOf(db, actor.userId), replay: false }, 201);
  }
  throw new AppError("OUT_OF_STOCK");
});

/**
 * 活动赠送一包（一番赏 B 赏等）：先记一笔活动奖励 +价格，再按正常开包扣回，账目两清；
 * 不计保底、不受活动限量 / 每日限量约束，发行量照样由触发器把关。
 * 返回要放进同一批次的语句；该弹票根不够一包时返回 null（调用方改发积分）。
 */
export async function freePackPlan(db: D1Database, userId: string, seriesId: string, sourceKey: string, label: string, now: number) {
  const s = await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(seriesId).first<SeriesRow>();
  if (!s) return null;
  const cards = await loadCards(db, s.id);
  const byId = new Map(cards.map((x) => [x.id, x]));
  const picks = drawPack(cards.filter((x) => x.active).map((x) => ({ id: x.id, rarity: x.rarity, remaining: x.supply - x.issued_count })), s.pack_size, { pity: false, odds: seriesOdds(s) });
  if (!picks) return null;
  const packId = newId("cpk");
  const giftLedger = newId("pl");
  const ledgerId = newId("pl");
  const hasSsr = picks.some((id) => RARITY_RANK[byId.get(id)!.rarity] >= RARITY_RANK.SSR);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(userId, now),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
      .bind(giftLedger, userId, s.pack_cost, sourceKey, `${label}（赠送「${s.title}」卡包）`, now),
    db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
      .bind(ledgerId, userId, -s.pack_cost, `cardpack:${packId}`, `开启「${s.title}」票根卡包（${label}）`, now),
    db.prepare(`INSERT INTO card_packs (id, user_id, series_id, cost, ledger_id, idempotency_key, has_ssr, pity_used, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)`)
      .bind(packId, userId, s.id, s.pack_cost, ledgerId, `gift-${packId}`, hasSsr ? 1 : 0, now),
  ];
  picks.forEach((cardId, slot) => {
    stmts.push(
      db.prepare(`UPDATE cards SET issued_count = issued_count + 1 WHERE id = ?1`).bind(cardId),
      db.prepare(`INSERT INTO card_copies (id, card_id, serial, owner_id, status, pack_id, slot, obtained_via, obtained_at, created_at)
                  SELECT ?1, id, issued_count, ?2, 'owned', ?3, ?4, 'pack', ?5, ?5 FROM cards WHERE id = ?6`)
        .bind(newId("cc"), userId, packId, slot, now, cardId),
    );
  });
  return { stmts, packId, seriesTitle: s.title };
}
/** 某个卡包开出的票根（给活动开奖展示用） */
export const packCards = (db: D1Database, packId: string) => packResult(db, packId);

const COPY_SELECT = `SELECT cp.id AS copy_id, cp.serial, cp.owner_id, cp.status, cp.obtained_via, cp.obtained_at, cp.pack_id, cp.slot, c.* FROM card_copies cp JOIN cards c ON c.id = cp.card_id`;
type JoinedRow = CardRow & { copy_id: string; serial: number; owner_id: string; status: string; obtained_via: string; obtained_at: number; pack_id: string | null; slot: number | null };
const joinedView = (r: JoinedRow, pts?: Record<CardRarity, number>) => copyView({ id: r.copy_id, card_id: r.id, serial: r.serial, owner_id: r.owner_id, status: r.status, obtained_via: r.obtained_via, obtained_at: r.obtained_at, pack_id: r.pack_id, slot: r.slot }, r, pts);

cardRoutes.get("/me/cards", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const [rows, gifts] = await Promise.all([
    db.prepare(`${COPY_SELECT} WHERE cp.owner_id = ?1 AND cp.status = 'owned' ORDER BY c.sort_order, cp.serial LIMIT 5000`).bind(actor.userId).all<JoinedRow>(),
    // 每张转赠得来的票根：最近一次转给我的人（回赠用）
    db.prepare(`SELECT t.copy_id, t.message, u.login_name, COALESCE(p.display_name, u.login_name) AS name, u.default_identity_id AS profile_id
      FROM card_transfers t JOIN card_copies cp ON cp.id = t.copy_id AND cp.owner_id = ?1 AND cp.status = 'owned' AND cp.obtained_via = 'transfer'
      JOIN users u ON u.id = t.from_user LEFT JOIN public_identities p ON p.id = u.default_identity_id
      WHERE t.to_user = ?1 ORDER BY t.created_at`).bind(actor.userId)
      .all<{ copy_id: string; message: string; login_name: string; name: string; profile_id: string | null }>(),
  ]);
  const listed = new Map((await db.prepare(`SELECT id, offer_copy_id FROM card_trades WHERE owner_id = ?1 AND status = 'open'`).bind(actor.userId).all<{ id: string; offer_copy_id: string }>())
    .results.map((t) => [t.offer_copy_id, t.id]));
  const from = new Map(gifts.results.map((g) => [g.copy_id, { login_name: g.login_name, name: g.name, profile_id: g.profile_id, message: g.message }]));
  const pts = await dismantleBySeries(db);
  const src = new Map((await db.prepare(`SELECT copy_id, kind FROM card_star_issues WHERE user_id = ?1`).bind(actor.userId).all<{ copy_id: string; kind: string }>()).results.map((x) => [x.copy_id, x.kind]));
  return ok(c, rows.results.map((r) => ({ ...joinedView(r, pts(r.series_id)), source: src.get(r.copy_id) ?? r.obtained_via, gift_from: r.obtained_via === "transfer" ? from.get(r.copy_id) ?? null : null, listed_trade: listed.get(r.copy_id) ?? null })));
});

const DismantleBody = z.object({ copy_ids: z.array(z.string().regex(/^cc_[a-z0-9]{10,40}$/)).min(1).max(200) }).strict();

cardRoutes.post("/me/cards/dismantle", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, DismantleBody);
  const db = c.env.DB;
  const ids = [...new Set(body.copy_ids)];
  await rateLimit(db, `carddis:${actor.userId}`, 60, 10 * MINUTE, { reason: "dismantle_rate", user_message: "操作太频繁，请稍后再试" });
  const ph = ids.map((_, i) => `?${i + 2}`).join(",");
  const rows = (await db.prepare(`${COPY_SELECT} WHERE cp.owner_id = ?1 AND cp.status = 'owned' AND cp.id IN (${ph})`).bind(actor.userId, ...ids).all<JoinedRow>()).results;
  if (rows.length !== ids.length) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "部分票根已不在你的收藏中，请刷新后重试" });
  const listed = await db.prepare(`SELECT 1 FROM card_trades WHERE status = 'open' AND offer_copy_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) LIMIT 1`).bind(...ids).first();
  if (listed) throw new AppError("INVALID_STATE_TRANSITION", { reason: "copy_listed", user_message: "这张票根正挂在交换所，先撤下才能分解" });
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now)];
  const dpts = await dismantleBySeries(db);
  let credited = 0;
  for (const r of rows) {
    const pts = dpts(r.series_id)[r.rarity];
    credited += pts;
    stmts.push(
      db.prepare(`UPDATE card_copies SET status = 'dismantled', dismantled_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND status = 'owned'`).bind(r.copy_id, actor.userId, now),
      guardChanged(db, "INVALID_STATE_TRANSITION"),
      db.prepare(`UPDATE cards SET dismantled_count = dismantled_count + 1 WHERE id = ?1`).bind(r.id),
    );
    // 0079 起分解得纸星星（不再返还积分）；分解值为 0 的等级不记流水
    if (pts > 0) stmts.push(starStmt(db, actor.userId, pts, "dismantle", `carddis:${r.copy_id}`, `分解票根「${r.title}」No.${String(r.serial).padStart(3, "0")}`, now));
  }
  await runBatch(db, stmts);
  return ok(c, { dismantled: rows.length, credited, stars: await starsOf(db, actor.userId), balance: await balanceOf(db, actor.userId) });
});

const TransferBody = z.object({ copy_id: z.string().regex(/^cc_[a-z0-9]{10,40}$/), to_login: z.string().trim().min(1).max(64), message: z.string().trim().max(60).default("") }).strict();

cardRoutes.post("/me/cards/transfer", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, TransferBody);
  const db = c.env.DB;
  await requireVerifiedEmail(db, actor, "card");
  const login = normalizeLogin(body.to_login.replace(/^@/, ""));
  const to = await db.prepare(`SELECT u.id, u.login_name, COALESCE(p.display_name, u.login_name) AS name FROM users u LEFT JOIN public_identities p ON p.id = u.default_identity_id
                               WHERE u.login_name_normalized = ?1 AND u.status = 'active'`).bind(login).first<{ id: string; login_name: string; name: string }>();
  if (!to) throw new AppError("RESOURCE_NOT_FOUND", { reason: "recipient_not_found", user_message: "找不到这个账号，请确认对方「我的」页面 @ 后面的账号" });
  if (to.id === actor.userId) throw new AppError("VALIDATION_FAILED", { reason: "self_transfer", user_message: "不能转赠给自己" });
  const r = await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1 AND cp.owner_id = ?2 AND cp.status = 'owned'`).bind(body.copy_id, actor.userId).first<JoinedRow>();
  if (!r) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "这张票根已不在你的收藏中" });
  const now = nowMs();
  // 防小号洗卡：① 邮箱验证（上方） ② 只能送重复卡（挂在交换所的那张不算） ③ 每人每天送出、收到各 3 次（分开计算）
  if (await isListed(db, r.copy_id)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "copy_listed", user_message: "这张票根正挂在交换所，先撤下才能转赠" });
  if ((await freeCopies(db, actor.userId, r.id)) < TRANSFER_MIN_COPIES) throw new AppError("INVALID_STATE_TRANSITION", { reason: "transfer_not_duplicate", user_message: "只能转赠重复的票根，这一款你只有一张（挂在交换所的不算）" });
  const dayStart = nextBusinessDayStartUtc(now) - DAY;
  const countToday = (col: "from_user" | "to_user", uid: string) => db.prepare(`SELECT COUNT(*) AS n FROM card_transfers WHERE ${col} = ?1 AND created_at >= ?2`)
    .bind(uid, dayStart).first<number>("n");
  const [mine, theirs] = await Promise.all([countToday("from_user", actor.userId), countToday("to_user", to.id)]);
  if ((mine ?? 0) >= TRANSFER_DAILY_MAX) throw new AppError("RATE_LIMITED", { reason: "transfer_daily", user_message: `每人每天最多送出 ${TRANSFER_DAILY_MAX} 次票根，今天的送出次数用完了` });
  if ((theirs ?? 0) >= TRANSFER_DAILY_MAX) throw new AppError("RATE_LIMITED", { reason: "transfer_daily_recipient", user_message: `对方今天已收到 ${TRANSFER_DAILY_MAX} 次票根，收卡次数已满，明天再送吧` });
  const me = await db.prepare(`SELECT u.login_name, COALESCE(p.display_name, u.login_name) AS name FROM users u LEFT JOIN public_identities p ON p.id = u.default_identity_id WHERE u.id = ?1`).bind(actor.userId).first<{ login_name: string; name: string }>();
  const serial = `No.${String(r.serial).padStart(3, "0")}/${String(r.supply).padStart(3, "0")}`;
  const dailyOk = (col: "from_user" | "to_user") => `(SELECT COUNT(*) FROM card_transfers WHERE ${col} = ?2 AND created_at >= ?3) < ?4`;
  await runBatch(db, [
    // 并发时再把关一次：仍是重复卡、送出方送出次数和收卡方收到次数各未满
    guardSql(db, "INVALID_STATE_TRANSITION", `${freeCountSql("?2", "?3")} >= ?4`, actor.userId, r.id, TRANSFER_MIN_COPIES),
    guardSql(db, "RATE_LIMITED", dailyOk("from_user"), actor.userId, dayStart, TRANSFER_DAILY_MAX),
    guardSql(db, "RATE_LIMITED", dailyOk("to_user"), to.id, dayStart, TRANSFER_DAILY_MAX),
    db.prepare(`UPDATE card_copies SET owner_id = ?3, obtained_via = 'transfer', obtained_at = ?4 WHERE id = ?1 AND owner_id = ?2 AND status = 'owned'`).bind(r.copy_id, actor.userId, to.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`INSERT INTO card_transfers (id, copy_id, from_user, to_user, message, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(newId("ctr"), r.copy_id, actor.userId, to.id, body.message, now),
    db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
      .bind(
        newId("ntf"), to.id,
        `${me?.name ?? "一位会员"}${me ? `（@${me.login_name}）` : ""} 送你一张票根`,
        `「${r.title}」${r.rarity} ${serial}${body.message ? `：${body.message}` : ""} · 点开可回赠`,
        me ? `/cards/log?reply=${encodeURIComponent(me.login_name)}` : "/cards/log",
        `cardgift:${r.copy_id}:${now}`, now,
      ),
  ]);
  return ok(c, { transferred: true, to: { login_name: to.login_name, name: to.name } });
});

cardRoutes.get("/me/cards/transfers", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`SELECT t.created_at, t.message, t.from_user, t.to_user, cp.serial, c.title, c.rarity, c.supply,
      COALESCE(pf.display_name, uf.login_name) AS from_name, COALESCE(pt.display_name, ut.login_name) AS to_name,
      uf.login_name AS from_login, ut.login_name AS to_login, uf.default_identity_id AS from_pid, ut.default_identity_id AS to_pid
    FROM card_transfers t JOIN card_copies cp ON cp.id = t.copy_id JOIN cards c ON c.id = cp.card_id
    JOIN users uf ON uf.id = t.from_user LEFT JOIN public_identities pf ON pf.id = uf.default_identity_id
    JOIN users ut ON ut.id = t.to_user LEFT JOIN public_identities pt ON pt.id = ut.default_identity_id
    WHERE t.from_user = ?1 OR t.to_user = ?1 ORDER BY t.created_at DESC LIMIT 100`).bind(actor.userId)
    .all<{ created_at: number; message: string; from_user: string; to_user: string; serial: number; title: string; rarity: string; supply: number; from_name: string; to_name: string; from_login: string; to_login: string; from_pid: string | null; to_pid: string | null }>();
  return ok(c, rows.results.map((r) => ({
    direction: r.from_user === actor.userId ? "out" : "in", other: r.from_user === actor.userId ? r.to_name : r.from_name,
    other_login: r.from_user === actor.userId ? r.to_login : r.from_login,
    other_profile: r.from_user === actor.userId ? r.to_pid : r.from_pid,
    title: r.title, rarity: r.rarity, serial: r.serial, supply: r.supply, message: r.message, created_at: iso(r.created_at),
  })));
});

// ── 交换所 ───────────────────────────────────────────────────────
// 挂单：一张票根（不必重复）+ 想换的同等级卡款（空 = 同等级任意）。换卡方拿其中一款来换，当场两张对调。
interface TradeRow {
  id: string; owner_id: string; offer_copy_id: string; offer_card_id: string; rarity: CardRarity; wanted: string; note: string; status: string;
  taker_id: string | null; taker_card_id: string | null; created_at: number; closed_at: number | null;
  serial: number; owner_login: string; owner_name: string; owner_pid: string | null;
  taker_login: string | null; taker_name: string | null; taker_pid: string | null; taker_serial: number | null;
}
const TRADE_SELECT = `SELECT t.*, cp.serial, uo.login_name AS owner_login, COALESCE(po.display_name, uo.login_name) AS owner_name, uo.default_identity_id AS owner_pid,
    ut.login_name AS taker_login, COALESCE(pt.display_name, ut.login_name) AS taker_name, ut.default_identity_id AS taker_pid, tc.serial AS taker_serial
  FROM card_trades t JOIN card_copies cp ON cp.id = t.offer_copy_id
  JOIN users uo ON uo.id = t.owner_id LEFT JOIN public_identities po ON po.id = uo.default_identity_id
  LEFT JOIN users ut ON ut.id = t.taker_id LEFT JOIN public_identities pt ON pt.id = ut.default_identity_id
  LEFT JOIN card_copies tc ON tc.id = t.taker_copy_id`;

const parseWanted = (s: string): string[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };

/** 今天（北京时间）已成交几次：挂单方、换卡方都算 */
async function tradesToday(db: D1Database, userId: string, dayStart: number) {
  return (await db.prepare(`SELECT COUNT(*) AS n FROM card_trades WHERE status = 'completed' AND closed_at >= ?2 AND (owner_id = ?1 OR taker_id = ?1)`).bind(userId, dayStart).first<number>("n")) ?? 0;
}
const tradesTodaySql = `(SELECT COUNT(*) FROM card_trades WHERE status = 'completed' AND closed_at >= ?3 AND (owner_id = ?2 OR taker_id = ?2)) < ?4`;

cardRoutes.get("/cards/trades", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const s = await currentSeries(db, isStaff(c), c.req.query("series"));
  const list = await seriesList(db, isStaff(c));
  // 站主 2026-11-28：开放跨弹同等级交换（第一弹 SR 可换第二弹 SR）。卡款目录含所有已开放的弹
  const seriesTitle = new Map(list.map((x) => [x.id, x.title]));
  const cards = (await db.prepare(`SELECT * FROM cards ORDER BY series_id, sort_order`).all<CardRow>()).results.filter((x) => seriesTitle.has(x.series_id));
  const byId = new Map(cards.map((x) => [x.id, x]));
  // 大厅：这一弹的挂单，以及想要这一弹卡款（或同等级任意）的其他弹挂单；“我的交换”列出所有弹
  const relevant = (p: string) => `(t.offer_card_id IN (SELECT id FROM cards WHERE series_id = ${p}) OR t.wanted = '[]'
    OR EXISTS (SELECT 1 FROM json_each(t.wanted) j JOIN cards k ON k.id = j.value WHERE k.series_id = ${p}))`;
  const [open, mineRows, owned] = await Promise.all([
    db.prepare(`${TRADE_SELECT} WHERE t.status = 'open' AND ${relevant("?1")} ORDER BY t.created_at DESC LIMIT 500`).bind(s.id).all<TradeRow>(),
    actor ? db.prepare(`${TRADE_SELECT} WHERE (t.owner_id = ?1 OR t.taker_id = ?1) AND (t.status = 'open' OR t.closed_at > ?2) ORDER BY COALESCE(t.closed_at, t.created_at) DESC LIMIT 60`)
      .bind(actor.userId, nowMs() - 30 * DAY).all<TradeRow>() : Promise.resolve({ results: [] as TradeRow[] }),
    actor ? db.prepare(`SELECT x.card_id, COUNT(*) AS n, SUM(CASE WHEN EXISTS (SELECT 1 FROM card_trades t WHERE t.offer_copy_id = x.id AND t.status = 'open') THEN 0 ELSE 1 END) AS free
        FROM card_copies x WHERE x.owner_id = ?1 AND x.status = 'owned' GROUP BY x.card_id`).bind(actor.userId).all<{ card_id: string; n: number; free: number }>()
      : Promise.resolve({ results: [] as { card_id: string; n: number; free: number }[] }),
  ]);
  const mine = new Map(owned.results.map((r) => [r.card_id, r]));
  const staffView = isStaff(c);
  const card = (id: string | null) => {
    const x = id ? byId.get(id) : undefined;
    return x ? { ...cardPublic(x, staffView || mine.has(x.id)), series: x.series_id, series_title: seriesTitle.get(x.series_id) ?? "", owned_count: mine.get(x.id)?.n ?? 0, free_count: mine.get(x.id)?.free ?? 0 } : null;
  };
  const view = (t: TradeRow) => {
    const wanted = parseWanted(t.wanted);
    const pool = wanted.length ? wanted : cards.filter((x) => x.rarity === t.rarity && x.id !== t.offer_card_id).map((x) => x.id);
    const isMine = !!actor && t.owner_id === actor.userId;
    return {
      id: t.id, status: t.status, rarity: t.rarity, note: t.note, created_at: iso(t.created_at), closed_at: iso(t.closed_at),
      serial: t.serial, offer: card(t.offer_card_id), wanted_any: wanted.length === 0, wanted: wanted.map(card).filter(Boolean),
      owner: { login_name: t.owner_login, name: t.owner_name, profile_id: t.owner_pid }, mine: isMine,
      taker: t.taker_id ? { login_name: t.taker_login, name: t.taker_name, profile_id: t.taker_pid, mine: t.taker_id === actor?.userId } : null,
      taker_card: card(t.taker_card_id), taker_serial: t.taker_serial,
      // 我能拿来换的卡款：想要清单里、我持有（未挂单）的
      can_give: actor && !isMine && t.status === "open" ? pool.filter((id) => (mine.get(id)?.free ?? 0) >= TRADE_MIN_COPIES) : [],
    };
  };
  const dayStart = nextBusinessDayStartUtc(nowMs()) - DAY;
  return ok(c, {
    logged_in: !!actor,
    series: { id: s.id, title: s.title, subtitle: s.subtitle, status: s.status },
    series_list: list,
    rules: { daily_max: TRADE_DAILY_MAX, max_open: TRADE_MAX_OPEN, max_wanted: TRADE_MAX_WANTED, min_copies: TRADE_MIN_COPIES },
    today: actor ? await tradesToday(db, actor.userId, dayStart) : 0,
    cards: cards.filter((x) => x.active || x.issued_count > 0).map((x) => card(x.id)),
    trades: open.results.map(view),
    mine: mineRows.results.map(view),
  });
});

const TradeCreate = z.object({
  copy_id: z.string().regex(/^cc_[a-z0-9]{10,40}$/),
  wanted: z.array(z.string().max(40)).max(TRADE_MAX_WANTED).default([]),
  note: z.string().trim().max(40).default(""),
}).strict();

cardRoutes.post("/me/cards/trades", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, TradeCreate);
  const db = c.env.DB;
  await requireVerifiedEmail(db, actor, "card");
  await rateLimit(db, `cardtrade-new:${actor.userId}`, 20, 10 * MINUTE, { reason: "trade_rate", user_message: "操作太频繁，请稍后再试" });
  const r = await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1 AND cp.owner_id = ?2 AND cp.status = 'owned'`).bind(body.copy_id, actor.userId).first<JoinedRow>();
  if (!r) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "这张票根已不在你的收藏中" });
  if (await isListed(db, r.copy_id)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "copy_listed", user_message: "这张票根已经挂在交换所了" });
  if ((await freeCopies(db, actor.userId, r.id)) < TRADE_MIN_COPIES) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "这张票根已不在你的收藏中" });
  const wanted = [...new Set(body.wanted)];
  if (wanted.length) {
    const ph = wanted.map((_, i) => `?${i + 1}`).join(",");
    const rows = (await db.prepare(`SELECT k.id, k.rarity, k.series_id, s.status FROM cards k JOIN card_series s ON s.id = k.series_id WHERE k.id IN (${ph}) AND s.status <> 'draft'`).bind(...wanted).all<{ id: string; rarity: string; series_id: string; status: string }>()).results;
    // 跨弹可换，但等级必须相同（站主 2026-11-28）
    if (rows.length !== wanted.length) throw new AppError("VALIDATION_FAILED", { reason: "trade_card_missing", user_message: "想换的卡款不存在，请刷新后重选" });
    if (rows.some((x) => x.rarity !== r.rarity))
      throw new AppError("VALIDATION_FAILED", { reason: "trade_rarity", user_message: `只能换同一等级的票根（你挂出的是 ${r.rarity}）` });
    if (wanted.includes(r.id)) throw new AppError("VALIDATION_FAILED", { reason: "trade_same_card", user_message: "不能用同一款换同一款" });
  }
  const openN = await db.prepare(`SELECT COUNT(*) AS n FROM card_trades WHERE owner_id = ?1 AND status = 'open'`).bind(actor.userId).first<number>("n");
  if ((openN ?? 0) >= TRADE_MAX_OPEN) throw new AppError("RATE_LIMITED", { reason: "trade_max_open", user_message: `同时最多挂出 ${TRADE_MAX_OPEN} 张，先撤下或等成交` });
  const id = newId("ctd");
  const now = nowMs();
  await runBatch(db, [
    guardSql(db, "INVALID_STATE_TRANSITION", `${freeCountSql("?2", "?3")} >= ?4`, actor.userId, r.id, TRADE_MIN_COPIES),
    guardSql(db, "INVALID_STATE_TRANSITION", `(SELECT COUNT(*) FROM card_trades WHERE owner_id = ?2 AND status = 'open') < ?3`, actor.userId, TRADE_MAX_OPEN),
    db.prepare(`INSERT INTO card_trades (id, owner_id, offer_copy_id, offer_card_id, rarity, wanted, note, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, ?8)`)
      .bind(id, actor.userId, r.copy_id, r.id, r.rarity, JSON.stringify(wanted), body.note, now),
  ]);
  return ok(c, { id }, 201);
});

cardRoutes.delete("/me/cards/trades/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const t = await db.prepare(`SELECT id, owner_id, status FROM card_trades WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; owner_id: string; status: string }>();
  if (!t || (t.owner_id !== actor.userId && !isStaff(c))) throw new AppError("RESOURCE_NOT_FOUND");
  if (t.status !== "open") throw new AppError("INVALID_STATE_TRANSITION", { reason: "trade_closed", user_message: "这笔交换已经成交或撤下了" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE card_trades SET status = 'cancelled', closed_at = ?2, updated_at = ?2 WHERE id = ?1 AND status = 'open'`).bind(t.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  return ok(c, { cancelled: true });
});

const TradeAccept = z.object({ copy_id: z.string().regex(/^cc_[a-z0-9]{10,40}$/) }).strict();

cardRoutes.post("/cards/trades/:id/accept", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, TradeAccept);
  const db = c.env.DB;
  await requireVerifiedEmail(db, actor, "card");
  await rateLimit(db, `cardtrade-take:${actor.userId}`, 20, 10 * MINUTE, { reason: "trade_rate", user_message: "操作太频繁，请稍后再试" });
  const t = await db.prepare(`${TRADE_SELECT} WHERE t.id = ?1`).bind(c.req.param("id")).first<TradeRow>();
  if (!t) throw new AppError("RESOURCE_NOT_FOUND");
  if (t.status !== "open") throw new AppError("INVALID_STATE_TRANSITION", { reason: "trade_closed", user_message: "手慢了，这张已经被换走或撤下了" });
  if (t.owner_id === actor.userId) throw new AppError("VALIDATION_FAILED", { reason: "self_trade", user_message: "不能和自己交换" });
  const give = await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1 AND cp.owner_id = ?2 AND cp.status = 'owned'`).bind(body.copy_id, actor.userId).first<JoinedRow>();
  if (!give) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "这张票根已不在你的收藏中" });
  const wanted = parseWanted(t.wanted);
  if (give.rarity !== t.rarity || give.id === t.offer_card_id || (wanted.length > 0 && !wanted.includes(give.id)))
    throw new AppError("VALIDATION_FAILED", { reason: "trade_not_wanted", user_message: "对方不想要这一款" });
  if (await isListed(db, give.copy_id)) throw new AppError("INVALID_STATE_TRANSITION", { reason: "copy_listed", user_message: "这张票根正挂在交换所，先撤下才能拿来换" });
  if ((await freeCopies(db, actor.userId, give.id)) < TRADE_MIN_COPIES) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "这张票根已不在你的收藏中" });
  const now = nowMs();
  const dayStart = nextBusinessDayStartUtc(now) - DAY;
  const [mineN, theirN] = await Promise.all([tradesToday(db, actor.userId, dayStart), tradesToday(db, t.owner_id, dayStart)]);
  if (mineN >= TRADE_DAILY_MAX) throw new AppError("RATE_LIMITED", { reason: "trade_daily", user_message: `每人每天最多成交 ${TRADE_DAILY_MAX} 次交换，明天再来` });
  if (theirN >= TRADE_DAILY_MAX) throw new AppError("RATE_LIMITED", { reason: "trade_daily_owner", user_message: `对方今天已成交 ${TRADE_DAILY_MAX} 次，明天再来换吧` });
  const me = await db.prepare(`SELECT u.login_name, COALESCE(p.display_name, u.login_name) AS name FROM users u LEFT JOIN public_identities p ON p.id = u.default_identity_id WHERE u.id = ?1`).bind(actor.userId).first<{ login_name: string; name: string }>();
  const offer = (await db.prepare(`SELECT title FROM cards WHERE id = ?1`).bind(t.offer_card_id).first<{ title: string }>())?.title ?? "";
  await runBatch(db, [
    guardSql(db, "INVALID_STATE_TRANSITION", `${freeCountSql("?2", "?3")} >= ?4`, actor.userId, give.id, TRADE_MIN_COPIES),
    guardSql(db, "INVALID_STATE_TRANSITION", tradesTodaySql, actor.userId, dayStart, TRADE_DAILY_MAX),
    guardSql(db, "INVALID_STATE_TRANSITION", tradesTodaySql, t.owner_id, dayStart, TRADE_DAILY_MAX),
    // 先关单（解除挂单锁），再两张对调
    db.prepare(`UPDATE card_trades SET status = 'completed', taker_id = ?2, taker_copy_id = ?3, taker_card_id = ?4, closed_at = ?5, updated_at = ?5 WHERE id = ?1 AND status = 'open'`)
      .bind(t.id, actor.userId, give.copy_id, give.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE card_copies SET owner_id = ?3, obtained_via = 'transfer', obtained_at = ?4 WHERE id = ?1 AND owner_id = ?2 AND status = 'owned'`).bind(t.offer_copy_id, t.owner_id, actor.userId, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE card_copies SET owner_id = ?3, obtained_via = 'transfer', obtained_at = ?4 WHERE id = ?1 AND owner_id = ?2 AND status = 'owned'`).bind(give.copy_id, actor.userId, t.owner_id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, '/cards/trade?tab=mine', ?5, ?6)`)
      .bind(newId("ntf"), t.owner_id, `${me?.name ?? "一位会员"}${me ? `（@${me.login_name}）` : ""} 和你完成了交换`,
        `你的「${offer}」换来了「${give.title}」${give.rarity} No.${String(give.serial).padStart(3, "0")}/${String(give.supply).padStart(3, "0")}`, `cardtrade:${t.id}`, now),
  ]);
  return ok(c, { completed: true, got: joinedView({ ...(await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1`).bind(t.offer_copy_id).first<JoinedRow>())! }) });
});

async function serveImage(c: Context<AppBindings>, key: string, cache: string) {
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  return new Response(obj.body, {
    headers: { "Content-Type": obj.httpMetadata?.contentType ?? "image/webp", "Content-Length": String(obj.size), "Cache-Control": cache, "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" },
  });
}

cardRoutes.get("/cards/art/:series/:file", async (c) => {
  const { series, file } = c.req.param();
  if (!/^[a-z0-9]{1,10}$/.test(series) || !/^[a-z0-9]{2,8}\.[a-f0-9]{6,16}\.webp$/.test(file)) throw new AppError("RESOURCE_NOT_FOUND");
  const card = await c.env.DB.prepare(`SELECT id, art_key FROM cards WHERE art_key = ?1`).bind(`cards/${series}/${file}`).first<{ id: string; art_key: string }>();
  if (!card) throw new AppError("RESOURCE_NOT_FOUND");
  const actor = c.get("actor");
  if (!actor) throw new AppError("RESOURCE_NOT_FOUND");
  if (!isStaff(c)) {
    const owned = await c.env.DB.prepare(`SELECT 1 FROM card_copies WHERE card_id = ?1 AND owner_id = ?2 AND status = 'owned' LIMIT 1`).bind(card.id, actor.userId).first();
    // 聊天室晒卡：和晒卡人同在一个聊天的会员也看得到这张卡
    const shown = owned ? true : await c.env.DB.prepare(`SELECT 1 FROM chat_messages m JOIN chat_members cm ON cm.conv_id = m.conv_id AND cm.user_id = ?2 AND cm.left_at IS NULL
        WHERE m.kind = 'share' AND m.recalled_at IS NULL AND json_extract(m.meta_json, '$.share.card_id') = ?1 LIMIT 1`).bind(card.id, actor.userId).first();
    if (!shown) throw new AppError("RESOURCE_NOT_FOUND");
  }
  return serveImage(c, card.art_key, "private, max-age=86400");
});

cardRoutes.get("/cards/teaser/:series/:file", async (c) => {
  const { series, file } = c.req.param();
  if (!/^[a-z0-9]{1,10}$/.test(series) || !/^[a-z0-9]{2,8}\.t(\.[a-f0-9]{6,16})?\.webp$/.test(file)) throw new AppError("RESOURCE_NOT_FOUND");
  const key = `cards/${series}/${file}`;
  const card = await c.env.DB.prepare(`SELECT 1 FROM cards WHERE teaser_key = ?1`).bind(key).first();
  if (!card) throw new AppError("RESOURCE_NOT_FOUND");
  return serveImage(c, key, "public, max-age=86400");
});

// ── 后台 ────────────────────────────────────────────────────────
function staff(c: Context<AppBindings>) {
  const actor = requireStaff(c);
  requirePermission(actor, "rewards.manage", { modes: ["all", "addon"] });
  return actor;
}

/** 每包里平均每张的期望等级分布：前 size-1 张按单张概率；最后一张至少 R（保底包至少 SSR），按比例换算 */
function expectedMix(odds: Record<CardRarity, number>, size: number, pity: boolean): Record<CardRarity, number> {
  const restrict = (min: number) => {
    const sum = RARITIES.filter((r) => RARITY_RANK[r] >= min).reduce((a, r) => a + odds[r], 0) || 1;
    return Object.fromEntries(RARITIES.map((r) => [r, RARITY_RANK[r] >= min ? odds[r] / sum : 0])) as Record<CardRarity, number>;
  };
  const last = restrict(pity ? RARITY_RANK.SSR : RARITY_RANK.R);
  return Object.fromEntries(RARITIES.map((r) => [r, ((size - 1) * odds[r] + last[r]) / size])) as Record<CardRarity, number>;
}

/**
 * 后台库存估算（会员端不提供）：
 *   max_packs：剩余张数还够开几包（同时受活动限量约束）
 *   r_plus_packs：按期望出卡分布，R 以上还够开约几包（之后第 5 张保底无法兑现）
 *   tiers：各等级剩余与告急（剩余不到一成）
 */
function stockSummary(s: SeriesRow, cards: CardRow[], sold: number) {
  const live = cards.filter((x) => x.active);
  const left = (r: CardRarity) => live.filter((x) => x.rarity === r).reduce((a, x) => a + Math.max(0, x.supply - x.issued_count), 0);
  const supply = (r: CardRarity) => live.filter((x) => x.rarity === r).reduce((a, x) => a + x.supply, 0);
  const remaining = RARITIES.reduce((a, r) => a + left(r), 0);
  const byCards = Math.floor(remaining / s.pack_size);
  const byLimit = s.pack_limit == null ? null : Math.max(0, s.pack_limit - sold);
  const mix = expectedMix(seriesOdds(s), s.pack_size, false);
  const rPlusPerPack = (mix.R + mix.SR + mix.SSR + mix.UR) * s.pack_size;
  const rPlusLeft = left("R") + left("SR") + left("SSR") + left("UR");
  return {
    sold, remaining_cards: remaining, max_packs_by_cards: byCards, packs_left_by_limit: byLimit,
    max_packs: byLimit == null ? byCards : Math.min(byCards, byLimit),
    r_plus_packs: rPlusPerPack > 0 ? Math.floor(rPlusLeft / rPlusPerPack) : null,
    tiers: RARITIES.map((r) => {
      const sup = supply(r), l = left(r);
      return { rarity: r, supply: sup, left: l, low: sup > 0 && l < sup * 0.1, out: sup > 0 && l === 0 };
    }),
  };
}

adminCardRoutes.get("/cards", async (c) => {
  staff(c);
  const db = c.env.DB;
  const s = await currentSeries(db, true, c.req.query("series"));
  const [cards, totals, recent, holders] = await Promise.all([
    loadCards(db, s.id),
    db.prepare(`SELECT COUNT(*) AS packs, COUNT(DISTINCT user_id) AS users, COALESCE(SUM(cost), 0) AS points FROM card_packs WHERE series_id = ?1`).bind(s.id).first<{ packs: number; users: number; points: number }>(),
    db.prepare(`SELECT p.id, p.created_at, p.cost, p.pity_used, u.login_name, COALESCE(pi.display_name, u.login_name) AS name,
        (SELECT GROUP_CONCAT(c.rarity || ' ' || c.title || ' No.' || cp.serial, '｜') FROM card_copies cp JOIN cards c ON c.id = cp.card_id WHERE cp.pack_id = p.id) AS cards
      FROM card_packs p JOIN users u ON u.id = p.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
      WHERE p.series_id = ?1 ORDER BY p.created_at DESC LIMIT 50`).bind(s.id).all<{ id: string; created_at: number; cost: number; pity_used: number; login_name: string; name: string; cards: string }>(),
    db.prepare(`SELECT card_id, COUNT(*) AS owned, COUNT(DISTINCT owner_id) AS holders FROM card_copies WHERE status = 'owned' GROUP BY card_id`).all<{ card_id: string; owned: number; holders: number }>(),
  ]);
  const h = new Map(holders.results.map((x) => [x.card_id, x]));
  return ok(c, {
    series: { ...s, odds: seriesOdds(s), dismantle_points: seriesDismantle(s), craft: seriesCraft(s), odds_custom: !!s.odds_json },
    default_craft: CRAFT_DEFAULT,
    stock: stockSummary(s, cards, totals?.packs ?? 0),
    series_list: await seriesList(db, true),
    default_odds: RARITY_ODDS,
    default_dismantle: DISMANTLE_POINTS,
    totals,
    cards: cards.map((x) => ({
      ...cardPublic(x, true), active: !!x.active, sort_order: x.sort_order, art_ready: !x.art_key.includes(".pending.") && !x.teaser_key.includes(".pending."),
      owned: h.get(x.id)?.owned ?? 0, holders: h.get(x.id)?.holders ?? 0,
    })),
    recent: recent.results.map((r) => ({ ...r, created_at: iso(r.created_at), pity_used: !!r.pity_used })),
  });
});

/** 统计：近 N 天每日开包 / 参与人数 / 积分、实际出卡分布 vs 期望、分解、转赠、交换、开包排行、集齐人数 */
adminCardRoutes.get("/cards/stats", async (c) => {
  staff(c);
  const db = c.env.DB;
  const s = await currentSeries(db, true, c.req.query("series"));
  const days = Math.min(90, Math.max(7, Number(c.req.query("days")) || 14));
  const since = nextBusinessDayStartUtc(nowMs()) - days * DAY;
  const BJ = `CAST((created_at + 28800000) / 86400000 AS INTEGER)`;
  const [daily, dis, gifts, trades, mix, top, sums, full, activeKinds] = await Promise.all([
    db.prepare(`SELECT ${BJ} AS d, COUNT(*) AS packs, COUNT(DISTINCT user_id) AS users, SUM(cost) AS points, SUM(pity_used) AS pity FROM card_packs WHERE series_id = ?1 AND created_at >= ?2 GROUP BY d`).bind(s.id, since).all<{ d: number; packs: number; users: number; points: number; pity: number }>(),
    db.prepare(`SELECT CAST((dismantled_at + 28800000) / 86400000 AS INTEGER) AS d, COUNT(*) AS n FROM card_copies WHERE status = 'dismantled' AND dismantled_at >= ?1 GROUP BY d`).bind(since).all<{ d: number; n: number }>(),
    db.prepare(`SELECT ${BJ} AS d, COUNT(*) AS n FROM card_transfers WHERE created_at >= ?1 GROUP BY d`).bind(since).all<{ d: number; n: number }>(),
    db.prepare(`SELECT CAST((closed_at + 28800000) / 86400000 AS INTEGER) AS d, COUNT(*) AS n FROM card_trades WHERE status = 'completed' AND closed_at >= ?1 GROUP BY d`).bind(since).all<{ d: number; n: number }>(),
    db.prepare(`SELECT c.rarity, p.pity_used AS pity, COUNT(*) AS n FROM card_copies cp JOIN card_packs p ON p.id = cp.pack_id JOIN cards c ON c.id = cp.card_id WHERE p.series_id = ?1 GROUP BY c.rarity, p.pity_used`).bind(s.id).all<{ rarity: CardRarity; pity: number; n: number }>(),
    db.prepare(`SELECT u.login_name, COALESCE(pi.display_name, u.login_name) AS name, COUNT(*) AS packs, SUM(p.cost) AS points,
        (SELECT COUNT(DISTINCT card_id) FROM card_copies WHERE owner_id = p.user_id AND status = 'owned') AS kinds
      FROM card_packs p JOIN users u ON u.id = p.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
      WHERE p.series_id = ?1 GROUP BY p.user_id ORDER BY packs DESC LIMIT 15`).bind(s.id).all<{ login_name: string; name: string; packs: number; points: number; kinds: number }>(),
    db.prepare(`SELECT
        (SELECT COUNT(*) FROM card_copies WHERE status = 'dismantled') AS dismantled,
        (SELECT COALESCE(SUM(delta), 0) FROM points_ledger WHERE source_key LIKE 'carddis:%') AS dismantle_points,
        (SELECT COALESCE(SUM(delta), 0) FROM star_ledger WHERE kind = 'dismantle') AS dismantle_stars,
        (SELECT COUNT(*) FROM card_star_issues WHERE kind = 'craft') AS crafted,
        (SELECT COUNT(*) FROM card_star_issues WHERE kind = 'shop') AS star_shop_sold,
        (SELECT COUNT(*) FROM card_transfers) AS transfers,
        (SELECT COUNT(*) FROM card_trades WHERE status = 'completed') AS trades,
        (SELECT COUNT(*) FROM card_trades WHERE status = 'open') AS open_trades,
        (SELECT COUNT(*) FROM card_packs WHERE series_id = ?1 AND pity_used = 1) AS pity_packs,
        (SELECT COUNT(DISTINCT owner_id) FROM card_copies WHERE status = 'owned') AS collectors`).bind(s.id)
      .first<{ dismantled: number; dismantle_points: number; dismantle_stars: number; crafted: number; star_shop_sold: number; transfers: number; trades: number; open_trades: number; pity_packs: number; collectors: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM (SELECT owner_id FROM card_copies cp JOIN cards c ON c.id = cp.card_id WHERE cp.status = 'owned' AND c.series_id = ?1 AND c.active = 1
      GROUP BY owner_id HAVING COUNT(DISTINCT cp.card_id) >= (SELECT COUNT(*) FROM cards WHERE series_id = ?1 AND active = 1))`).bind(s.id).first<number>("n"),
    db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE series_id = ?1 AND active = 1`).bind(s.id).first<number>("n"),
  ]);
  const by = <T extends { d: number }>(rows: T[]) => new Map(rows.map((r) => [r.d, r]));
  const [dm, dd, dg, dt] = [by(daily.results), by(dis.results), by(gifts.results), by(trades.results)];
  const first = Math.floor((since + 28800000) / DAY);
  const series = Array.from({ length: days }, (_, i) => {
    const d = first + i;
    return {
      date: new Date(d * DAY).toISOString().slice(0, 10), packs: dm.get(d)?.packs ?? 0, users: dm.get(d)?.users ?? 0, points: dm.get(d)?.points ?? 0, pity: dm.get(d)?.pity ?? 0,
      dismantled: dd.get(d)?.n ?? 0, transfers: dg.get(d)?.n ?? 0, trades: dt.get(d)?.n ?? 0,
    };
  });
  // 实际出卡分布（普通包 / 保底包分开，和期望值对照）
  const odds = seriesOdds(s);
  const count = (pity: number) => Object.fromEntries(RARITIES.map((r) => [r, mix.results.filter((x) => x.rarity === r && x.pity === pity).reduce((a, x) => a + x.n, 0)])) as Record<CardRarity, number>;
  const normal = count(0);
  const pityC = count(1);
  const tot = (m: Record<CardRarity, number>) => RARITIES.reduce((a, r) => a + m[r], 0);
  return ok(c, {
    days, daily: series,
    totals: { ...sums, full_sets: full ?? 0, active_kinds: activeKinds ?? 0 },
    distribution: {
      normal: { cards: tot(normal), actual: normal, expected: expectedMix(odds, s.pack_size, false) },
      pity: { cards: tot(pityC), actual: pityC, expected: expectedMix(odds, s.pack_size, true) },
    },
    top: top.results,
  });
});

const RarityInts = (max: number) => z.object({ N: z.number().int().min(0).max(max), R: z.number().int().min(0).max(max), SR: z.number().int().min(0).max(max), SSR: z.number().int().min(0).max(max), UR: z.number().int().min(0).max(max) }).strict();
const Recipe = z.object({ cards: z.number().int().min(1).max(50), stars: z.number().int().min(0).max(100000) }).strict();
const SeriesPatch = z.object({
  version: z.number().int().min(1),
  status: z.enum(["draft", "on_sale", "off_sale"]).optional(),
  sale_starts_at: z.string().datetime({ offset: true }).nullable().optional(), // 预告开卖时间；null = 立即
  pack_cost: z.number().int().min(1).max(100000).optional(),
  pity_every: z.number().int().min(1).max(100).optional(),
  odds_bp: RarityInts(10000).nullable().optional(), // 单张概率，万分比，合计 10000；null = 恢复默认
  dismantle: RarityInts(100000).nullable().optional(), // 分解得纸星星；null = 恢复默认
  craft: z.object({ N: Recipe, R: Recipe }).strict().nullable().optional(), // 合成配方；null = 默认
  pack_limit: z.number().int().min(1).max(10000000).nullable().optional(), // 活动限量：本弹累计最多卖几包；null = 不限
  daily_user_limit: z.number().int().min(1).max(1000).nullable().optional(), // 每人每天最多开几包；null = 不限
}).strict();

adminCardRoutes.patch("/cards/series/:id", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, SeriesPatch);
  const db = c.env.DB;
  const s = await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(c.req.param("id")).first<SeriesRow>();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  const ob = body.odds_bp;
  if (ob) {
    const sum = RARITIES.reduce((a, r) => a + ob[r], 0);
    if (sum !== 10000) throw new AppError("VALIDATION_FAILED", { reason: "odds_sum", user_message: `五个等级的单张概率合计必须是 100%（现在是 ${(sum / 100).toFixed(2)}%）` });
    if (ob.R + ob.SR + ob.SSR + ob.UR === 0) throw new AppError("VALIDATION_FAILED", { reason: "odds_r_plus", user_message: "R 以上的概率不能全为 0（第 5 张保底至少 R）" });
    if (ob.SSR + ob.UR === 0) throw new AppError("VALIDATION_FAILED", { reason: "odds_ssr_plus", user_message: "SSR、UR 的概率不能都是 0（保底包需要）" });
  }
  const next = {
    status: body.status ?? s.status, pack_cost: body.pack_cost ?? s.pack_cost, pity_every: body.pity_every ?? s.pity_every,
    sale_starts_at: body.sale_starts_at === undefined ? s.sale_starts_at : body.sale_starts_at === null ? null : Date.parse(body.sale_starts_at),
    odds_json: ob === undefined ? s.odds_json : ob === null ? null : JSON.stringify(ob),
    dismantle_json: body.dismantle === undefined ? s.dismantle_json : body.dismantle === null ? null : JSON.stringify(body.dismantle),
    craft_json: body.craft === undefined ? s.craft_json ?? null : body.craft === null ? null : JSON.stringify(body.craft),
    pack_limit: body.pack_limit === undefined ? s.pack_limit : body.pack_limit,
    daily_user_limit: body.daily_user_limit === undefined ? s.daily_user_limit : body.daily_user_limit,
  };
  // 任何改动 version + 1：会员端正在看的旧价格开包会被拒、需刷新
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE card_series SET status = ?3, pack_cost = ?4, pity_every = ?5, odds_json = ?6, dismantle_json = ?7, sale_starts_at = ?9, pack_limit = ?10, daily_user_limit = ?11, craft_json = ?12, version = version + 1, updated_at = ?8 WHERE id = ?1 AND version = ?2`)
      .bind(s.id, body.version, next.status, next.pack_cost, next.pity_every, next.odds_json, next.dismantle_json, now, next.sale_starts_at, next.pack_limit, next.daily_user_limit, next.craft_json),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, {
      actor, action: "cards.series_updated", targetType: "card_series", targetId: s.id,
      before: { status: s.status, pack_cost: s.pack_cost, pity_every: s.pity_every, odds: s.odds_json, dismantle: s.dismantle_json, craft: s.craft_json ?? null, sale_starts_at: s.sale_starts_at, pack_limit: s.pack_limit, daily_user_limit: s.daily_user_limit }, after: next, requestId: c.get("requestId"), at: now,
    }),
  ]);
  const fresh = (await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(s.id).first<SeriesRow>())!;
  return ok(c, { ...fresh, odds: seriesOdds(fresh), dismantle_points: seriesDismantle(fresh), craft: seriesCraft(fresh) });
});

const CardPatch = z.object({
  title: z.string().trim().min(1).max(30).optional(),
  episode: z.string().trim().max(30).optional(),
  quote: z.string().trim().max(60).nullable().optional(),
  story: z.string().trim().max(300).optional(),
  supply: z.number().int().min(1).max(1000000).optional(),
  active: z.boolean().optional(),
}).strict();

adminCardRoutes.patch("/cards/:id", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, CardPatch);
  const db = c.env.DB;
  const x = await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(c.req.param("id")).first<CardRow>();
  if (!x) throw new AppError("RESOURCE_NOT_FOUND");
  if (body.supply !== undefined && body.supply < x.issued_count) throw new AppError("VALIDATION_FAILED", { reason: "supply_below_issued", user_message: `限量不能少于已发行的 ${x.issued_count} 张` });
  if (body.active && (x.art_key.includes(".pending.") || x.teaser_key.includes(".pending."))) throw new AppError("VALIDATION_FAILED", { reason: "art_missing", user_message: "先上传卡面图，才能启用这款票根" });
  const next = {
    title: body.title ?? x.title, episode_label: body.episode ?? x.episode_label, quote: body.quote === undefined ? x.quote : (body.quote || null),
    story: body.story ?? x.story, supply: body.supply ?? x.supply, active: body.active === undefined ? x.active : body.active ? 1 : 0,
  };
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE cards SET title = ?2, episode_label = ?3, quote = ?4, story = ?5, supply = ?6, active = ?7 WHERE id = ?1`)
      .bind(x.id, next.title, next.episode_label, next.quote, next.story, next.supply, next.active),
    auditStmt(db, {
      actor, action: "cards.card_updated", targetType: "card", targetId: x.id,
      before: { title: x.title, episode: x.episode_label, quote: x.quote, story: x.story, supply: x.supply, active: x.active }, after: next, requestId: c.get("requestId"), at: now,
    }),
  ]);
  const fresh = (await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(x.id).first<CardRow>())!;
  return ok(c, { ...cardPublic(fresh, true), active: !!fresh.active });
});

const CardCreate = z.object({
  rarity: z.enum(["N", "R", "SR", "SSR", "UR"]),
  title: z.string().trim().min(1).max(30),
  episode: z.string().trim().max(30).default(""),
  quote: z.string().trim().max(60).nullable().default(null),
  story: z.string().trim().max(300).default(""),
  supply: z.number().int().min(1).max(1000000),
}).strict();

/** 新增卡款：先建成“暂停”状态，上传卡面后再启用 */
adminCardRoutes.post("/cards", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, CardCreate);
  const db = c.env.DB;
  const s = await currentSeries(db, true, c.req.query("series"));
  const cards = await loadCards(db, s.id);
  const prefix = body.rarity.toLowerCase();
  const nums = cards.filter((x) => x.rarity === body.rarity).map((x) => Number(x.code.slice(prefix.length)) || 0);
  const code = `${prefix}${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(2, "0")}`;
  const id = `${s.id}-${code}`;
  // 排在同等级最后一张之后
  const sameMax = Math.max(0, ...cards.filter((x) => RARITY_RANK[x.rarity] <= RARITY_RANK[body.rarity]).map((x) => x.sort_order));
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE cards SET sort_order = sort_order + 1 WHERE series_id = ?1 AND sort_order > ?2`).bind(s.id, sameMax),
    db.prepare(`INSERT INTO cards (id, series_id, code, rarity, title, episode_label, quote, story, supply, art_key, teaser_key, sort_order, active) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0)`)
      .bind(id, s.id, code, body.rarity, body.title, body.episode, body.quote || null, body.story, body.supply, `cards/${s.id}/${code}.pending.webp`, `cards/${s.id}/${code}.t.pending.webp`, sameMax + 1),
    auditStmt(db, { actor, action: "cards.card_created", targetType: "card", targetId: id, after: { ...body, code }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, code }, 201);
});

/** 从文件头判断图片格式（上传统一走 application/octet-stream） */
function sniffImage(b: Uint8Array): string | null {
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return null;
}
async function shortHash(buf: ArrayBuffer) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
}

/** 上传 / 更换卡面：PUT …/art 原图；PUT …/teaser 模糊预览（后台页面在浏览器里生成）。文件名带内容哈希，换图后旧缓存自然失效 */
adminCardRoutes.put("/cards/:id/:kind{art|teaser}", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const kind = c.req.param("kind") as "art" | "teaser";
  const x = await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(c.req.param("id")).first<CardRow>();
  if (!x) throw new AppError("RESOURCE_NOT_FOUND");
  const buf = await c.req.arrayBuffer();
  const max = kind === "art" ? 6 * 1024 * 1024 : 512 * 1024;
  if (!buf.byteLength || buf.byteLength > max) throw new AppError("VALIDATION_FAILED", { reason: "image_size", user_message: kind === "art" ? "卡面图最多 6 MB" : "预览图太大" });
  const type = sniffImage(new Uint8Array(buf, 0, Math.min(16, buf.byteLength)));
  if (!type) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: "卡面只支持 WebP、JPG、PNG 图片" });
  const key = kind === "art" ? `cards/${x.series_id}/${x.code}.${await shortHash(buf)}.webp` : `cards/${x.series_id}/${x.code}.t.${await shortHash(buf)}.webp`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: type } });
  const col = kind === "art" ? "art_key" : "teaser_key";
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE cards SET ${col} = ?2 WHERE id = ?1`).bind(x.id, key),
    auditStmt(db, { actor, action: "cards.art_updated", targetType: "card", targetId: x.id, before: { [col]: x[col] }, after: { [col]: key }, requestId: c.get("requestId"), at: now }),
  ]);
  const fresh = (await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(x.id).first<CardRow>())!;
  return ok(c, { ...cardPublic(fresh, true), active: !!fresh.active, art_ready: !fresh.art_key.includes(".pending.") && !fresh.teaser_key.includes(".pending.") });
});

/* ───────────── 纸星星：流水、合成、星星商店（0079） ───────────── */

/** 我的纸星星：余额 + 最近 50 笔流水 */
cardRoutes.get("/me/stars", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const rows = (await db.prepare(`SELECT delta, kind, reason, created_at FROM star_ledger WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 50`).bind(actor.userId)
    .all<{ delta: number; kind: string; reason: string; created_at: number }>()).results;
  return ok(c, { balance: await starsOf(db, actor.userId), ledger: rows.map((r) => ({ ...r, created_at: iso(r.created_at) })) });
});

const CraftBody = z.object({
  card_id: z.string().regex(/^[a-z0-9]{1,10}-[a-z]{1,3}\d{2,3}$/),
  material_ids: z.array(z.string().regex(/^cc_[a-z0-9]{10,40}$/)).min(1).max(50),
}).strict();

/**
 * 合成：指定一款 N / R 票根，用同一弹、等级不高于它的票根若干张 + 纸星星换一张新编号。
 * 材料票根编号作废（同分解），SR 以上不能合成、也不能拿去当材料。
 */
cardRoutes.post("/me/cards/craft", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, CraftBody);
  const db = c.env.DB;
  await rateLimit(db, `cardcraft:${actor.userId}`, 30, 10 * MINUTE, { reason: "craft_rate", user_message: "操作太频繁，请稍后再试" });
  const target = await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(body.card_id).first<CardRow>();
  if (!target) throw new AppError("RESOURCE_NOT_FOUND");
  if (!CRAFTABLE.includes(target.rarity)) throw new AppError("VALIDATION_FAILED", { reason: "not_craftable", user_message: "SR 以上的票根只能抽卡获得，不能合成" });
  const s = await db.prepare(`SELECT * FROM card_series WHERE id = ?1`).bind(target.series_id).first<SeriesRow>();
  if (!s || s.status === "draft") throw new AppError("REWARD_UNAVAILABLE", { reason: "series_unavailable", user_message: "这一弹还没开放" });
  if (!target.active || target.issued_count >= target.supply) throw new AppError("OUT_OF_STOCK", { reason: "craft_sold_out", user_message: "这款票根已全部发行完毕，不能再合成" });
  const recipe = seriesCraft(s)[target.rarity as "N" | "R"];
  const ids = [...new Set(body.material_ids)];
  if (ids.length !== recipe.cards) throw new AppError("VALIDATION_FAILED", { reason: "material_count", user_message: `合成需要 ${recipe.cards} 张材料票根` });
  const ph = ids.map((_, i) => `?${i + 2}`).join(",");
  const mats = (await db.prepare(`${COPY_SELECT} WHERE cp.owner_id = ?1 AND cp.status = 'owned' AND cp.id IN (${ph})`).bind(actor.userId, ...ids).all<JoinedRow>()).results;
  if (mats.length !== ids.length) throw new AppError("INVALID_STATE_TRANSITION", { reason: "not_owned", user_message: "部分票根已不在你的收藏中，请刷新后重试" });
  if (mats.some((m) => m.series_id !== s.id || RARITY_RANK[m.rarity] > RARITY_RANK[target.rarity])) {
    throw new AppError("VALIDATION_FAILED", { reason: "material_invalid", user_message: `材料必须是同一弹、等级不高于 ${target.rarity} 的票根` });
  }
  const listed = await db.prepare(`SELECT 1 FROM card_trades WHERE status = 'open' AND offer_copy_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) LIMIT 1`).bind(...ids).first();
  if (listed) throw new AppError("INVALID_STATE_TRANSITION", { reason: "copy_listed", user_message: "有材料票根正挂在交换所，先撤下才能使用" });
  if ((await starsOf(db, actor.userId)) < recipe.stars) throw new AppError("INSUFFICIENT_STARS", { reason: "craft_stars", user_message: `纸星星不足，合成需要 ${recipe.stars} 颗` });

  const now = nowMs();
  const copyId = newId("cc");
  const stmts: D1PreparedStatement[] = [];
  for (const m of mats) {
    stmts.push(
      db.prepare(`UPDATE card_copies SET status = 'dismantled', dismantled_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND status = 'owned'`).bind(m.copy_id, actor.userId, now),
      guardChanged(db, "INVALID_STATE_TRANSITION"),
      db.prepare(`UPDATE cards SET dismantled_count = dismantled_count + 1 WHERE id = ?1`).bind(m.id),
    );
  }
  if (recipe.stars > 0) stmts.push(starStmt(db, actor.userId, -recipe.stars, "craft", `craft:${copyId}`, `合成票根「${target.title}」`, now));
  stmts.push(
    ...issueStmts(db, copyId, actor.userId, target.id, now),
    db.prepare(`INSERT INTO card_star_issues (copy_id, user_id, kind, ref_id, stars, created_at) VALUES (?1, ?2, 'craft', ?3, ?4, ?5)`).bind(copyId, actor.userId, JSON.stringify(ids), recipe.stars, now),
  );
  await runBatch(db, stmts);
  const row = (await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1`).bind(copyId).first<JoinedRow>())!;
  return ok(c, { card: { ...joinedView(row, seriesDismantle(s)), source: "craft" }, stars: await starsOf(db, actor.userId) }, 201);
});

interface OfferRow { id: string; card_id: string; price: number; status: string; per_user_limit: number | null; sold_count: number; version: number; created_at: number; updated_at: number }

/** 星星商店：在售的官方票根（只限 N / R） */
cardRoutes.get("/cards/star-shop", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const staffView = isStaff(c);
  const rows = (await db.prepare(`SELECT o.id AS offer_id, o.price, o.per_user_limit, o.sold_count, o.version AS offer_version, c.*, s.title AS series_title
      FROM card_star_offers o JOIN cards c ON c.id = o.card_id JOIN card_series s ON s.id = c.series_id
      WHERE o.status = 'on_sale' AND s.status <> 'draft' ORDER BY o.created_at DESC LIMIT 100`)
    .all<CardRow & { offer_id: string; price: number; per_user_limit: number | null; sold_count: number; offer_version: number; series_title: string }>()).results;
  const mine = new Map<string, number>();
  const bought = new Map<string, number>();
  if (actor) {
    const [m, b] = await Promise.all([
      db.prepare(`SELECT card_id, COUNT(*) AS n FROM card_copies WHERE owner_id = ?1 AND status = 'owned' GROUP BY card_id`).bind(actor.userId).all<{ card_id: string; n: number }>(),
      db.prepare(`SELECT ref_id, COUNT(*) AS n FROM card_star_issues WHERE user_id = ?1 AND kind = 'shop' GROUP BY ref_id`).bind(actor.userId).all<{ ref_id: string; n: number }>(),
    ]);
    for (const r of m.results) mine.set(r.card_id, r.n);
    for (const r of b.results) bought.set(r.ref_id, r.n);
  }
  return ok(c, {
    stars: actor ? await starsOf(db, actor.userId) : null,
    offers: rows.map((r) => ({
      id: r.offer_id, price: r.price, version: r.offer_version, per_user_limit: r.per_user_limit, sold: r.sold_count, bought: bought.get(r.offer_id) ?? 0,
      series: r.series_id, series_title: r.series_title, sold_out: !r.active || r.issued_count >= r.supply,
      card: { ...cardPublic(r, staffView || mine.has(r.id)), owned_count: mine.get(r.id) ?? 0 },
    })),
  });
});

const BuyBody = z.object({ version: z.number().int().min(1), price: z.number().int().min(1) }).strict();

cardRoutes.post("/cards/star-shop/:id/buy", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, BuyBody);
  const db = c.env.DB;
  await rateLimit(db, `starshop:${actor.userId}`, 30, 10 * MINUTE, { reason: "star_shop_rate", user_message: "操作太频繁，请稍后再试" });
  const o = await db.prepare(`SELECT * FROM card_star_offers WHERE id = ?1`).bind(c.req.param("id")).first<OfferRow>();
  if (!o || o.status !== "on_sale") throw new AppError("REWARD_UNAVAILABLE", { reason: "offer_off_sale", user_message: "这款票根已下架" });
  if (o.version !== body.version || o.price !== body.price) throw new AppError("REWARD_UNAVAILABLE", { reason: "price_changed" });
  const card = (await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(o.card_id).first<CardRow>())!;
  if (!CRAFTABLE.includes(card.rarity)) throw new AppError("REWARD_UNAVAILABLE", { reason: "not_shop_rarity" });
  if (!card.active || card.issued_count >= card.supply) throw new AppError("OUT_OF_STOCK", { reason: "offer_sold_out", user_message: "这款票根已全部发行完毕" });
  if (o.per_user_limit != null) {
    const n = (await db.prepare(`SELECT COUNT(*) AS n FROM card_star_issues WHERE user_id = ?1 AND kind = 'shop' AND ref_id = ?2`).bind(actor.userId, o.id).first<number>("n")) ?? 0;
    if (n >= o.per_user_limit) throw new AppError("REDEMPTION_LIMIT", { reason: "offer_user_limit", user_message: `这款每人限换 ${o.per_user_limit} 张` });
  }
  if ((await starsOf(db, actor.userId)) < o.price) throw new AppError("INSUFFICIENT_STARS", { reason: "shop_stars", user_message: `纸星星不足，需要 ${o.price} 颗` });
  const now = nowMs();
  const copyId = newId("cc");
  await runBatch(db, [
    guardSql(db, "REWARD_UNAVAILABLE", `EXISTS (SELECT 1 FROM card_star_offers WHERE id = ?2 AND status = 'on_sale' AND version = ?3)`, o.id, o.version),
    ...(o.per_user_limit != null ? [guardSql(db, "REDEMPTION_LIMIT", `(SELECT COUNT(*) FROM card_star_issues WHERE user_id = ?2 AND kind = 'shop' AND ref_id = ?3) < ?4`, actor.userId, o.id, o.per_user_limit)] : []),
    starStmt(db, actor.userId, -o.price, "shop", `starshop:${copyId}`, `星星商店兑换「${card.title}」`, now),
    ...issueStmts(db, copyId, actor.userId, card.id, now),
    db.prepare(`INSERT INTO card_star_issues (copy_id, user_id, kind, ref_id, stars, created_at) VALUES (?1, ?2, 'shop', ?3, ?4, ?5)`).bind(copyId, actor.userId, o.id, o.price, now),
    db.prepare(`UPDATE card_star_offers SET sold_count = sold_count + 1 WHERE id = ?1`).bind(o.id),
  ]);
  const row = (await db.prepare(`${COPY_SELECT} WHERE cp.id = ?1`).bind(copyId).first<JoinedRow>())!;
  const pts = await dismantleBySeries(db);
  return ok(c, { card: { ...joinedView(row, pts(row.series_id)), source: "shop" }, stars: await starsOf(db, actor.userId) }, 201);
});

/* 后台：星星商店上架管理 */
adminCardRoutes.get("/cards/star-offers", async (c) => {
  staff(c);
  const db = c.env.DB;
  const [offers, candidates, sums] = await Promise.all([
    db.prepare(`SELECT o.*, c.title, c.rarity, c.code, c.series_id, c.supply, c.issued_count, c.active, s.title AS series_title
      FROM card_star_offers o JOIN cards c ON c.id = o.card_id JOIN card_series s ON s.id = c.series_id ORDER BY o.status, o.created_at DESC`)
      .all<OfferRow & { title: string; rarity: CardRarity; code: string; series_id: string; supply: number; issued_count: number; active: number; series_title: string }>(),
    db.prepare(`SELECT c.id, c.title, c.rarity, c.code, c.series_id, s.title AS series_title, c.supply - c.issued_count AS remaining FROM cards c JOIN card_series s ON s.id = c.series_id
      WHERE c.rarity IN ('N','R') ORDER BY s.created_at, c.sort_order`).all<{ id: string; title: string; rarity: CardRarity; code: string; series_id: string; series_title: string; remaining: number }>(),
    db.prepare(`SELECT
        (SELECT COALESCE(SUM(balance), 0) FROM star_accounts) AS outstanding,
        (SELECT COALESCE(SUM(delta), 0) FROM star_ledger WHERE delta > 0) AS issued,
        (SELECT COALESCE(-SUM(delta), 0) FROM star_ledger WHERE kind = 'craft') AS spent_craft,
        (SELECT COALESCE(-SUM(delta), 0) FROM star_ledger WHERE kind = 'shop') AS spent_shop,
        (SELECT COUNT(*) FROM card_star_issues WHERE kind = 'craft') AS crafted,
        (SELECT COUNT(*) FROM star_accounts WHERE balance > 0) AS holders`).first(),
  ]);
  return ok(c, {
    offers: offers.results.map((o) => ({ ...o, active: !!o.active, remaining: Math.max(0, o.supply - o.issued_count), created_at: iso(o.created_at), updated_at: iso(o.updated_at) })),
    candidates: candidates.results,
    totals: sums,
  });
});

const OfferCreate = z.object({ card_id: z.string().max(40), price: z.number().int().min(1).max(100000), per_user_limit: z.number().int().min(1).max(1000).nullable().default(null) }).strict();

adminCardRoutes.post("/cards/star-offers", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, OfferCreate);
  const db = c.env.DB;
  const card = await db.prepare(`SELECT * FROM cards WHERE id = ?1`).bind(body.card_id).first<CardRow>();
  if (!card) throw new AppError("RESOURCE_NOT_FOUND");
  if (!CRAFTABLE.includes(card.rarity)) throw new AppError("VALIDATION_FAILED", { reason: "not_shop_rarity", user_message: "星星商店只能上架 N、R 票根；SR 以上只能抽卡获得" });
  const dup = await db.prepare(`SELECT 1 FROM card_star_offers WHERE card_id = ?1 AND status = 'on_sale'`).bind(card.id).first();
  if (dup) throw new AppError("VALIDATION_FAILED", { reason: "offer_exists", user_message: "这款票根已经在星星商店上架了" });
  const id = newId("so");
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`INSERT INTO card_star_offers (id, card_id, price, status, per_user_limit, created_at, updated_at) VALUES (?1, ?2, ?3, 'on_sale', ?4, ?5, ?5)`).bind(id, card.id, body.price, body.per_user_limit, now),
    auditStmt(db, { actor, action: "cards.star_offer_created", targetType: "card_star_offer", targetId: id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id }, 201);
});

const OfferPatch = z.object({
  version: z.number().int().min(1),
  price: z.number().int().min(1).max(100000).optional(),
  status: z.enum(["on_sale", "off_sale"]).optional(),
  per_user_limit: z.number().int().min(1).max(1000).nullable().optional(),
}).strict();

adminCardRoutes.patch("/cards/star-offers/:id", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, OfferPatch);
  const db = c.env.DB;
  const o = await db.prepare(`SELECT * FROM card_star_offers WHERE id = ?1`).bind(c.req.param("id")).first<OfferRow>();
  if (!o) throw new AppError("RESOURCE_NOT_FOUND");
  const next = { price: body.price ?? o.price, status: body.status ?? o.status, per_user_limit: body.per_user_limit === undefined ? o.per_user_limit : body.per_user_limit };
  if (next.status === "on_sale" && o.status !== "on_sale") {
    const dup = await db.prepare(`SELECT 1 FROM card_star_offers WHERE card_id = ?1 AND status = 'on_sale' AND id <> ?2`).bind(o.card_id, o.id).first();
    if (dup) throw new AppError("VALIDATION_FAILED", { reason: "offer_exists", user_message: "这款票根已经有另一个上架中的兑换" });
  }
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE card_star_offers SET price = ?3, status = ?4, per_user_limit = ?5, version = version + 1, updated_at = ?6 WHERE id = ?1 AND version = ?2`)
      .bind(o.id, body.version, next.price, next.status, next.per_user_limit, now),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "cards.star_offer_updated", targetType: "card_star_offer", targetId: o.id, before: { price: o.price, status: o.status, per_user_limit: o.per_user_limit }, after: next, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: o.id });
});
