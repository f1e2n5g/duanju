import { Hono, type Context } from "hono";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, ok } from "../lib/http";
import { decide } from "../auth/authz";
import { businessDate, DAY, HOUR, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { sha256Hex } from "../lib/crypto";
import { ipPrefix, rateLimit } from "../lib/rate-limit";
import { clientIp } from "../lib/client-info";
import { loadSettings } from "../services/settings";
import { serveR2Object } from "../media/range";
import { sniffImage, sniffVideo, VIDEO_SNIFF_BYTES } from "../media/sniff";

/**
 * 站内附件（站主 2026-11-28）：客服截图、投票选项的图片 / 短视频共用。
 *   PUT    /site-media?purpose=support|poll&kind=image|video   原始二进制上传 → 附件 ID
 *   DELETE /site-media/:id                                      删除自己还没用上的附件
 *   GET    /site-media/:id                                      读取（视频支持 Range）
 * 客服截图：会员或访客（带 X-Guest-Key）可上传，只有上传者与客服看得到。
 * 投票附件：需登录；挂到投票后跟随投票公开，未挂上的只有上传者与投票管理员看得到。
 */
export const siteMediaRoutes = new Hono<AppBindings>();

export const SITE_IMAGE_MAX = 10 * 1024 * 1024;
export const SITE_VIDEO_MAX = 50 * 1024 * 1024;
const MEDIA_ID = /^sm_[a-z0-9]{10,40}$/;
const GUEST_KEY = /^[A-Za-z0-9_-]{24,64}$/;
const DAILY_IMAGES = 60;
const DAILY_VIDEOS = 10;
const PENDING_LIMIT = 30;

export interface SiteMediaRow {
  id: string;
  purpose: "support" | "poll";
  uploader_user_id: string | null;
  guest_key: string | null;
  kind: "image" | "video";
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  original_name: string;
  storage_key: string;
  status: "pending" | "attached";
  ref_id: string | null;
}

export const siteMediaUrl = (id: string) => `/api/v1/site-media/${id}`;
export const siteMediaView = (m: Pick<SiteMediaRow, "id" | "kind" | "mime" | "width" | "height" | "duration_ms" | "size_bytes">) => ({
  id: m.id, kind: m.kind, url: siteMediaUrl(m.id), mime: m.mime, width: m.width, height: m.height, duration_ms: m.duration_ms, size_bytes: m.size_bytes,
});

export async function guestKeyHash(c: Context<AppBindings>): Promise<string | null> {
  const k = c.req.header("X-Guest-Key") ?? "";
  return GUEST_KEY.test(k) ? `g:${await sha256Hex(k)}` : null;
}

/**
 * 提交时核对附件：必须是本人（或同一访客）上传、用途相符、还没用过。
 * 返回把附件挂到 refId 上的语句（与主记录同一批次执行）。
 */
export async function attachSiteMediaStmts(
  db: D1Database,
  o: { ids: string[]; purpose: "support" | "poll"; refId: string; userId: string | null; guestKey: string | null; allowStaffAny?: boolean; kinds?: Array<"image" | "video"> },
): Promise<{ stmts: D1PreparedStatement[]; rows: SiteMediaRow[] }> {
  if (!o.ids.length) return { stmts: [], rows: [] };
  if (new Set(o.ids).size !== o.ids.length) throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: "附件重复", code: "invalid" }]);
  const r = await db.prepare(`SELECT * FROM site_media WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(o.ids)).all<SiteMediaRow>();
  const byId = new Map(r.results.map((x) => [x.id, x]));
  const rows: SiteMediaRow[] = [];
  for (const id of o.ids) {
    const m = byId.get(id);
    const mine = !!m && ((o.userId && m.uploader_user_id === o.userId) || (o.guestKey && m.guest_key === o.guestKey) || (o.allowStaffAny && m.purpose === o.purpose));
    // 已挂在同一个投票上的附件可以重复使用（编辑选项时）
    const reuse = !!m && m.status === "attached" && m.ref_id === o.refId;
    if (!m || m.purpose !== o.purpose || !(mine || reuse) || (m.status !== "pending" && !reuse) || (o.kinds && !o.kinds.includes(m.kind))) {
      throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: "有附件已失效，请删除后重新上传", code: "invalid" }]);
    }
    rows.push(m);
  }
  const stmts = rows
    .filter((m) => m.status === "pending")
    .map((m) => db.prepare(`UPDATE site_media SET status = 'attached', ref_id = ?2 WHERE id = ?1 AND status = 'pending'`).bind(m.id, o.refId));
  return { stmts, rows };
}

/** 一次取多个附件（按传入顺序） */
export async function loadSiteMedia(db: D1Database, ids: string[]): Promise<Map<string, SiteMediaRow>> {
  if (!ids.length) return new Map();
  const r = await db.prepare(`SELECT * FROM site_media WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([...new Set(ids)])).all<SiteMediaRow>();
  return new Map(r.results.map((m) => [m.id, m]));
}

const clampInt = (v: string | undefined, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), max) : null;
};
const canManagePolls = (a: Actor | null) => !!a?.staff && decide(a, "polls.manage").allowed;
const canHandleSupport = (a: Actor | null) => !!a?.staff && decide(a, "support.handle").allowed;

siteMediaRoutes.put("/site-media", async (c) => {
  const actor = c.get("actor") ?? null;
  const db = c.env.DB;
  const purpose = c.req.query("purpose");
  const kind = c.req.query("kind");
  if (purpose !== "support" && purpose !== "poll") throw new AppError("VALIDATION_FAILED", { reason: "invalid_purpose" });
  if (kind !== "image" && kind !== "video") throw new AppError("VALIDATION_FAILED", { reason: "invalid_kind" });
  if (purpose === "support" && kind !== "image") throw new AppError("VALIDATION_FAILED", { reason: "support_image_only", user_message: "客服反馈只能上传截图（图片）" });
  const { values: s } = await loadSettings(db);
  const now = nowMs();
  const ip = clientIp(c);
  let guestKey: string | null = null;
  if (purpose === "support") {
    if (!s["support.enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "support_disabled", user_message: "客服反馈暂未开放" });
    if (!actor) {
      if (!s["support.guest_allowed"]) throw new AppError("AUTH_REQUIRED");
      guestKey = await guestKeyHash(c);
      if (!guestKey) throw new AppError("VALIDATION_FAILED", { reason: "guest_key_required" });
      await rateLimit(db, `sitemedia:guest:${ipPrefix(ip)}`, 15, HOUR, { reason: "guest_upload_limit", user_message: "上传太频繁了，请稍后再试" });
    }
  } else {
    if (!actor) throw new AppError("AUTH_REQUIRED");
    if (!s["polls.enabled"] && !canManagePolls(actor)) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "polls_disabled", user_message: "投票暂未开放" });
  }
  if (actor && !actor.staff) {
    const dayStart = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
    const cnt = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM site_media WHERE uploader_user_id = ?1 AND kind = ?3 AND created_at >= ?2) AS today,
                (SELECT COUNT(*) FROM site_media WHERE uploader_user_id = ?1 AND status = 'pending') AS pending`,
      )
      .bind(actor.userId, dayStart, kind)
      .first<{ today: number; pending: number }>();
    const cap = kind === "image" ? DAILY_IMAGES : DAILY_VIDEOS;
    if ((cnt?.today ?? 0) >= cap) throw new AppError("RATE_LIMITED", { reason: "daily_site_media_limit", user_message: `每天最多上传 ${cap} 个${kind === "image" ? "图片" : "视频"}，明天再来吧` });
    if ((cnt?.pending ?? 0) >= PENDING_LIMIT) throw new AppError("RATE_LIMITED", { reason: "too_many_pending", user_message: "还没用上的附件太多了，请先删除一些再上传" });
  }

  const max = kind === "image" ? SITE_IMAGE_MAX : SITE_VIDEO_MAX;
  const tooBig = () => new AppError("FILE_TOO_LARGE", { max_bytes: max, user_message: kind === "image" ? "图片不能超过 10 MB" : "视频不能超过 50 MB" });
  const size = Number(c.req.header("Content-Length") ?? "0");
  if (!Number.isSafeInteger(size) || size <= 0) throw new AppError("VALIDATION_FAILED", { reason: "length_required" });
  if (size > max) throw tooBig();
  const request = c.req.raw;
  if (!request.body) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });

  let mime: string | null;
  let body: ReadableStream | Uint8Array;
  if (kind === "image") {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
    if (buf.byteLength > max) throw tooBig();
    mime = sniffImage(buf);
    body = buf;
  } else {
    // 视频不读进内存：先看文件头判断格式，再把原始流写进 R2
    const reader = request.clone().body!.getReader();
    const prefix = new Uint8Array(Math.min(VIDEO_SNIFF_BYTES, size));
    let filled = 0;
    try {
      while (filled < prefix.length) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = value.subarray(0, prefix.length - filled);
        prefix.set(part, filled);
        filled += part.length;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    const v = sniffVideo(prefix);
    mime = v === "video/mp4" || v === "video/webm" ? v : null;
    body = request.body;
  }
  if (!mime) {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", {
      reason: "unsupported_format",
      user_message: kind === "image" ? "只支持 JPG、PNG、GIF、WebP 图片" : "只支持 MP4（H.264）或 WebM 视频；iPhone 拍的 MOV 请先导出成 MP4",
    });
  }
  let name = "";
  try {
    name = decodeURIComponent(c.req.header("X-File-Name") ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, 200);
  } catch {
    name = "";
  }
  const id = newId("sm");
  const key = `site-media/${purpose}/${actor?.userId ?? "guest"}/${id}`;
  await c.env.MEDIA_BUCKET.put(key, body, { httpMetadata: { contentType: mime } });
  const row = {
    id, kind, mime, size_bytes: size,
    width: clampInt(c.req.header("X-Width"), 20000),
    height: clampInt(c.req.header("X-Height"), 20000),
    duration_ms: kind === "video" ? clampInt(c.req.header("X-Duration-Ms"), 24 * 3600_000) : null,
  } as const;
  try {
    await db
      .prepare(
        `INSERT INTO site_media (id, purpose, uploader_user_id, guest_key, kind, mime, size_bytes, width, height, duration_ms, original_name, storage_key, status, ip_prefix, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'pending', ?13, ?14)`,
      )
      .bind(id, purpose, actor?.userId ?? null, guestKey, kind, mime, size, row.width, row.height, row.duration_ms, name, key, ipPrefix(ip), now)
      .run();
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    throw e;
  }
  return ok(c, siteMediaView(row), 201);
});

siteMediaRoutes.delete("/site-media/:id", async (c) => {
  const actor = c.get("actor") ?? null;
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!MEDIA_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const m = await db.prepare(`SELECT * FROM site_media WHERE id = ?1`).bind(id).first<SiteMediaRow>();
  const guest = await guestKeyHash(c);
  if (!m || !((actor && m.uploader_user_id === actor.userId) || (guest && m.guest_key === guest))) throw new AppError("RESOURCE_NOT_FOUND");
  if (m.status !== "pending") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已提交的附件不能单独删除" });
  const r = await db.prepare(`DELETE FROM site_media WHERE id = ?1 AND status = 'pending'`).bind(id).run();
  if (!r.meta.changes) throw new AppError("INVALID_STATE_TRANSITION");
  await c.env.MEDIA_BUCKET.delete(m.storage_key).catch(() => undefined);
  return ok(c, { id, deleted: true });
});

/** 投票附件是否公开：挂在已发布的投票上（贴吧投票还要帖子公开） */
async function pollMediaPublic(db: D1Database, pollId: string): Promise<boolean> {
  const p = await db
    .prepare(
      `SELECT p.status, p.kind, c.publication_status FROM polls p LEFT JOIN contents c ON c.id = p.post_id WHERE p.id = ?1`,
    )
    .bind(pollId)
    .first<{ status: string; kind: string; publication_status: string | null }>();
  return !!p && p.status === "published" && (p.kind === "official" || p.publication_status === "published");
}

siteMediaRoutes.on(["GET", "HEAD"], "/site-media/:id", async (c) => {
  const id = c.req.param("id");
  if (!MEDIA_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const actor = c.get("actor") ?? null;
  const m = await c.env.DB.prepare(`SELECT * FROM site_media WHERE id = ?1`).bind(id).first<SiteMediaRow>();
  if (!m) throw new AppError("RESOURCE_NOT_FOUND");
  const own = !!actor && actor.userId === m.uploader_user_id;
  let allowed = own;
  let isPublic = false;
  if (m.purpose === "support") {
    allowed ||= canHandleSupport(actor);
  } else {
    isPublic = m.status === "attached" && !!m.ref_id && (await pollMediaPublic(c.env.DB, m.ref_id));
    allowed ||= isPublic || canManagePolls(actor);
  }
  if (!allowed) throw new AppError("RESOURCE_NOT_FOUND");
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, m.storage_key, {
    size: m.size_bytes,
    mime: m.mime,
    etag: m.id,
    cacheControl: isPublic ? "private, max-age=600" : "private, no-store",
  });
});

/** 定时清理：超过 24 小时没用上的附件 */
export async function cleanupPendingSiteMedia(env: Env, now: number): Promise<number> {
  const rows = await env.DB.prepare(`SELECT id, storage_key FROM site_media WHERE status = 'pending' AND created_at < ?1 LIMIT 200`).bind(now - DAY).all<{ id: string; storage_key: string }>();
  if (!rows.results.length) return 0;
  await env.MEDIA_BUCKET.delete(rows.results.map((r) => r.storage_key));
  const r = await env.DB.prepare(`DELETE FROM site_media WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.results.map((r) => r.id))).run();
  return r.meta.changes;
}
