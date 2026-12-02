import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { dailyRateLimit } from "../lib/rate-limit";
import { loadSettings } from "../services/settings";
import { serveR2Object } from "../media/range";
import { imageDimensions, sniffImage } from "../media/sniff";
import {
  AVATAR_DAILY_UPLOADS,
  AVATAR_MAX_BYTES,
  AVATAR_MAX_EDGE,
  AVATAR_MIN_EDGE,
  AVATAR_TEMPLATES,
  UPLOAD_AVATAR_ID,
  avatarUrl,
  isTemplateKey,
  templateUrl,
} from "../../shared/avatars";

/**
 * 会员头像
 *   GET    /me/avatar                 当前头像、可选模板、能否上传
 *   PUT    /me/avatar/image           上传裁剪好的头像（原始二进制，PNG / JPEG / WebP 正方形）
 *   PUT    /me/avatar                 选用模板 { template }
 *   DELETE /me/avatar                 恢复默认（昵称首字）
 *   GET    /avatars/:id               公开读取上传的头像
 *   POST   /admin/users/:id/avatar/reset   工作人员重置违规头像（写审计、通知会员）
 * 同一会员只保留当前使用的那张上传图，换头像时旧图立即删除。
 */
export const avatarRoutes = new Hono<AppBindings>();

/** 删除会员上传过的头像（keepId 以外），返回删除数 */
export async function purgeUserAvatars(db: D1Database, bucket: R2Bucket, userId: string, keepId: string | null): Promise<number> {
  const rows = await db.prepare(`SELECT id, storage_key FROM member_avatars WHERE user_id = ?1 AND id != ?2`).bind(userId, keepId ?? "").all<{ id: string; storage_key: string }>();
  if (!rows.results.length) return 0;
  await bucket.delete(rows.results.map((r) => r.storage_key)).catch(() => undefined);
  await db.prepare(`DELETE FROM member_avatars WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.results.map((r) => r.id))).run();
  return rows.results.length;
}

async function setAvatar(db: D1Database, identityId: string, userId: string, assetId: string | null, now: number) {
  const r = await db.prepare(`UPDATE public_identities SET avatar_asset_id = ?2, updated_at = ?3 WHERE id = ?1 AND owner_user_id = ?4`).bind(identityId, assetId, now, userId).run();
  if (r.meta.changes !== 1) throw new AppError("RESOURCE_NOT_FOUND");
}

avatarRoutes.get("/me/avatar", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const [{ values: s }, row] = await Promise.all([
    loadSettings(db),
    db.prepare(`SELECT avatar_asset_id FROM public_identities WHERE id = ?1`).bind(actor.identityId).first<{ avatar_asset_id: string | null }>(),
  ]);
  const assetId = row?.avatar_asset_id ?? null;
  return ok(c, {
    asset_id: assetId,
    url: avatarUrl(assetId),
    kind: !assetId ? "default" : assetId.startsWith("tpl:") ? "template" : "upload",
    upload_enabled: s["profile.avatar_upload_enabled"] || !!actor.staff,
    templates: AVATAR_TEMPLATES.map((t) => ({ ...t, url: templateUrl(t.key) })),
    limits: { max_bytes: AVATAR_MAX_BYTES, min_edge: AVATAR_MIN_EDGE, max_edge: AVATAR_MAX_EDGE, daily_uploads: AVATAR_DAILY_UPLOADS },
  });
});

avatarRoutes.put("/me/avatar/image", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  if (!actor.identityId) throw new AppError("RESOURCE_NOT_FOUND");
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account", user_message: "演示账号不能上传头像" });
  const { values: s } = await loadSettings(db);
  if (!s["profile.avatar_upload_enabled"] && !actor.staff) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "avatar_upload_disabled", user_message: "暂未开放上传头像，可以先选用表情模板" });
  const now = nowMs();
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > now) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: "你已被禁言，禁言期间不能上传头像（可以选用表情模板）" });

  const declared = Number(c.req.header("Content-Length") ?? "0");
  const tooLarge = () => new AppError("FILE_TOO_LARGE", { max_bytes: AVATAR_MAX_BYTES, user_message: "头像图片不能超过 300 KB" });
  if (declared > AVATAR_MAX_BYTES) throw tooLarge();
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
  if (buf.byteLength > AVATAR_MAX_BYTES) throw tooLarge();
  const mime = sniffImage(buf);
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: "头像只支持 PNG、JPG、WebP 图片" });
  }
  const dim = imageDimensions(buf, mime);
  if (!dim || dim.animated || dim.width !== dim.height || dim.width < AVATAR_MIN_EDGE || dim.width > AVATAR_MAX_EDGE) {
    throw new AppError("VALIDATION_FAILED", { reason: "bad_dimensions", user_message: `头像需要是 ${AVATAR_MIN_EDGE}–${AVATAR_MAX_EDGE} 像素的正方形静态图，请用裁剪框重新裁剪` });
  }
  if (!actor.staff) {
    await dailyRateLimit(db, `avatar:user:${actor.userId}`, AVATAR_DAILY_UPLOADS, { reason: "avatar_daily_limit", user_message: `每天最多上传 ${AVATAR_DAILY_UPLOADS} 次头像，明天再来吧` });
  }

  const id = newId("av");
  const key = `avatars/${actor.userId}/${id}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: mime } });
  try {
    await runBatch(db, [
      db.prepare(`INSERT INTO member_avatars (id, user_id, storage_key, mime, size_bytes, width, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(id, actor.userId, key, mime, buf.byteLength, dim.width, now),
      db.prepare(`UPDATE public_identities SET avatar_asset_id = ?2, updated_at = ?3 WHERE id = ?1 AND owner_user_id = ?4`).bind(actor.identityId, id, now, actor.userId),
    ]);
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    throw e;
  }
  await purgeUserAvatars(db, c.env.MEDIA_BUCKET, actor.userId, id);
  return ok(c, { asset_id: id, url: avatarUrl(id), kind: "upload" }, 201);
});

const TemplateBody = z.object({ template: z.string().min(1).max(60) }).strict();
avatarRoutes.put("/me/avatar", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, TemplateBody);
  if (!actor.identityId) throw new AppError("RESOURCE_NOT_FOUND");
  if (!isTemplateKey(body.template)) throw new AppError("VALIDATION_FAILED", [{ path: "template", message: "没有这个头像模板", code: "invalid" }]);
  const assetId = `tpl:${body.template}`;
  await setAvatar(c.env.DB, actor.identityId, actor.userId, assetId, nowMs());
  await purgeUserAvatars(c.env.DB, c.env.MEDIA_BUCKET, actor.userId, null);
  return ok(c, { asset_id: assetId, url: avatarUrl(assetId), kind: "template" });
});

avatarRoutes.delete("/me/avatar", async (c) => {
  const actor = requireUser(c);
  if (!actor.identityId) throw new AppError("RESOURCE_NOT_FOUND");
  await setAvatar(c.env.DB, actor.identityId, actor.userId, null, nowMs());
  await purgeUserAvatars(c.env.DB, c.env.MEDIA_BUCKET, actor.userId, null);
  return ok(c, { asset_id: null, url: null, kind: "default" });
});

avatarRoutes.on(["GET", "HEAD"], "/avatars/:id", async (c) => {
  const id = c.req.param("id");
  if (!UPLOAD_AVATAR_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  // 只提供正在使用中的头像：被重置或更换后立即失效
  const m = await c.env.DB.prepare(
    `SELECT a.storage_key, a.mime, a.size_bytes FROM member_avatars a
       JOIN public_identities pi ON pi.owner_user_id = a.user_id AND pi.avatar_asset_id = a.id
       JOIN users u ON u.id = a.user_id AND u.status != 'deleted'
      WHERE a.id = ?1`,
  )
    .bind(id)
    .first<{ storage_key: string; mime: string; size_bytes: number }>();
  if (!m) throw new AppError("RESOURCE_NOT_FOUND");
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, m.storage_key, {
    size: m.size_bytes,
    mime: m.mime,
    etag: id,
    // 每张上传图的 ID 都不同，内容不会变；被重置时最多 1 小时后从浏览器缓存消失
    cacheControl: "public, max-age=3600",
  });
});

const ResetBody = z.object({ reason: z.string().trim().min(1, "请填写原因").max(200) }).strict();
avatarRoutes.post("/admin/users/:id/avatar/reset", async (c) => {
  const actor = requireStaff(c);
  const canModerate = decide(actor, "community.moderate");
  const canSuspend = decide(actor, "user.suspend");
  const allowed = (canModerate.allowed && (canModerate.mode === "all" || canModerate.mode === "addon")) || (canSuspend.allowed && canSuspend.mode === "all");
  if (!allowed) throw new AppError("PERMISSION_DENIED", { reason: "missing_permission", permission: "community.moderate" });
  const body = await parseJson(c, ResetBody);
  const db = c.env.DB;
  const userId = c.req.param("id");
  const pi = await db.prepare(`SELECT id, avatar_asset_id FROM public_identities WHERE owner_user_id = ?1 AND kind = 'personal'`).bind(userId).first<{ id: string; avatar_asset_id: string | null }>();
  if (!pi) throw new AppError("RESOURCE_NOT_FOUND");
  if (!pi.avatar_asset_id) return ok(c, { user_id: userId, changed: false });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE public_identities SET avatar_asset_id = NULL, updated_at = ?2 WHERE id = ?1`).bind(pi.id, now),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你的头像已被重置', ?3, '/settings/account', ?4, ?5)`)
      .bind(newId("ntf"), userId, `原因：${body.reason}。你可以重新选择表情模板或上传新头像。`, `avatar_reset:${now}`, now),
    auditStmt(db, { actor, action: "user.avatar_reset", targetType: "user", targetId: userId, before: { avatar: pi.avatar_asset_id }, after: { avatar: null }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ]);
  await purgeUserAvatars(db, c.env.MEDIA_BUCKET, userId, null);
  return ok(c, { user_id: userId, changed: true });
});
