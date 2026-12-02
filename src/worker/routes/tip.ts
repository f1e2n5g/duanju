import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, ok, runBatch } from "../lib/http";
import { hasRole } from "../auth/authz";
import { requireRecentAuth, requireStaff } from "../auth/session";
import { nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { serveR2Object } from "../media/range";
import { imageDimensions, sniffImage } from "../media/sniff";
import { invalidateSettingsCache, loadSettings, type SiteSettings, type TipQr } from "../services/settings";

/**
 * 打赏支持（站主 2026-11-27）：公众号二维码引导到公众号文章「赞赏」。
 * 二维码默认用内置图 /art/tip/qr-default.jpg；站主可在后台上传替换（存 MEDIA_BUCKET，元数据在 site_settings 'tip.qr'）。
 */
export const DEFAULT_TIP_QR = "/art/tip/qr-default.jpg";
const MAX_QR_BYTES = 2 * 1024 * 1024;

export function tipQrUrl(s: SiteSettings): string {
  const q = s["tip.qr"];
  return q ? `/api/v1/site/tip-qr?v=${q.v}` : DEFAULT_TIP_QR;
}

/** bootstrap 用：前台显示所需的全部打赏信息 */
export function tipBootstrap(s: SiteSettings) {
  return {
    enabled: s["tip.enabled"],
    account_name: s["tip.account_name"],
    message: s["tip.message"],
    article_url: s["tip.article_url"],
    show_watch: s["tip.enabled"] && s["tip.show_watch"],
    show_home: s["tip.enabled"] && s["tip.show_home"],
    show_me: s["tip.enabled"] && s["tip.show_me"],
    qr_url: tipQrUrl(s),
    qr_custom: !!s["tip.qr"],
  };
}

export const tipRoutes = new Hono<AppBindings>();

/** 访客可读：后台上传的二维码；没上传时转到内置默认图 */
tipRoutes.get("/site/tip-qr", async (c) => {
  const { values: s } = await loadSettings(c.env.DB);
  const q = s["tip.qr"];
  if (!q) return c.redirect(DEFAULT_TIP_QR, 302);
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, q.key, { size: q.size, mime: q.mime, etag: q.v, cacheControl: "public, max-age=300" });
});

function requireOwner(c: Parameters<typeof requireStaff>[0]) {
  const actor = requireStaff(c);
  if (!hasRole(actor, "owner")) throw new AppError("PERMISSION_DENIED");
  requireRecentAuth(actor);
  return actor;
}

async function writeQr(db: D1Database, value: TipQr | null, actorId: string, now: number) {
  return db
    .prepare(
      `INSERT INTO site_settings (key, value_json, version, updated_by, updated_at) VALUES ('tip.qr', ?1, 1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, version = site_settings.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(JSON.stringify(value), actorId, now);
}

/** 站主上传 / 替换二维码（PNG、JPG、WebP，≤2 MB，边长 120–2400） */
tipRoutes.put("/admin/tip/qr", async (c) => {
  const actor = requireOwner(c);
  const tooLarge = () => new AppError("FILE_TOO_LARGE", { max_bytes: MAX_QR_BYTES, user_message: "二维码图片不能超过 2 MB" });
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_QR_BYTES) throw tooLarge();
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
  if (buf.byteLength > MAX_QR_BYTES) throw tooLarge();
  const mime = sniffImage(buf);
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: "只支持 PNG、JPG、WebP 图片" });
  const dim = imageDimensions(buf, mime);
  if (!dim || dim.animated || dim.width < 120 || dim.height < 120 || dim.width > 2400 || dim.height > 2400) {
    throw new AppError("VALIDATION_FAILED", { reason: "bad_dimensions", user_message: "需要是静态图片，宽高在 120–2400 像素之间" });
  }
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const old = s["tip.qr"];
  const v = newId("q").slice(2, 14);
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const qr: TipQr = { key: `site/tip-qr-${v}.${ext}`, mime, size: buf.byteLength, v };
  await c.env.MEDIA_BUCKET.put(qr.key, buf, { httpMetadata: { contentType: mime } });
  const now = nowMs();
  try {
    await runBatch(db, [
      await writeQr(db, qr, actor.userId, now),
      auditStmt(db, { actor, action: "settings.tip_qr_uploaded", targetType: "site_setting", targetId: "tip.qr", before: { value: old ?? null }, after: { value: qr }, requestId: c.get("requestId"), at: now }),
    ]);
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete(qr.key).catch(() => undefined);
    throw e;
  }
  if (old) await c.env.MEDIA_BUCKET.delete(old.key).catch(() => undefined);
  invalidateSettingsCache();
  return ok(c, { qr_url: `/api/v1/site/tip-qr?v=${v}`, qr_custom: true });
});

/** 恢复内置默认二维码 */
tipRoutes.delete("/admin/tip/qr", async (c) => {
  const actor = requireOwner(c);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const old = s["tip.qr"];
  if (!old) return ok(c, { qr_url: DEFAULT_TIP_QR, qr_custom: false });
  const now = nowMs();
  await runBatch(db, [
    await writeQr(db, null, actor.userId, now),
    auditStmt(db, { actor, action: "settings.tip_qr_reset", targetType: "site_setting", targetId: "tip.qr", before: { value: old }, after: { value: null }, requestId: c.get("requestId"), at: now }),
  ]);
  await c.env.MEDIA_BUCKET.delete(old.key).catch(() => undefined);
  invalidateSettingsCache();
  return ok(c, { qr_url: DEFAULT_TIP_QR, qr_custom: false });
});
