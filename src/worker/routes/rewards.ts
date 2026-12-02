import { Hono } from "hono";
import { z } from "zod";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, guardSql, ok, parseJson, runBatch } from "../lib/http";
import { requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { DAY, HOUR, MINUTE, businessDate, iso, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { hmacSha256, randomBytes, timingSafeEqualStr } from "../lib/crypto";
import { rateLimit } from "../lib/rate-limit";
import { loadSettings } from "../services/settings";
import { acceptedCollaborator, coCreditStmts, splitPoints } from "../services/collab";
import { boostOn, boostView, upcomingBoost } from "../services/checkin-boost";

/**
 * 点数兑换商城（会员端）：
 *   GET  /rewards                         在售商品 + 我的余额 + 赚积分规则
 *   GET  /rewards/:id/images/:file        封面 / 预览图（只读已登记的文件）
 *   POST /rewards/:id/redemptions         兑换（原子：扣分 + 兑换单 + 库存 + 限兑）
 *   GET  /me/redemptions                  我的兑换（核销码、状态）
 *   GET  /me/redemptions/:id/download     下载压缩包（首次下载即自动核销）
 *   GET  /me/redemptions/:id/stickers     表情页：表情原图的签名网址（首次打开即自动核销）
 *   GET  /stickers/:rid/:n?e=&s=          表情原图（签名网址，不依赖登录状态：微信内长按保存时可能不带 Cookie）
 *   POST /campaigns/claim                 输入活动口令领积分
 */
export const rewardRoutes = new Hono<AppBindings>();

export const CATEGORY_LABEL: Record<string, string> = { gif: "GIF 动图", wechat: "微信表情", wallpaper: "壁纸", other: "其他" };

export interface RewardRow {
  id: string;
  title: string;
  description: string;
  category: string;
  cost: number;
  stock_total: number | null;
  redeemed_count: number;
  per_user_limit: number;
  status: string;
  sale_ends_at: number | null;
  cover_key: string | null;
  preview_keys: string;
  pack_key: string | null;
  pack_name: string | null;
  pack_size: number | null;
  sticker_keys: string;
  bundle_series_id?: string | null;
  creator_identity_id?: string | null;
  creator_name?: string | null;
  sort_order: number;
  version: number;
  created_at: number;
  updated_at: number;
}

const stickerCount = (r: Partial<RewardRow>) => (r.sticker_keys ? (JSON.parse(r.sticker_keys) as string[]).length : 0);
const giftView = (r: RewardRow) => ({
  id: r.id, title: r.title, sticker_count: stickerCount(r), pack_name: r.pack_name, pack_size: r.pack_size,
});
const fileOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);
export const imageUrl = (rewardId: string, key: string) => `/api/v1/rewards/${rewardId}/images/${fileOf(key)}`;

/** 商品对外视图（不含 R2 存储路径） */
export function rewardView(r: RewardRow, extra: Record<string, unknown> = {}) {
  const previews = JSON.parse(r.preview_keys || "[]") as string[];
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    category: r.category,
    category_label: CATEGORY_LABEL[r.category] ?? r.category,
    cost: r.cost,
    stock_total: r.stock_total,
    stock_left: r.stock_total == null ? null : Math.max(0, r.stock_total - r.redeemed_count),
    redeemed_count: r.redeemed_count,
    per_user_limit: r.per_user_limit,
    sale_ends_at: iso(r.sale_ends_at),
    cover_url: r.cover_key ? imageUrl(r.id, r.cover_key) : previews[0] ? imageUrl(r.id, previews[0]) : null,
    preview_urls: previews.map((k) => imageUrl(r.id, k)),
    pack_name: r.pack_name,
    pack_size: r.pack_size,
    sticker_count: stickerCount(r),
    creator: r.creator_name ? { name: r.creator_name, profile_id: r.creator_identity_id ?? null } : null,
    version: r.version,
    ...extra,
  };
}

/** 核销码：WK + 10 位（大写、去掉易混字符），按 4 位分组显示 */
export function voucherCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const s = [...randomBytes(10)].map((b) => A[b & 31]).join("");
  return `WK${s.slice(0, 2)}-${s.slice(2, 6)}-${s.slice(6, 10)}`;
}

async function balanceOf(db: D1Database, userId: string) {
  return (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;
}

async function requireMallOpen(env: Env) {
  const { values } = await loadSettings(env.DB);
  if (!values["rewards.enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "rewards_disabled", user_message: "积分商城暂未开放" });
  return values;
}

rewardRoutes.get("/rewards", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  const rows = await db
    .prepare(`SELECT r.*, c.points AS gift_points
      FROM rewards r LEFT JOIN campaign_gifts g ON g.reward_id = r.id LEFT JOIN campaigns c ON c.id = g.campaign_id
      WHERE r.status = 'on_sale' AND (r.sale_ends_at IS NULL OR r.sale_ends_at > ?1)
        AND (g.reward_id IS NULL OR (c.status = 'active' AND c.code IS NOT NULL AND c.starts_at <= ?1
          AND (c.ends_at IS NULL OR c.ends_at > ?1) AND (c.max_claims IS NULL OR c.claim_count < c.max_claims)))
      ORDER BY r.sort_order, r.created_at DESC LIMIT 200`)
    .bind(now)
    .all<RewardRow & { gift_points: number | null }>();
  // 组合包商品：附上所属那一弹的开卖时间与价格（预告中只能看）
  const bundleIds = [...new Set(rows.results.map((r) => r.bundle_series_id).filter((x): x is string => !!x))];
  const bundleSeries = new Map<string, { id: string; title: string; status: string; pack_cost: number; unlocked_pack_cost: number | null; sale_starts_at: number | null }>();
  for (const sid of bundleIds) {
    const bs = await db.prepare(`SELECT id, title, status, pack_cost, unlocked_pack_cost, sale_starts_at FROM card_series WHERE id = ?1`).bind(sid).first<{ id: string; title: string; status: string; pack_cost: number; unlocked_pack_cost: number | null; sale_starts_at: number | null }>();
    if (bs) bundleSeries.set(sid, bs);
  }
  const mine = new Map<string, number>();
  let balance: number | null = null;
  let myGifts: RewardRow[] = [];
  if (actor) {
    const [m, b, gifts] = await Promise.all([
      db.prepare(`SELECT reward_id, COUNT(*) AS n FROM reward_redemptions WHERE user_id = ?1 AND status != 'revoked' GROUP BY reward_id`).bind(actor.userId).all<{ reward_id: string; n: number }>(),
      balanceOf(db, actor.userId),
      db.prepare(`${CLAIMED_GIFT_SELECT} WHERE cc.user_id = ?1 ORDER BY cc.created_at DESC LIMIT 200`).bind(actor.userId).all<RewardRow>(),
    ]);
    for (const r of m.results) mine.set(r.reward_id, r.n);
    balance = b;
    myGifts = gifts.results;
  }
  const policy = await db
    .prepare(`SELECT base_points, streak_cycle_days, streak_bonus FROM points_policies WHERE effective_date <= ?1 ORDER BY effective_date DESC, version DESC LIMIT 1`)
    .bind(businessDate(now))
    .first<{ base_points: number; streak_cycle_days: number; streak_bonus: number }>();
  const fanReward = s["points.fanwork_publish_reward"];
  const today = businessDate(now);
  const boost = boostView((await boostOn(db, today)) ?? (await upcomingBoost(db, today, businessDate(now + 7 * DAY))));
  return ok(c, {
    enabled: s["rewards.enabled"],
    logged_in: !!actor,
    balance,
    items: s["rewards.enabled"] ? rows.results.map((r) => rewardView(r, {
      cost: r.gift_points == null ? r.cost : 0,
      list_cost: (() => { const lc = (r as { list_cost?: number | null }).list_cost; return r.gift_points == null && lc && lc > r.cost ? lc : null; })(),
      my_count: (mine.get(r.id) ?? 0) + Number(myGifts.some((gift) => gift.id === r.id)),
      gift_points: r.gift_points,
      bundle: (() => {
        const bs = r.bundle_series_id ? bundleSeries.get(r.bundle_series_id) : null;
        if (!bs || bs.status === "draft") return null;
        return {
          series_id: bs.id, series_title: bs.title, cost: bs.pack_cost, unlocked_cost: bs.unlocked_pack_cost ?? bs.pack_cost, sale_starts_at: iso(bs.sale_starts_at),
          preview: bs.status === "on_sale" && bs.sale_starts_at != null && bs.sale_starts_at > now, on_sale: bs.status === "on_sale",
        };
      })(),
    })) : [],
    my_gifts: myGifts.map(giftView),
    earn: [
      s["points.checkin_enabled"] && policy ? { key: "checkin", title: "每日签到", text: `每天 ${policy.base_points} 积分，连续每满 ${policy.streak_cycle_days} 天再加 ${policy.streak_bonus}${boost ? `。🔥 ${boost.label}` : ""}`, link: "/me" } : null,
      s["submissions.enabled"] && fanReward > 0 ? { key: "fanwork", title: "发布二创", text: `作品审核通过上架奖励 ${fanReward} 积分（每天最多 ${s["points.fanwork_reward_daily_max"]} 件），热度达标还有额外奖励`, link: "/submit" } : null,
      s["weekly.enabled"] && s["weekly.reward_rank1"] > 0 ? { key: "weekly", title: "二创上榜每周必看", text: `每周五 18:00 公布上周观看人数前 ${s["weekly.size"]} 名的二创：第 1 名 ${s["weekly.reward_rank1"]}、第 2–3 名 ${s["weekly.reward_rank2_3"]}、第 4–10 名 ${s["weekly.reward_rank4_10"]}${s["weekly.size"] > 10 ? `、第 11 名起 ${s["weekly.reward_rank11_plus"]}` : ""} 积分`, link: "/weekly" } : null,
      s["community.posts_enabled"] && s["points.post_reward"] > 0 ? { key: "post", title: "贴吧发帖", text: `帖子公开后奖励 ${s["points.post_reward"]} 积分（每天最多 ${s["points.post_reward_daily_max"]} 篇）`, link: "/community" } : null,
      s["community.posts_enabled"] && s["points.comment_reward"] > 0 ? { key: "reply", title: "贴吧回帖", text: `在别人的帖子下认真回复（至少 5 个字）每条 ${s["points.comment_reward"]} 积分（每天最多 ${s["points.comment_reward_daily_max"]} 条）`, link: "/community" } : null,
      s["community.posts_enabled"] && s["points.like_received_reward"] > 0 ? { key: "liked", title: "帖子被点赞", text: `帖子或回复每被一位会员点赞 ${s["points.like_received_reward"]} 积分（每天最多 ${s["points.like_received_daily_cap"]} 积分）`, link: "/community" } : null,
      s["novels.enabled"] && s["points.novel_read_reward"] > 0 ? { key: "novel_read", title: "每日阅读", text: `每天读满 ${s["points.novel_read_chapters"]} 章小说（每章停留 30 秒以上并读到 80%）奖励 ${s["points.novel_read_reward"]} 积分`, link: "/novels" } : null,
      s["novels.enabled"] && s["points.novel_comment_reward"] > 0 ? { key: "novel_comment", title: "写书评", text: `小说书评公开后（至少 10 个字）每条 ${s["points.novel_comment_reward"]} 积分（每天最多 ${s["points.novel_comment_daily_max"]} 条）`, link: "/novels" } : null,
      s["novels.enabled"] && s["novels.fan_publish_enabled"] && s["points.novel_chapter_reward"] > 0 ? { key: "novel_chapter", title: "连载同人小说", text: `同人小说章节审核通过公开后每章 ${s["points.novel_chapter_reward"]} 积分（至少 ${s["points.novel_chapter_min_chars"]} 字，每天最多 ${s["points.novel_chapter_daily_max"]} 章）`, link: "/me/novels" } : null,
      s["invite.member_codes_enabled"] && s["site.registration_mode"] !== "invite_only" && (s["points.invite_inviter_reward"] > 0 || s["points.invite_invitee_reward"] > 0) ? { key: "invite", title: "邀请好友", text: `好友用你的邀请链接注册，你和好友都绑定邮箱后：你得 ${s["points.invite_inviter_reward"]}、好友得 ${s["points.invite_invitee_reward"]} 积分（每月最多奖励 ${s["points.invite_monthly_max"]} 位）`, link: "/me/invite" } : null,
      { key: "campaign", title: "参与活动", text: "关注官方活动，输入活动口令领取积分", link: null },
    ].filter(Boolean),
    spend: [
      s["novels.enabled"] && s["ai.continue_enabled"] && c.env.DEEPSEEK_API_KEY ? { key: "ai_continue", title: "小说 AI 续写", text: `短篇约 1,500 字 ${s["ai.continue_short_cost"]} 积分、中篇约 3,000 字 ${s["ai.continue_long_cost"]} 积分；${s["ai.continue_first_free"] ? "第一次免费；" : ""}不满意第一次重写半价；失败或写不到一半全额退还；每天最多 ${s["ai.continue_daily_max"]} 次`, link: "/me/ai" } : null,
    ].filter(Boolean),
  });
});

/** 封面与预览图：文件名必须是该商品已登记的图片；在售商品、管理员、已兑换的会员可看 */
rewardRoutes.get("/rewards/:id/images/:file", async (c) => {
  const id = c.req.param("id");
  const file = c.req.param("file");
  if (!/^rw_[a-z0-9]{10,40}$/.test(id) || !/^[a-z0-9_.-]{4,80}$/.test(file)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await c.env.DB.prepare(`SELECT id, status, cover_key, preview_keys FROM rewards WHERE id = ?1`).bind(id).first<Pick<RewardRow, "id" | "status" | "cover_key" | "preview_keys">>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  const keys = [r.cover_key, ...(JSON.parse(r.preview_keys || "[]") as string[])].filter((k): k is string => !!k);
  const key = keys.find((k) => fileOf(k) === file);
  if (!key) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.status !== "on_sale") {
    const actor = c.get("actor");
    const staffOk = actor && decide(actor, "rewards.manage").allowed;
    const owned = actor && !staffOk ? await c.env.DB.prepare(`SELECT 1 FROM reward_redemptions WHERE reward_id = ?1 AND user_id = ?2 AND status != 'revoked' LIMIT 1`).bind(id, actor.userId).first() : null;
    if (!staffOk && !owned) throw new AppError("RESOURCE_NOT_FOUND");
  }
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  // 文件名带随机串，内容不会变：可长期缓存
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "image/gif",
      "Content-Length": String(obj.size),
      "Cache-Control": "private, max-age=604800, immutable",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
});

const RedeemBody = z.object({ version: z.number().int().min(1), cost: z.number().int().min(1), idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }).strict();

interface RedemptionRow {
  id: string;
  reward_id: string;
  title_snapshot: string;
  cost: number;
  code: string;
  status: string;
  fulfilled_at: number | null;
  fulfill_method: string | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  refund_ledger_id: string | null;
  download_count: number;
  created_at: number;
}

function redemptionView(r: RedemptionRow & Partial<RewardRow>) {
  return {
    id: r.id,
    reward_id: r.reward_id,
    title: r.title_snapshot,
    cost: r.cost,
    code: r.code,
    status: r.status,
    fulfilled_at: iso(r.fulfilled_at),
    fulfill_method: r.fulfill_method,
    revoked_at: iso(r.revoked_at),
    revoke_reason: r.revoke_reason,
    refunded: !!r.refund_ledger_id,
    download_count: r.download_count,
    created_at: iso(r.created_at),
    downloadable: r.status !== "revoked" && !!r.pack_key,
    pack_name: r.pack_name ?? null,
    pack_size: r.pack_size ?? null,
    sticker_count: r.status !== "revoked" ? stickerCount(r) : 0,
    category_label: r.category ? CATEGORY_LABEL[r.category] ?? r.category : null,
    cover_url: r.cover_key ? imageUrl(r.reward_id, r.cover_key) : r.preview_keys && JSON.parse(r.preview_keys)[0] ? imageUrl(r.reward_id, JSON.parse(r.preview_keys)[0]) : null,
    preview_urls: r.preview_keys ? (JSON.parse(r.preview_keys) as string[]).map((k) => imageUrl(r.reward_id, k)) : [],
  };
}

const MY_SELECT = `SELECT rd.*, rw.pack_key, rw.pack_name, rw.pack_size, rw.sticker_keys, rw.category, rw.cover_key, rw.preview_keys
                   FROM reward_redemptions rd JOIN rewards rw ON rw.id = rd.reward_id`;
const CLAIMED_GIFT_SELECT = `SELECT rw.* FROM campaign_claims cc
  JOIN campaign_gifts g ON g.campaign_id = cc.campaign_id JOIN rewards rw ON rw.id = g.reward_id`;

rewardRoutes.post("/rewards/:id/redemptions", async (c) => {
  const actor = requireUser(c);
  await requireMallOpen(c.env);
  const body = await parseJson(c, RedeemBody);
  const db = c.env.DB;
  const rewardId = c.req.param("id");
  if (!/^rw_[a-z0-9]{10,40}$/.test(rewardId)) throw new AppError("RESOURCE_NOT_FOUND");
  // 幂等：同一次确认重复提交，返回第一次的结果，不重复扣分
  const replay = async () => db.prepare(`${MY_SELECT} WHERE rd.user_id = ?1 AND rd.idempotency_key = ?2`).bind(actor.userId, body.idempotency_key).first<RedemptionRow & RewardRow>();
  const prev = await replay();
  if (prev) {
    if (prev.reward_id !== rewardId) throw new AppError("IDEMPOTENCY_CONFLICT");
    return ok(c, { redemption: redemptionView(prev), balance: await balanceOf(db, actor.userId), replay: true });
  }
  await rateLimit(db, `redeem:${actor.userId}`, 20, 10 * MINUTE);
  const r = await db.prepare(`SELECT * FROM rewards WHERE id = ?1
    AND NOT EXISTS (SELECT 1 FROM campaign_gifts WHERE reward_id = ?1)`).bind(rewardId).first<RewardRow>();
  if (!r || r.status !== "on_sale") throw new AppError("REWARD_UNAVAILABLE");
  if (r.bundle_series_id) throw new AppError("REWARD_UNAVAILABLE", { reason: "bundle_only", user_message: "这套表情只在组合包里出售，请到票根盲盒购买组合包" });
  // 页面确认的价格版本与当前不同：不按新价扣分，让用户刷新确认
  if (r.version !== body.version || r.cost !== body.cost) throw new AppError("REWARD_UNAVAILABLE", { reason: "price_changed" });
  const now = nowMs();
  const id = newId("rd");
  const ledgerId = newId("pl");
  const code = voucherCode();
  try {
    await runBatch(db, [
      guardSql(db, "REWARD_UNAVAILABLE", `NOT EXISTS (SELECT 1 FROM campaign_gifts WHERE reward_id = ?2) AND NOT EXISTS (SELECT 1 FROM rewards WHERE id = ?2 AND bundle_series_id IS NOT NULL)`, r.id),
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
      // 余额不足或账户冻结：中止整个批次（不会产生兑换单）
      guardSql(db, "INSUFFICIENT_POINTS", `COALESCE((SELECT balance >= ?2 AND status = 'active' FROM points_accounts WHERE user_id = ?3), 0)`, r.cost, actor.userId),
      db
        .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'redemption', ?4, ?5, ?6)`)
        .bind(ledgerId, actor.userId, -r.cost, `redeem:${id}`, `兑换「${r.title}」`, now),
      // 触发器：在售 + 价格版本一致 + 每人限兑
      db
        .prepare(
          `INSERT INTO reward_redemptions (id, reward_id, user_id, reward_version, title_snapshot, cost, code, status, idempotency_key, ledger_id, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'issued', ?8, ?9, ?10)`,
        )
        .bind(id, r.id, actor.userId, r.version, r.title, r.cost, code, body.idempotency_key, ledgerId, now),
      // 触发器：超出库存中止
      db.prepare(`UPDATE rewards SET redeemed_count = redeemed_count + 1 WHERE id = ?1`).bind(r.id),
      db
        .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards?tab=mine', ?5, ?6)`)
        .bind(newId("ntf"), actor.userId, `兑换成功 -${r.cost} 积分`, `「${r.title}」核销码 ${code}，可在“我的兑换”预览和下载`, `redeem:${id}`, now),
    ]);
  } catch (e) {
    // 并发的同一次提交：返回已成立的那一笔
    if (String((e as Error).message).includes("idempotency_key")) {
      const again = await replay();
      if (again) return ok(c, { redemption: redemptionView(again), balance: await balanceOf(db, actor.userId), replay: true });
    }
    throw e;
  }
  const row = await db.prepare(`${MY_SELECT} WHERE rd.id = ?1`).bind(id).first<RedemptionRow & RewardRow>();
  return ok(c, { redemption: redemptionView(row!), balance: await balanceOf(db, actor.userId), replay: false }, 201);
});

rewardRoutes.get("/me/redemptions", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`${MY_SELECT} WHERE rd.user_id = ?1 ORDER BY rd.created_at DESC LIMIT 200`).bind(actor.userId).all<RedemptionRow & RewardRow>();
  return ok(c, rows.results.map(redemptionView));
});

/** 下载压缩包：只能下载自己的、未作废的兑换；首次下载自动核销 */
rewardRoutes.get("/me/redemptions/:id/download", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!/^rd_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`${MY_SELECT} WHERE rd.id = ?1 AND rd.user_id = ?2`).bind(id, actor.userId).first<RedemptionRow & RewardRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.status === "revoked") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revoked", user_message: "该兑换已作废" });
  if (!r.pack_key) throw new AppError("RESOURCE_NOT_FOUND");
  await rateLimit(db, `reward-dl:${actor.userId}`, 30, HOUR, { reason: "download_rate", user_message: "下载太频繁，请一小时后再试" });
  const obj = await c.env.MEDIA_BUCKET.get(r.pack_key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  await db
    .prepare(
      `UPDATE reward_redemptions SET download_count = download_count + 1, last_download_at = ?2,
              status = CASE WHEN status = 'issued' THEN 'fulfilled' ELSE status END,
              fulfilled_at = COALESCE(fulfilled_at, ?2), fulfill_method = COALESCE(fulfill_method, 'download')
       WHERE id = ?1 AND status != 'revoked'`,
    )
    .bind(id, now)
    .run();
  return rewardDownload(obj, r.pack_name || `${r.title_snapshot}.zip`);
});

function rewardDownload(obj: R2ObjectBody, name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "application/zip",
      "Content-Length": String(obj.size),
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ── 表情页：原图用签名网址提供 ─────────────────────────────────
/** 签名到期时间按天对齐（明天结束），同一天内网址不变，图片可以被浏览器缓存 */
const stickerExpiry = (now: number) => (Math.floor(now / DAY) + 2) * DAY;
const stickerSig = (env: Env, rid: string, exp: number) => hmacSha256(env.SESSION_SIGNING_KEY, `sticker:v1:${rid}:${exp}`);

async function stickerLinks(env: Env, id: string, title: string, keys: string[], now: number) {
  const exp = stickerExpiry(now);
  const s = await stickerSig(env, id, exp);
  return {
    title,
    expires_at: iso(exp),
    stickers: keys.map((k, n) => ({ n, url: `/api/v1/stickers/${id}/${n}.${k.endsWith(".gif") ? "gif" : "png"}?e=${exp}&s=${s}` })),
  };
}

rewardRoutes.get("/me/campaign-gifts/:id/:action", async (c) => {
  const actor = requireUser(c);
  const { id, action } = c.req.param();
  if (action !== "stickers" && action !== "download") throw new AppError("RESOURCE_NOT_FOUND");
  const r = await c.env.DB.prepare(`${CLAIMED_GIFT_SELECT} WHERE rw.id = ?1 AND cc.user_id = ?2`)
    .bind(id, actor.userId).first<RewardRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  if (action === "stickers") {
    return ok(c, await stickerLinks(c.env, id, r.title, JSON.parse(r.sticker_keys || "[]"), nowMs()));
  }
  if (!r.pack_key) throw new AppError("RESOURCE_NOT_FOUND");
  await rateLimit(c.env.DB, `reward-dl:${actor.userId}`, 30, HOUR, { reason: "download_rate", user_message: "下载太频繁，请一小时后再试" });
  const obj = await c.env.MEDIA_BUCKET.get(r.pack_key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  return rewardDownload(obj, r.pack_name || `${r.title}.zip`);
});

rewardRoutes.get("/me/redemptions/:id/stickers", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!/^rd_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`${MY_SELECT} WHERE rd.id = ?1 AND rd.user_id = ?2`).bind(id, actor.userId).first<RedemptionRow & RewardRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.status === "revoked") throw new AppError("INVALID_STATE_TRANSITION", { reason: "revoked", user_message: "该兑换已作废" });
  const keys = JSON.parse(r.sticker_keys || "[]") as string[];
  if (!keys.length) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  if (r.status === "issued") {
    // 打开表情页即拿到了商品：与首次下载一样自动核销
    await db
      .prepare(`UPDATE reward_redemptions SET status = 'fulfilled', fulfilled_at = ?2, fulfill_method = 'download' WHERE id = ?1 AND status = 'issued'`)
      .bind(id, now)
      .run();
  }
  return ok(c, await stickerLinks(c.env, id, r.title_snapshot, keys, now));
});

rewardRoutes.get("/stickers/:rid/:file", async (c) => {
  const rid = c.req.param("rid");
  const m = /^(\d{1,2})\.(png|gif)$/.exec(c.req.param("file"));
  const exp = Number(c.req.query("e"));
  const sig = c.req.query("s") ?? "";
  if (!/^(rd|rw)_[a-z0-9]{10,40}$/.test(rid) || !m || !Number.isSafeInteger(exp) || !/^[A-Za-z0-9_-]{20,64}$/.test(sig)) throw new AppError("RESOURCE_NOT_FOUND");
  if (exp <= nowMs() || exp > nowMs() + 3 * DAY || !timingSafeEqualStr(await stickerSig(c.env, rid, exp), sig)) throw new AppError("RESOURCE_NOT_FOUND");
  // 作废后立即失效（不等签名过期）
  const source = rid.startsWith("rw_")
    ? `SELECT 'fulfilled' AS status, rw.sticker_keys FROM campaign_gifts g JOIN rewards rw ON rw.id = g.reward_id WHERE rw.id = ?1`
    : `SELECT rd.status, rw.sticker_keys FROM reward_redemptions rd JOIN rewards rw ON rw.id = rd.reward_id WHERE rd.id = ?1`;
  const r = await c.env.DB.prepare(source).bind(rid).first<{ status: string; sticker_keys: string }>();
  if (!r || r.status === "revoked") throw new AppError("RESOURCE_NOT_FOUND");
  const n = Number(m[1]);
  const key = (JSON.parse(r.sticker_keys || "[]") as string[])[n];
  if (!key) throw new AppError("RESOURCE_NOT_FOUND");
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "image/png",
      "Content-Length": String(obj.size),
      "Content-Disposition": `inline; filename="wkkw-${String(n + 1).padStart(2, "0")}.${m[2]}"`,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// ── 活动口令领积分 ─────────────────────────────────────────────
const ClaimBody = z.object({ code: z.string().trim().min(2).max(32) }).strict();

export interface CampaignRow {
  id: string;
  title: string;
  description: string;
  points: number;
  code: string | null;
  starts_at: number;
  ends_at: number | null;
  max_claims: number | null;
  claim_count: number;
  status: string;
  created_at: number;
}

export const normalizeCode = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");

/** 给一位会员发放活动积分（口令领取与后台名单发放共用）；同一活动每人一次 */
export function campaignAwardStmts(db: D1Database, cp: CampaignRow, userId: string, method: "code" | "staff", actor: Actor | null, now: number): D1PreparedStatement[] {
  const ledgerId = newId("pl");
  return [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(userId, now),
    db
      .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, actor_id, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6, ?7)`)
      .bind(ledgerId, userId, cp.points, `campaign:${cp.id}:${userId}`, actor?.userId ?? null, `活动「${cp.title}」`, now),
    db.prepare(`INSERT INTO campaign_claims (campaign_id, user_id, method, ledger_id, actor_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(cp.id, userId, method, ledgerId, actor?.userId ?? null, now),
    db.prepare(`UPDATE campaigns SET claim_count = claim_count + 1, updated_at = ?2 WHERE id = ?1`).bind(cp.id, now),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards', ?5, ?6)`)
      .bind(newId("ntf"), userId, `活动奖励 +${cp.points} 积分`, `你参与了活动「${cp.title}」，积分可在商城兑换官方表情包`, `campaign:${cp.id}:${userId}`, now),
  ];
}

rewardRoutes.post("/campaigns/claim", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, ClaimBody);
  const db = c.env.DB;
  // 防止暴力猜口令：每人 10 分钟最多 10 次
  await rateLimit(db, `campaign-claim:${actor.userId}`, 10, 10 * MINUTE, { reason: "claim_rate", user_message: "尝试太频繁，请 10 分钟后再试" });
  const now = nowMs();
  const cp = await db.prepare(`SELECT * FROM campaigns WHERE code = ?1`).bind(normalizeCode(body.code)).first<CampaignRow>();
  if (!cp || cp.status !== "active" || cp.starts_at > now || (cp.ends_at != null && cp.ends_at <= now)) throw new AppError("CAMPAIGN_INVALID");
  if (await db.prepare(`SELECT 1 FROM campaign_claims WHERE campaign_id = ?1 AND user_id = ?2`).bind(cp.id, actor.userId).first()) throw new AppError("ALREADY_CLAIMED");
  try {
    await runBatch(db, [
      guardSql(db, "CAMPAIGN_INVALID", `EXISTS (
        SELECT 1 FROM campaigns c LEFT JOIN campaign_gifts g ON g.campaign_id = c.id
        LEFT JOIN rewards r ON r.id = g.reward_id
        WHERE c.id = ?2 AND c.code = ?3 AND c.status = 'active' AND c.starts_at <= ?4
          AND (c.ends_at IS NULL OR c.ends_at > ?4)
          AND (g.reward_id IS NULL OR (r.status = 'on_sale' AND (r.sale_ends_at IS NULL OR r.sale_ends_at > ?4)))
      )`, cp.id, normalizeCode(body.code), now),
      ...campaignAwardStmts(db, cp, actor.userId, "code", null, now),
    ]);
  } catch (e) {
    if (String((e as Error).message).includes("UNIQUE")) throw new AppError("ALREADY_CLAIMED");
    throw e;
  }
  const gift = await db.prepare(`${CLAIMED_GIFT_SELECT} WHERE cc.campaign_id = ?1 AND cc.user_id = ?2`)
    .bind(cp.id, actor.userId).first<RewardRow>();
  return ok(c, {
    campaign: { id: cp.id, title: cp.title }, credited: cp.points, balance: await balanceOf(db, actor.userId),
    gift: gift ? giftView(gift) : null,
  }, 201);
});

/**
 * 发布二创奖励：作品第一次上架时调用（发布服务内，失败不影响上架）。
 * 来源键 fanwork:<content> 保证每件只奖励一次；每人每天奖励件数有上限（北京时间）。
 */
export async function awardFanworkPublish(env: Env, contentId: string): Promise<boolean> {
  const db = env.DB;
  const { values: s } = await loadSettings(db);
  const pts = s["points.fanwork_publish_reward"];
  if (!pts) return false;
  const c = await db
    .prepare(`SELECT c.created_by, r.title FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id WHERE c.id = ?1 AND c.kind = 'fan_work' AND c.publication_status = 'published'`)
    .bind(contentId)
    .first<{ created_by: string; title: string }>();
  if (!c?.created_by) return false;
  const now = nowMs();
  const dayStart = nextBusinessDayStartUtc(now) - DAY;
  const max = s["points.fanwork_reward_daily_max"];
  // 联合投稿：两人平分（每日件数上限只算主投稿人）
  const co = await acceptedCollaborator(db, contentId);
  const share = splitPoints(pts, !!co);
  try {
    await runBatch(db, [
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(c.created_by, now),
      guardSql(db, "INVALID_STATE_TRANSITION", `(SELECT COUNT(*) FROM points_ledger WHERE user_id = ?2 AND event_type = 'fanwork_reward' AND source_key NOT LIKE '%:co' AND created_at >= ?3) < ?4`, c.created_by, dayStart, max),
      db
        .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'fanwork_reward', ?4, ?5, ?6)`)
        .bind(newId("pl"), c.created_by, share.main, `fanwork:${contentId}`, `发布二创《${c.title}》${co ? "（联合投稿平分）" : ""}`, now),
      db
        .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards', ?5, ?6)`)
        .bind(newId("ntf"), c.created_by, `二创上架奖励 +${share.main} 积分`, `你的二创《${c.title}》已上架${co ? "（联合投稿，奖励两人平分）" : ""}，积分可在商城兑换官方表情包`, `fanwork:${contentId}`, now),
      ...(co
        ? coCreditStmts(db, { userId: co, points: share.co, eventType: "fanwork_reward", sourceKey: `fanwork:${contentId}:co`, reason: `联合投稿二创《${c.title}》上架（平分）`, title: `联合投稿上架奖励 +${share.co} 积分`, body: `你参与的二创《${c.title}》已上架，奖励两人平分`, link: "/rewards", now })
        : []),
    ]);
    return true;
  } catch {
    return false; // 已奖励过 / 今日已达上限
  }
}
