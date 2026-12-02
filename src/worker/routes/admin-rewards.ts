import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requirePermission } from "../auth/authz";
import { requireStaff } from "../auth/session";
import { businessDate, iso, nowMs } from "../lib/time";
import { boostView, type CheckinBoost } from "../services/checkin-boost";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { normalizeLogin } from "../services/users";
import { campaignAwardStmts, normalizeCode, rewardView, type CampaignRow, type RewardRow } from "./rewards";
import { resolveMember } from "../services/releases";
import { buildMemberPack, extractStickerKit, type KitImage } from "../services/sticker-kit";

/**
 * 积分商城后台（权限 rewards.manage）：
 *   商品：建立 / 修改 / 上下架 / 删除（未有人兑换时）；上传压缩包、封面、预览图（直接 PUT 二进制，存 R2）
 *   兑换记录：按核销码 / 商品 / 状态查询；人工核销；作废（可选退回积分并返还库存）
 *   活动：建立（可设口令、名额、起止时间）、结束、查看领取名单、按登录名批量发放
 */
export const adminRewardRoutes = new Hono<AppBindings>();

function staff(c: Context<AppBindings>) {
  const actor = requireStaff(c);
  requirePermission(actor, "rewards.manage", { modes: ["all", "addon"] });
  return actor;
}

export const MAX_PACK = 95 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_PREVIEWS = 12;

export async function loadReward(db: D1Database, id: string) {
  if (!/^rw_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`SELECT * FROM rewards WHERE id = ?1`).bind(id).first<RewardRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

export function adminView(r: RewardRow, counts?: { issued: number; fulfilled: number; revoked: number }) {
  return rewardView(r, { status: r.status, sort_order: r.sort_order, has_pack: !!r.pack_key, sticker_count: (JSON.parse(r.sticker_keys || "[]") as string[]).length, has_cover: !!r.cover_key, created_at: iso(r.created_at), updated_at: iso(r.updated_at), counts: counts ?? null });
}

adminRewardRoutes.get("/rewards", async (c) => {
  staff(c);
  const db = c.env.DB;
  const [rows, counts] = await Promise.all([
    db.prepare(`SELECT * FROM rewards ORDER BY status = 'on_sale' DESC, sort_order, created_at DESC LIMIT 500`).all<RewardRow>(),
    db.prepare(`SELECT reward_id, status, COUNT(*) AS n FROM reward_redemptions GROUP BY reward_id, status`).all<{ reward_id: string; status: string; n: number }>(),
  ]);
  const m = new Map<string, { issued: number; fulfilled: number; revoked: number }>();
  for (const x of counts.results) {
    const e = m.get(x.reward_id) ?? { issued: 0, fulfilled: 0, revoked: 0 };
    e[x.status as "issued"] = x.n;
    m.set(x.reward_id, e);
  }
  return ok(c, rows.results.map((r) => adminView(r, m.get(r.id) ?? { issued: 0, fulfilled: 0, revoked: 0 })));
});

const RewardFields = {
  title: z.string().trim().min(1, "请填写名称").max(60),
  description: z.string().trim().max(500),
  category: z.enum(["gif", "wechat", "wallpaper", "other"]),
  cost: z.number().int().min(1, "至少 1 积分").max(1_000_000),
  stock_total: z.number().int().min(0).max(1_000_000).nullable(),
  per_user_limit: z.number().int().min(1).max(100),
  sale_ends_at: z.string().datetime({ offset: true }).nullable(),
  sort_order: z.number().int().min(-10000).max(10000),
};
export const CreateBody = z.object(RewardFields).partial({ description: true, stock_total: true, per_user_limit: true, sale_ends_at: true, sort_order: true }).strict();
const PatchBody = z.object(RewardFields).partial().strict();
export const noHtml = (s?: string) => {
  if (s && /[<>]/.test(s)) throw new AppError("VALIDATION_FAILED", [{ path: "title", message: "不能包含 < > 符号", code: "no_html" }]);
};

adminRewardRoutes.post("/rewards", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, CreateBody);
  noHtml(body.title);
  noHtml(body.description);
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("rw");
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO rewards (id, title, description, category, cost, stock_total, per_user_limit, status, sale_ends_at, sort_order, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'draft', ?8, ?9, ?10, ?11, ?11)`,
      )
      .bind(id, body.title, body.description ?? "", body.category, body.cost, body.stock_total ?? null, body.per_user_limit ?? 1, body.sale_ends_at ? Date.parse(body.sale_ends_at) : null, body.sort_order ?? 0, actor.userId, now),
    auditStmt(db, { actor, action: "reward.created", targetType: "reward", targetId: id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView((await loadReward(db, id))!), 201);
});

adminRewardRoutes.patch("/rewards/:id", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, PatchBody);
  noHtml(body.title);
  noHtml(body.description);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  if (body.stock_total != null && body.stock_total < r.redeemed_count) throw new AppError("VALIDATION_FAILED", [{ path: "stock_total", message: `库存不能少于已兑换数量（${r.redeemed_count}）`, code: "too_small" }]);
  const next = {
    title: body.title ?? r.title,
    description: body.description ?? r.description,
    category: body.category ?? r.category,
    cost: body.cost ?? r.cost,
    stock_total: body.stock_total !== undefined ? body.stock_total : r.stock_total,
    per_user_limit: body.per_user_limit ?? r.per_user_limit,
    sale_ends_at: body.sale_ends_at !== undefined ? (body.sale_ends_at ? Date.parse(body.sale_ends_at) : null) : r.sale_ends_at,
    sort_order: body.sort_order ?? r.sort_order,
  };
  // 价格或限兑变化：版本 +1，页面上按旧价确认的兑换会被拒绝并提示刷新
  const bump = next.cost !== r.cost || next.per_user_limit !== r.per_user_limit ? 1 : 0;
  const now = nowMs();
  await runBatch(db, [
    db
      .prepare(
        `UPDATE rewards SET title = ?2, description = ?3, category = ?4, cost = ?5, stock_total = ?6, per_user_limit = ?7, sale_ends_at = ?8, sort_order = ?9,
                version = version + ?10, updated_at = ?11 WHERE id = ?1 AND version = ?12`,
      )
      .bind(r.id, next.title, next.description, next.category, next.cost, next.stock_total, next.per_user_limit, next.sale_ends_at, next.sort_order, bump, now, r.version),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "reward.updated", targetType: "reward", targetId: r.id, before: { cost: r.cost, stock_total: r.stock_total, per_user_limit: r.per_user_limit, title: r.title }, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

/** 作者署名：member（绑会员主页）或 name（只写名称）；两者都空 = 清除署名（官方） */
adminRewardRoutes.patch("/rewards/:id/creator", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, z.object({ member: z.string().trim().max(64).default(""), name: z.string().trim().max(40).default("") }).strict());
  noHtml(body.name);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const m = body.member ? await resolveMember(db, body.member) : null;
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET creator_identity_id = ?2, creator_name = ?3, updated_at = ?4 WHERE id = ?1`).bind(r.id, m?.identity_id ?? null, m?.name ?? body.name, now),
    auditStmt(db, { actor, action: "reward.creator_changed", targetType: "reward", targetId: r.id, before: { creator: r.creator_name ?? "" }, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

const StatusBody = z.object({ status: z.enum(["draft", "on_sale", "off_sale"]) }).strict();
adminRewardRoutes.post("/rewards/:id/status", async (c) => {
  const actor = staff(c);
  const { status } = await parseJson(c, StatusBody);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  if (status === "on_sale" && !r.pack_key) throw new AppError("INVALID_STATE_TRANSITION", { reason: "pack_required", user_message: "请先上传压缩包再上架" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET status = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, status, now),
    auditStmt(db, { actor, action: "reward.status_changed", targetType: "reward", targetId: r.id, before: { status: r.status }, after: { status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

adminRewardRoutes.delete("/rewards/:id", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const used = await db.prepare(`SELECT COUNT(*) AS n FROM reward_redemptions WHERE reward_id = ?1`).bind(r.id).first<{ n: number }>();
  if (used?.n) throw new AppError("INVALID_STATE_TRANSITION", { reason: "has_redemptions", user_message: "已有人兑换，不能删除；可改为下架" });
  if (await db.prepare(`SELECT 1 FROM campaign_gifts WHERE reward_id = ?1`).bind(r.id).first()) {
    throw new AppError("INVALID_STATE_TRANSITION", { reason: "campaign_gift", user_message: "活动赠品不能删除；可改为下架" });
  }
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM rewards WHERE id = ?1`).bind(r.id),
    auditStmt(db, { actor, action: "reward.deleted", targetType: "reward", targetId: r.id, before: { title: r.title }, requestId: c.get("requestId"), at: now }),
  ]);
  const keys = [r.pack_key, r.cover_key, ...(JSON.parse(r.preview_keys || "[]") as string[]), ...(JSON.parse(r.sticker_keys || "[]") as string[])].filter((k): k is string => !!k);
  if (keys.length) await c.env.MEDIA_BUCKET.delete(keys).catch(() => undefined);
  return ok(c, { deleted: true });
});

// ── 文件上传（请求体为文件本身，Content-Type: application/octet-stream） ──
const IMAGE_SIG: Array<{ mime: string; ext: string; test: (b: Uint8Array) => boolean }> = [
  { mime: "image/gif", ext: "gif", test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  { mime: "image/png", ext: "png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/jpeg", ext: "jpg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/webp", ext: "webp", test: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 },
];
export const PACK_SIG: Array<{ mime: string; ext: string; test: (b: Uint8Array) => boolean }> = [
  { mime: "application/zip", ext: "zip", test: (b) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07) },
  { mime: "application/x-7z-compressed", ext: "7z", test: (b) => b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf },
  { mime: "application/vnd.rar", ext: "rar", test: (b) => b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21 },
];

/** 读取请求体（限制大小）并按文件头判断类型；不信任客户端声明的类型 */
export async function readUpload(c: Context<AppBindings>, max: number, sigs: typeof IMAGE_SIG) {
  const len = Number(c.req.header("Content-Length") ?? "0");
  if (len > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max });
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_file" });
  if (buf.byteLength > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max });
  const sig = sigs.find((s) => s.test(buf));
  if (!sig) throw new AppError("UNSUPPORTED_MEDIA_TYPE");
  return { buf, sig };
}

const rand = () => newId("f").slice(2, 14);

/**
 * 存入压缩包：微信表情素材包（含 main-xxx 目录）拆出表情原图，没有封面 / 预览时用 banner / thumb 补上，会员下载改为精简包。
 * 返回更新商品的语句与审计内容；后台与上架机器人接口共用。
 */
export async function storePack(c: Context<AppBindings>, r: RewardRow, upload: Uint8Array, sig: { mime: string; ext: string }) {
  const db = c.env.DB;
  // 下载时显示的文件名：取上传时的原名（去掉路径和危险字符），扩展名以文件头为准
  const raw = (c.req.query("name") ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "").trim().slice(0, 80);
  const base = raw.replace(/\.(zip|7z|rar)$/i, "") || r.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").slice(0, 60) || "表情包";
  let name = `${base}.${sig.ext}`;
  const kit = sig.ext === "zip" ? await extractStickerKit(upload).catch(() => null) : null;
  let buf: Uint8Array = upload;
  let stickerKeys: string[] | null = null;
  let coverKey: string | null = null;
  let previewKeys: string[] | null = null;
  if (kit) {
    const put = async (prefix: string, img: KitImage) => {
      const k = `rewards/${r.id}/${prefix}-${rand()}.${img.ext}`;
      await c.env.MEDIA_BUCKET.put(k, img.data, { httpMetadata: { contentType: img.mime } });
      return k;
    };
    stickerKeys = [];
    for (const s of kit.stickers) stickerKeys.push(await put("st", s));
    if (!r.cover_key && kit.banner) coverKey = await put("cover", kit.banner);
    if (JSON.parse(r.preview_keys || "[]").length === 0 && kit.thumbs.length) {
      previewKeys = [];
      for (const t of kit.thumbs) previewKeys.push(await put("pv", t));
    }
    buf = buildMemberPack(r.title, kit.stickers);
    name = `${r.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").trim().slice(0, 60) || base}.zip`;
  }
  const key = `rewards/${r.id}/pack-${rand()}.${sig.ext}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: sig.mime } });
  const now = nowMs();
  const stmt = db
    .prepare(
      `UPDATE rewards SET pack_key = ?2, pack_name = ?3, pack_size = ?4, sticker_keys = COALESCE(?5, '[]'),
              cover_key = COALESCE(?6, cover_key), preview_keys = COALESCE(?7, preview_keys), updated_at = ?8 WHERE id = ?1`,
    )
    .bind(r.id, key, name, buf.byteLength, stickerKeys ? JSON.stringify(stickerKeys) : null, coverKey, previewKeys ? JSON.stringify(previewKeys) : null, now);
  const after = { name, size: buf.byteLength, uploaded_size: upload.byteLength, stickers: stickerKeys?.length ?? 0, auto_cover: !!coverKey, auto_previews: previewKeys?.length ?? 0 };
  return { stmt, after, now };
}

adminRewardRoutes.put("/rewards/:id/pack", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const { buf: upload, sig } = await readUpload(c, MAX_PACK, PACK_SIG);
  const { stmt, after, now } = await storePack(c, r, upload, sig);
  await runBatch(db, [stmt, auditStmt(db, { actor, action: "reward.pack_uploaded", targetType: "reward", targetId: r.id, after, requestId: c.get("requestId"), at: now })]);
  // 旧包不立即删除：已兑换的会员下载前一刻可能仍在读取；保留由运维清理
  return ok(c, adminView(await loadReward(db, r.id)));
});

adminRewardRoutes.put("/rewards/:id/cover", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const { buf, sig } = await readUpload(c, MAX_IMAGE, IMAGE_SIG);
  const key = `rewards/${r.id}/cover-${rand()}.${sig.ext}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: sig.mime } });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET cover_key = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, key, now),
    auditStmt(db, { actor, action: "reward.cover_uploaded", targetType: "reward", targetId: r.id, requestId: c.get("requestId"), at: now }),
  ]);
  if (r.cover_key) await c.env.MEDIA_BUCKET.delete(r.cover_key).catch(() => undefined);
  return ok(c, adminView(await loadReward(db, r.id)));
});

adminRewardRoutes.put("/rewards/:id/previews", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const list = JSON.parse(r.preview_keys || "[]") as string[];
  if (list.length >= MAX_PREVIEWS) throw new AppError("VALIDATION_FAILED", [{ path: "previews", message: `预览图最多 ${MAX_PREVIEWS} 张`, code: "too_big" }]);
  const { buf, sig } = await readUpload(c, MAX_IMAGE, IMAGE_SIG);
  const key = `rewards/${r.id}/pv-${rand()}.${sig.ext}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: sig.mime } });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET preview_keys = ?2, updated_at = ?3 WHERE id = ?1 AND preview_keys = ?4`).bind(r.id, JSON.stringify([...list, key]), now, r.preview_keys),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "reward.preview_added", targetType: "reward", targetId: r.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

adminRewardRoutes.delete("/rewards/:id/previews/:n", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const list = JSON.parse(r.preview_keys || "[]") as string[];
  const n = Number(c.req.param("n"));
  if (!Number.isInteger(n) || n < 0 || n >= list.length) throw new AppError("RESOURCE_NOT_FOUND");
  const [gone] = list.splice(n, 1);
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET preview_keys = ?2, updated_at = ?3 WHERE id = ?1 AND preview_keys = ?4`).bind(r.id, JSON.stringify(list), now, r.preview_keys),
    guardChanged(db, "VERSION_CONFLICT"),
    auditStmt(db, { actor, action: "reward.preview_removed", targetType: "reward", targetId: r.id, requestId: c.get("requestId"), at: now }),
  ]);
  if (gone) await c.env.MEDIA_BUCKET.delete(gone).catch(() => undefined);
  return ok(c, adminView(await loadReward(db, r.id)));
});

/** 按现有表情原图重新打包会员下载包（安装说明更新后用；不改动表情、封面、预览） */
adminRewardRoutes.post("/rewards/:id/rebuild-pack", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id"));
  const keys = JSON.parse(r.sticker_keys || "[]") as string[];
  if (!keys.length) throw new AppError("INVALID_STATE_TRANSITION", { reason: "no_stickers", user_message: "这个商品没有表情原图，无法重新打包" });
  const imgs: KitImage[] = [];
  for (const k of keys) {
    const obj = await c.env.MEDIA_BUCKET.get(k);
    if (!obj) throw new AppError("RESOURCE_NOT_FOUND", { reason: "sticker_missing" });
    const gif = k.endsWith(".gif");
    imgs.push({ name: k.slice(k.lastIndexOf("/") + 1), data: new Uint8Array(await obj.arrayBuffer()), mime: gif ? "image/gif" : "image/png", ext: gif ? "gif" : "png" });
  }
  const buf = buildMemberPack(r.title, imgs);
  const key = `rewards/${r.id}/pack-${rand()}.zip`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: "application/zip" } });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET pack_key = ?2, pack_size = ?3, updated_at = ?4 WHERE id = ?1`).bind(r.id, key, buf.byteLength, now),
    auditStmt(db, { actor, action: "reward.pack_rebuilt", targetType: "reward", targetId: r.id, after: { size: buf.byteLength, stickers: keys.length }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

// ── 签到加倍活动 ───────────────────────────────────────────────
adminRewardRoutes.get("/checkin-boosts", async (c) => {
  staff(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM checkin_boosts ORDER BY start_date DESC LIMIT 100`).all<CheckinBoost>();
  const today = businessDate(nowMs());
  return ok(c, rows.results.map((b) => ({ ...boostView(b)!, status: b.status, live: b.status === "active" && b.start_date <= today && b.end_date >= today, ended: b.end_date < today, created_at: iso(b.created_at) })));
});

const day = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "日期格式 YYYY-MM-DD");
const BoostBody = z.object({ title: z.string().trim().min(1, "请填写活动名称").max(40), start_date: day, end_date: day, multiplier: z.number().int().min(2).max(5) }).strict();

adminRewardRoutes.post("/checkin-boosts", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, BoostBody);
  noHtml(body.title);
  if (body.end_date < body.start_date) throw new AppError("VALIDATION_FAILED", [{ path: "end_date", message: "结束日期不能早于开始日期", code: "invalid" }]);
  if (body.end_date < businessDate(nowMs())) throw new AppError("VALIDATION_FAILED", [{ path: "end_date", message: "结束日期已经过去", code: "invalid" }]);
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("cb");
  await runBatch(db, [
    db
      .prepare(`INSERT INTO checkin_boosts (id, title, start_date, end_date, multiplier, status, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, ?7)`)
      .bind(id, body.title, body.start_date, body.end_date, body.multiplier, actor.userId, now),
    auditStmt(db, { actor, action: "checkin_boost.created", targetType: "checkin_boost", targetId: id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  const b = await db.prepare(`SELECT * FROM checkin_boosts WHERE id = ?1`).bind(id).first<CheckinBoost>();
  return ok(c, { ...boostView(b)!, status: b!.status }, 201);
});

adminRewardRoutes.post("/checkin-boosts/:id/cancel", async (c) => {
  const actor = staff(c);
  const id = c.req.param("id");
  if (!/^cb_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE checkin_boosts SET status = 'cancelled', updated_at = ?2 WHERE id = ?1 AND status = 'active'`).bind(id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, { actor, action: "checkin_boost.cancelled", targetType: "checkin_boost", targetId: id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { cancelled: true });
});

// ── 签到规则（每日积分、连续奖励）：新增一版规则，最早从明天（北京时间）起生效；旧规则保留，已签到的不受影响 ──
interface PolicyRow { version: number; effective_date: string; base_points: number; streak_cycle_days: number; streak_bonus: number; daily_cap: number; created_by: string | null; created_at: number }
const policyView = (p: PolicyRow & { created_by_name?: string | null }) => ({
  version: p.version, effective_date: p.effective_date, base_points: p.base_points, streak_cycle_days: p.streak_cycle_days, streak_bonus: p.streak_bonus,
  daily_cap: p.daily_cap, created_by_name: p.created_by_name ?? null, created_at: p.created_at ? iso(p.created_at) : null,
});

adminRewardRoutes.get("/checkin-policy", async (c) => {
  staff(c);
  const db = c.env.DB;
  const today = businessDate(nowMs());
  const rows = await db
    .prepare(
      `SELECT p.*, (SELECT display_name FROM public_identities WHERE owner_user_id = p.created_by AND kind = 'personal' LIMIT 1) AS created_by_name
       FROM points_policies p ORDER BY p.effective_date DESC, p.version DESC LIMIT 50`,
    )
    .all<PolicyRow & { created_by_name: string | null }>();
  const current = rows.results.find((p) => p.effective_date <= today) ?? null;
  return ok(c, {
    today,
    current: current ? policyView(current) : null,
    scheduled: rows.results.filter((p) => p.effective_date > today).map(policyView).reverse(),
    history: rows.results.filter((p) => p.effective_date <= today).map(policyView),
  });
});

const PolicyBody = z
  .object({
    base_points: z.number().int().min(0, "不能小于 0").max(100, "每日签到最多 100 积分"),
    streak_cycle_days: z.number().int().min(2, "至少 2 天").max(60, "最多 60 天"),
    streak_bonus: z.number().int().min(0, "不能小于 0").max(1000, "连续奖励最多 1000 积分"),
    effective_date: day,
    reason: z.string().trim().min(1, "请填写调整原因").max(200),
  })
  .strict();

adminRewardRoutes.post("/checkin-policy", async (c) => {
  const actor = staff(c);
  requirePermission(actor, "settings.community");
  const body = await parseJson(c, PolicyBody);
  noHtml(body.reason);
  const now = nowMs();
  const tomorrow = businessDate(now + 24 * 3600_000);
  if (body.effective_date < tomorrow) throw new AppError("VALIDATION_FAILED", [{ path: "effective_date", message: `最早从明天（${tomorrow}）起生效，避免今天已签到和未签到的人拿到不一样的积分`, code: "invalid" }]);
  const db = c.env.DB;
  const max = await db.prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM points_policies`).first<{ v: number }>();
  const version = (max?.v ?? 0) + 1;
  const cap = body.base_points + body.streak_bonus;
  await runBatch(db, [
    db
      .prepare(`INSERT INTO points_policies (version, effective_date, base_points, streak_cycle_days, streak_bonus, daily_cap, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
      .bind(version, body.effective_date, body.base_points, body.streak_cycle_days, body.streak_bonus, cap, actor.userId, now),
    auditStmt(db, { actor, action: "checkin_policy.created", targetType: "points_policy", targetId: String(version), after: { ...body, daily_cap: cap }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { version, effective_date: body.effective_date }, 201);
});

/** 取消还没生效的规则（已生效的不能删，只能再新增一版） */
adminRewardRoutes.post("/checkin-policy/:version/cancel", async (c) => {
  const actor = staff(c);
  requirePermission(actor, "settings.community");
  const version = Number(c.req.param("version"));
  if (!Number.isInteger(version) || version < 1) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM points_policies WHERE version = ?1 AND effective_date > ?2`).bind(version, businessDate(now)),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, { actor, action: "checkin_policy.cancelled", targetType: "points_policy", targetId: String(version), requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { cancelled: true });
});

// ── 兑换记录与核销 ─────────────────────────────────────────────
interface AdminRedemption {
  id: string;
  reward_id: string;
  user_id: string;
  title_snapshot: string;
  cost: number;
  code: string;
  status: string;
  fulfilled_at: number | null;
  fulfill_method: string | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  refund_ledger_id: string | null;
  ledger_id: string;
  download_count: number;
  last_download_at: number | null;
  created_at: number;
  login_name: string;
  display_name: string | null;
}
const ADMIN_SELECT = `SELECT rd.*, u.login_name, pi.display_name FROM reward_redemptions rd JOIN users u ON u.id = rd.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id`;
const redemptionAdminView = (r: AdminRedemption) => ({
  id: r.id,
  reward_id: r.reward_id,
  title: r.title_snapshot,
  cost: r.cost,
  code: r.code,
  status: r.status,
  user: { id: r.user_id, login_name: r.login_name, display_name: r.display_name },
  fulfilled_at: iso(r.fulfilled_at),
  fulfill_method: r.fulfill_method,
  revoked_at: iso(r.revoked_at),
  revoke_reason: r.revoke_reason,
  refunded: !!r.refund_ledger_id,
  download_count: r.download_count,
  last_download_at: iso(r.last_download_at),
  created_at: iso(r.created_at),
});

adminRewardRoutes.get("/redemptions", async (c) => {
  staff(c);
  const q = (c.req.query("q") ?? "").trim();
  const status = c.req.query("status") ?? "";
  const rewardId = c.req.query("reward_id") ?? "";
  if (status && !["issued", "fulfilled", "revoked"].includes(status)) throw new AppError("VALIDATION_FAILED");
  // 核销码可带或不带横线、大小写不限；至少 4 位才按核销码模糊查
  const code = q.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const codeLike = code.length >= 4 ? `%${code}%` : "__none__";
  const rows = await c.env.DB.prepare(
    `${ADMIN_SELECT}
     WHERE (?1 = '' OR rd.status = ?1) AND (?2 = '' OR rd.reward_id = ?2)
       AND (?3 = '' OR REPLACE(rd.code, '-', '') LIKE ?4 OR u.login_name = ?3 OR pi.display_name = ?3)
     ORDER BY rd.created_at DESC LIMIT 200`,
  )
    .bind(status, rewardId, q, codeLike)
    .all<AdminRedemption>();
  return ok(c, rows.results.map(redemptionAdminView));
});

async function loadRedemption(db: D1Database, id: string) {
  if (!/^rd_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`${ADMIN_SELECT} WHERE rd.id = ?1`).bind(id).first<AdminRedemption>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

/** 人工核销：会员出示核销码（例如线下活动领取实物 / 客服确认已交付） */
adminRewardRoutes.post("/redemptions/:id/fulfill", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const r = await loadRedemption(db, c.req.param("id"));
  if (r.status !== "issued") throw new AppError("INVALID_STATE_TRANSITION", { user_message: r.status === "fulfilled" ? "已核销过" : "该兑换已作废" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE reward_redemptions SET status = 'fulfilled', fulfilled_at = ?2, fulfilled_by = ?3, fulfill_method = 'staff' WHERE id = ?1 AND status = 'issued'`).bind(r.id, now, actor.userId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, { actor, action: "redemption.fulfilled", targetType: "redemption", targetId: r.id, after: { code: r.code }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, redemptionAdminView(await loadRedemption(db, r.id)));
});

const RevokeBody = z.object({ reason: z.string().trim().min(1, "请填写原因").max(200), refund: z.boolean() }).strict();
/** 作废：可选择退回积分（冲正流水）并返还库存 */
adminRewardRoutes.post("/redemptions/:id/revoke", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, RevokeBody);
  const db = c.env.DB;
  const r = await loadRedemption(db, c.req.param("id"));
  if (r.status === "revoked") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已作废" });
  const now = nowMs();
  const refundId = body.refund ? newId("pl") : null;
  const stmts: D1PreparedStatement[] = [];
  if (refundId) {
    stmts.push(
      db
        .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, ref_ledger_id, actor_id, reason, created_at) VALUES (?1, ?2, ?3, 'reversal', ?4, ?5, ?6, ?7, ?8)`)
        .bind(refundId, r.user_id, r.cost, `redeem-refund:${r.id}`, r.ledger_id, actor.userId, `兑换「${r.title_snapshot}」作废退回：${body.reason}`, now),
    );
  }
  stmts.push(
    db
      .prepare(`UPDATE reward_redemptions SET status = 'revoked', revoked_at = ?2, revoked_by = ?3, revoke_reason = ?4, refund_ledger_id = ?5 WHERE id = ?1 AND status != 'revoked'`)
      .bind(r.id, now, actor.userId, body.reason, refundId),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE rewards SET redeemed_count = MAX(redeemed_count - 1, 0) WHERE id = ?1`).bind(r.reward_id),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, '/rewards?tab=mine', ?5, ?6)`)
      .bind(newId("ntf"), r.user_id, body.refund ? `兑换已作废，退回 ${r.cost} 积分` : "兑换已作废", `「${r.title_snapshot}」（${r.code}）：${body.reason}`, `redeem-revoke:${r.id}`, now),
    auditStmt(db, { actor, action: "redemption.revoked", targetType: "redemption", targetId: r.id, before: { status: r.status }, after: { status: "revoked", refund: body.refund, cost: r.cost }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  );
  await runBatch(db, stmts);
  return ok(c, redemptionAdminView(await loadRedemption(db, r.id)));
});

// ── 活动 ───────────────────────────────────────────────────────
const campaignView = (x: CampaignRow) => ({
  id: x.id,
  title: x.title,
  description: x.description,
  points: x.points,
  code: x.code,
  starts_at: iso(x.starts_at),
  ends_at: iso(x.ends_at),
  max_claims: x.max_claims,
  claim_count: x.claim_count,
  status: x.status,
  live: x.status === "active" && x.starts_at <= nowMs() && (x.ends_at == null || x.ends_at > nowMs()),
  created_at: iso(x.created_at),
});

adminRewardRoutes.get("/campaigns", async (c) => {
  staff(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM campaigns ORDER BY created_at DESC LIMIT 200`).all<CampaignRow>();
  return ok(c, rows.results.map(campaignView));
});

const CampaignBody = z
  .object({
    title: z.string().trim().min(1, "请填写活动名称").max(60),
    description: z.string().trim().max(300).optional(),
    points: z.number().int().min(1).max(100000),
    code: z.string().trim().max(32).nullable().optional(),
    starts_at: z.string().datetime({ offset: true }).nullable().optional(),
    ends_at: z.string().datetime({ offset: true }).nullable().optional(),
    max_claims: z.number().int().min(1).max(1_000_000).nullable().optional(),
  })
  .strict();

adminRewardRoutes.post("/campaigns", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, CampaignBody);
  noHtml(body.title);
  noHtml(body.description);
  const code = body.code ? normalizeCode(body.code) : null;
  if (code && !/^[A-Z0-9一-鿿_-]{4,32}$/.test(code)) throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "口令 4–32 位，可用字母、数字、汉字", code: "invalid" }]);
  const now = nowMs();
  const starts = body.starts_at ? Date.parse(body.starts_at) : now;
  const ends = body.ends_at ? Date.parse(body.ends_at) : null;
  if (ends != null && ends <= starts) throw new AppError("VALIDATION_FAILED", [{ path: "ends_at", message: "结束时间要晚于开始时间", code: "invalid" }]);
  const db = c.env.DB;
  if (code && (await db.prepare(`SELECT 1 FROM campaigns WHERE code = ?1`).bind(code).first())) throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "这个口令已被其他活动使用", code: "taken" }]);
  const id = newId("cp");
  await runBatch(db, [
    db
      .prepare(`INSERT INTO campaigns (id, title, description, points, code, starts_at, ends_at, max_claims, status, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', ?9, ?10, ?10)`)
      .bind(id, body.title, body.description ?? "", body.points, code, starts, ends, body.max_claims ?? null, actor.userId, now),
    auditStmt(db, { actor, action: "campaign.created", targetType: "campaign", targetId: id, after: { ...body, code }, requestId: c.get("requestId"), at: now }),
  ]);
  const row = await db.prepare(`SELECT * FROM campaigns WHERE id = ?1`).bind(id).first<CampaignRow>();
  return ok(c, campaignView(row!), 201);
});

async function loadCampaign(db: D1Database, id: string) {
  if (!/^cp_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`SELECT * FROM campaigns WHERE id = ?1`).bind(id).first<CampaignRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

adminRewardRoutes.post("/campaigns/:id/end", async (c) => {
  const actor = staff(c);
  const db = c.env.DB;
  const cp = await loadCampaign(db, c.req.param("id"));
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE campaigns SET status = 'ended', updated_at = ?2 WHERE id = ?1`).bind(cp.id, now),
    auditStmt(db, { actor, action: "campaign.ended", targetType: "campaign", targetId: cp.id, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, campaignView((await loadCampaign(db, cp.id))!));
});

adminRewardRoutes.get("/campaigns/:id/claims", async (c) => {
  staff(c);
  const db = c.env.DB;
  const cp = await loadCampaign(db, c.req.param("id"));
  const rows = await db
    .prepare(
      `SELECT cc.user_id, cc.method, cc.created_at, u.login_name, pi.display_name, a.login_name AS actor_login
       FROM campaign_claims cc JOIN users u ON u.id = cc.user_id LEFT JOIN public_identities pi ON pi.id = u.default_identity_id
       LEFT JOIN users a ON a.id = cc.actor_id WHERE cc.campaign_id = ?1 ORDER BY cc.created_at DESC LIMIT 1000`,
    )
    .bind(cp.id)
    .all<{ user_id: string; method: string; created_at: number; login_name: string; display_name: string | null; actor_login: string | null }>();
  return ok(c, { campaign: campaignView(cp), claims: rows.results.map((r) => ({ ...r, created_at: iso(r.created_at) })) });
});

const AwardBody = z.object({ login_names: z.array(z.string().trim().min(1).max(64)).min(1).max(200) }).strict();
/** 按登录名批量发放活动积分（适合线下活动、评选获奖等没有口令的活动）；已领过的跳过 */
adminRewardRoutes.post("/campaigns/:id/awards", async (c) => {
  const actor = staff(c);
  const body = await parseJson(c, AwardBody);
  const db = c.env.DB;
  const cp = await loadCampaign(db, c.req.param("id"));
  if (cp.status !== "active") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "活动已结束" });
  const names = [...new Set(body.login_names.map(normalizeLogin))];
  const placeholders = names.map((_, i) => `?${i + 1}`).join(",");
  const users = await db.prepare(`SELECT id, login_name, login_name_normalized FROM users WHERE status = 'active' AND login_name_normalized IN (${placeholders})`).bind(...names).all<{ id: string; login_name: string; login_name_normalized: string }>();
  const found = new Map(users.results.map((u) => [u.login_name_normalized, u]));
  const claimed = new Set(
    (await db.prepare(`SELECT user_id FROM campaign_claims WHERE campaign_id = ?1`).bind(cp.id).all<{ user_id: string }>()).results.map((r) => r.user_id),
  );
  const result = { awarded: [] as string[], skipped: [] as string[], not_found: [] as string[], failed: [] as string[] };
  const now = nowMs();
  for (const n of names) {
    const u = found.get(n);
    if (!u) {
      result.not_found.push(n);
      continue;
    }
    if (claimed.has(u.id)) {
      result.skipped.push(u.login_name);
      continue;
    }
    try {
      await runBatch(db, campaignAwardStmts(db, cp, u.id, "staff", actor, now));
      result.awarded.push(u.login_name);
    } catch (e) {
      if (e instanceof AppError && e.code === "CAMPAIGN_FULL") {
        result.failed.push(u.login_name);
        break;
      }
      result.failed.push(u.login_name);
    }
  }
  await runBatch(db, [auditStmt(db, { actor, action: "campaign.awarded", targetType: "campaign", targetId: cp.id, after: { awarded: result.awarded.length, points: cp.points }, requestId: c.get("requestId"), at: now })]);
  return ok(c, result);
});
