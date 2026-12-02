import { Hono } from "hono";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, ok } from "../lib/http";
import { requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { businessDate, DAY, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { loadSettings, viewerAccess } from "../services/settings";
import { requireVerifiedEmail, hasUnlimitedUploads } from "../services/limits";
import { serveR2Object } from "../media/range";
import { sniffAudio, sniffImage } from "../media/sniff";

/**
 * 贴吧附件（图片 / 音频）。视频统一走二创投稿，不在贴吧上传。
 *   PUT    /community/media?kind=image|audio   原始二进制上传，返回附件 ID（发帖时带上）
 *   DELETE /community/media/:id                删除自己尚未发帖的附件
 *   GET    /community/media/:id                读取：可见范围跟随帖子；未发帖的只有上传者能看
 * 真实格式按文件头判断；图片的 EXIF（含定位）由前端重新编码时去除。
 */
export const postMediaRoutes = new Hono<AppBindings>();

export const POST_MAX_IMAGES = 9;
export const POST_MAX_AUDIO = 1;
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const DAILY_MEDIA_LIMIT = 60; // 会员每天最多上传附件数（工作人员不限）
const PENDING_LIMIT = 20; // 未发帖附件最多同时保留
const PENDING_TTL = DAY;
const MEDIA_ID = /^pm_[a-z0-9]{10,40}$/;

export interface PostMediaRow {
  id: string;
  content_id: string | null;
  kind: "image" | "audio";
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  original_name: string;
  sort_order: number;
}

export const mediaUrl = (id: string) => `/api/v1/community/media/${id}`;

export function mediaView(m: PostMediaRow) {
  return { id: m.id, kind: m.kind, url: mediaUrl(m.id), mime: m.mime, size_bytes: m.size_bytes, width: m.width, height: m.height, duration_ms: m.duration_ms, name: m.original_name };
}

/** 一次取多篇帖子的附件 */
export async function loadPostMedia(db: D1Database, contentIds: string[]): Promise<Map<string, PostMediaRow[]>> {
  const out = new Map<string, PostMediaRow[]>();
  if (!contentIds.length) return out;
  const rows = await db
    .prepare(
      `SELECT id, content_id, kind, mime, size_bytes, width, height, duration_ms, original_name, sort_order FROM post_media
        WHERE status = 'attached' AND content_id IN (SELECT value FROM json_each(?1)) ORDER BY content_id, sort_order`,
    )
    .bind(JSON.stringify(contentIds))
    .all<PostMediaRow>();
  for (const r of rows.results) {
    const list = out.get(r.content_id!) ?? [];
    list.push(r);
    out.set(r.content_id!, list);
  }
  return out;
}

/**
 * 发帖时核对附件：必须是本人上传、尚未使用；最多 9 张图 + 1 段音频。
 * 返回把附件挂到帖子上的语句（与建帖同一批次执行）。
 */
export async function attachMediaStmts(db: D1Database, actor: Actor, ids: string[], contentId: string, now: number): Promise<D1PreparedStatement[]> {
  if (!ids.length) return [];
  if (new Set(ids).size !== ids.length) throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: "附件重复", code: "invalid" }]);
  const rows = await db
    .prepare(`SELECT id, kind, uploader_user_id, status FROM post_media WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids))
    .all<{ id: string; kind: string; uploader_user_id: string; status: string }>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  for (const id of ids) {
    const r = byId.get(id);
    if (!r || r.uploader_user_id !== actor.userId || r.status !== "pending") {
      throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: "有附件已失效，请删除后重新上传", code: "invalid" }]);
    }
  }
  const kinds = ids.map((id) => byId.get(id)!.kind);
  if (kinds.filter((k) => k === "image").length > POST_MAX_IMAGES) throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: `每篇帖子最多 ${POST_MAX_IMAGES} 张图片`, code: "too_many" }]);
  if (kinds.filter((k) => k === "audio").length > POST_MAX_AUDIO) throw new AppError("VALIDATION_FAILED", [{ path: "media_ids", message: `每篇帖子最多 ${POST_MAX_AUDIO} 段音频`, code: "too_many" }]);
  return ids.map((id, i) =>
    db
      .prepare(`UPDATE post_media SET status = 'attached', content_id = ?2, sort_order = ?3, attached_at = ?4 WHERE id = ?1 AND status = 'pending' AND uploader_user_id = ?5`)
      .bind(id, contentId, i, now, actor.userId),
  );
}

const clampInt = (v: string | undefined, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), max) : null;
};

postMediaRoutes.get("/community/media/pending", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT id, kind, mime, size_bytes, width, height, duration_ms, original_name FROM post_media
     WHERE uploader_user_id = ?1 AND status = 'pending' ORDER BY created_at DESC LIMIT 60`,
  ).bind(actor.userId).all<PostMediaRow>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.results.map(mediaView));
});

postMediaRoutes.put("/community/media", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const kind = c.req.query("kind");
  if (kind !== "image" && kind !== "audio") throw new AppError("VALIDATION_FAILED", { reason: "invalid_kind" });
  const { values: s } = await loadSettings(db);
  if (!s["community.posts_enabled"] && !actor.staff) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "posts_disabled", user_message: "贴吧暂未开放发帖" });
  const now = nowMs();
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > now) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: "你已被禁言，暂时不能发帖" });
  await requireVerifiedEmail(db, actor, "post", s);

  const max = kind === "image" ? IMAGE_MAX_BYTES : AUDIO_MAX_BYTES;
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (declared > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max, user_message: `${kind === "image" ? "图片" : "音频"}不能超过 ${max / 1048576} MB` });

  if (!actor.staff && !(kind === "image" && hasUnlimitedUploads(actor))) {
    const dayStart = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
    const cnt = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM post_media WHERE uploader_user_id = ?1 AND created_at >= ?2) AS today,
                (SELECT COUNT(*) FROM post_media WHERE uploader_user_id = ?1 AND status = 'pending') AS pending`,
      )
      .bind(actor.userId, dayStart)
      .first<{ today: number; pending: number }>();
    if ((cnt?.today ?? 0) >= DAILY_MEDIA_LIMIT) throw new AppError("RATE_LIMITED", { reason: "daily_media_limit", user_message: `每天最多上传 ${DAILY_MEDIA_LIMIT} 个图片或音频，明天再来吧` });
    if ((cnt?.pending ?? 0) >= PENDING_LIMIT) throw new AppError("RATE_LIMITED", { reason: "too_many_pending_media", user_message: "已有 20 个未发布附件。打开「找回未发布附件」，可继续使用或删除旧附件。" });
  }

  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
  if (buf.byteLength > max) throw new AppError("FILE_TOO_LARGE", { max_bytes: max, user_message: `${kind === "image" ? "图片" : "音频"}不能超过 ${max / 1048576} MB` });
  const mime = kind === "image" ? sniffImage(buf) : sniffAudio(buf);
  if (!mime) {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", {
      reason: "unsupported_format",
      user_message: kind === "image" ? "只支持 JPG、PNG、GIF、WebP 图片" : "只支持 MP3、M4A、AAC、WAV、OGG、FLAC 音频",
    });
  }
  let name = "";
  try {
    name = decodeURIComponent(c.req.header("X-File-Name") ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, 200);
  } catch {
    name = "";
  }
  const id = newId("pm");
  const key = `community/${actor.userId}/${id}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: mime } });
  const row: PostMediaRow = {
    id,
    content_id: null,
    kind,
    mime,
    size_bytes: buf.byteLength,
    width: kind === "image" ? clampInt(c.req.header("X-Width"), 20000) : null,
    height: kind === "image" ? clampInt(c.req.header("X-Height"), 20000) : null,
    duration_ms: kind === "audio" ? clampInt(c.req.header("X-Duration-Ms"), 24 * 3600_000) : null,
    original_name: name,
    sort_order: 0,
  };
  try {
    await db
      .prepare(
        `INSERT INTO post_media (id, uploader_user_id, kind, mime, size_bytes, width, height, duration_ms, original_name, storage_key, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11)`,
      )
      .bind(id, actor.userId, kind, mime, row.size_bytes, row.width, row.height, row.duration_ms, name, key, now)
      .run();
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    throw e;
  }
  return ok(c, mediaView(row), 201);
});

postMediaRoutes.delete("/community/media/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const m = await db.prepare(`SELECT id, uploader_user_id, status, storage_key FROM post_media WHERE id = ?1`).bind(c.req.param("id")).first<{ id: string; uploader_user_id: string; status: string; storage_key: string }>();
  if (!m || m.uploader_user_id !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (m.status !== "pending") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "已发出的帖子不能单独删除附件" });
  const removed = await db.prepare(`DELETE FROM post_media WHERE id = ?1 AND status = 'pending'`).bind(m.id).run();
  if (!removed.meta.changes) throw new AppError("INVALID_STATE_TRANSITION");
  await c.env.MEDIA_BUCKET.delete(m.storage_key).catch(() => undefined);
  return ok(c, { id: m.id, deleted: true });
});

postMediaRoutes.on(["GET", "HEAD"], "/community/media/:id", async (c) => {
  const id = c.req.param("id");
  if (!MEDIA_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const { actor } = await viewerAccess(c);
  const m = await c.env.DB.prepare(
    `SELECT m.id, m.uploader_user_id, m.status, m.storage_key, m.mime, m.size_bytes, c.publication_status, c.created_by, s.visibility AS series_visibility
       FROM post_media m LEFT JOIN contents c ON c.id = m.content_id LEFT JOIN series s ON s.id = c.primary_series_id WHERE m.id = ?1`,
  )
    .bind(id)
    .first<{ id: string; uploader_user_id: string; status: string; storage_key: string; mime: string; size_bytes: number; publication_status: string | null; created_by: string | null; series_visibility: string | null }>();
  if (!m) throw new AppError("RESOURCE_NOT_FOUND");
  const own = !!actor && actor.userId === m.uploader_user_id;
  const isPublic = m.status === "attached" && m.publication_status === "published" && (m.series_visibility === null || m.series_visibility === "visible");
  const moderator = !!actor?.staff && decide(actor, "community.moderate").allowed;
  if (!isPublic && !own && !(moderator && m.status === "attached")) throw new AppError("RESOURCE_NOT_FOUND");
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, m.storage_key, {
    size: m.size_bytes,
    mime: m.mime,
    etag: m.id,
    // 帖子被隐藏后要立即失效：不进共享缓存，浏览器缓存 10 分钟
    cacheControl: isPublic ? "private, max-age=600" : "private, no-store",
  });
});

/** 定时清理：超过 24 小时没有发帖的附件 */
export async function cleanupPendingPostMedia(env: Env, now: number): Promise<number> {
  const rows = await env.DB.prepare(`SELECT id, storage_key FROM post_media WHERE status = 'pending' AND created_at < ?1 LIMIT 200`).bind(now - PENDING_TTL).all<{ id: string; storage_key: string }>();
  if (!rows.results.length) return 0;
  await env.MEDIA_BUCKET.delete(rows.results.map((r) => r.storage_key));
  const r = await env.DB.prepare(`DELETE FROM post_media WHERE status = 'pending' AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.results.map((r) => r.id))).run();
  return r.meta.changes;
}
