import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, ok } from "../lib/http";
import { viaTrustedProxy } from "../lib/client-info";

/**
 * 香港入口（内地观众）预缓存用的内部接口：只接受带正确共享密钥（PROXY_SHARED_SECRET）的香港转发服务器。
 * - GET /objects：已上线官方影片的全部分片（对象键、大小、SHA-256），香港据此下载到本机。
 * - GET /object?key=…：下载单个分片；只允许上面清单里的对象，不能读 R2 里的其他文件。
 * 分片本身是 AES-128 加密的，密钥仍由 Worker 按播放会话下发；观众取分片前，香港还会逐次向 Worker 校验会话。
 */
export const proxyInternalRoutes = new Hono<AppBindings>();

const ONLINE_OFFICIAL_SEGMENTS = `
  FROM contents c
  JOIN content_revisions r ON r.id = c.published_revision_id
  JOIN media_resources mr ON mr.media_version_id = r.media_version_id
  WHERE c.origin = 'official' AND c.kind IN ('official_episode','official_extra') AND c.publication_status = 'published'
    AND mr.resource_type = 'segment' AND mr.uploaded_at IS NOT NULL`;

proxyInternalRoutes.use("*", async (c, next) => {
  if (!viaTrustedProxy(c)) throw new AppError("PERMISSION_DENIED");
  await next();
});

proxyInternalRoutes.get("/objects", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT DISTINCT mr.storage_key AS key, mr.size_bytes AS size, mr.sha256 ${ONLINE_OFFICIAL_SEGMENTS} ORDER BY mr.storage_key`).all<{
    key: string;
    size: number;
    sha256: string;
  }>();
  return ok(c, { objects: rows.results });
});

proxyInternalRoutes.get("/object", async (c) => {
  const key = c.req.query("key") ?? "";
  if (!/^[A-Za-z0-9_\-/.]+$/.test(key) || key.includes("..")) throw new AppError("RESOURCE_NOT_FOUND");
  const row = await c.env.DB.prepare(`SELECT mr.mime, mr.size_bytes, mr.sha256 ${ONLINE_OFFICIAL_SEGMENTS} AND mr.storage_key = ?1 LIMIT 1`)
    .bind(key)
    .first<{ mime: string; size_bytes: number; sha256: string }>();
  if (!row) throw new AppError("RESOURCE_NOT_FOUND");
  const obj = await c.env.MEDIA_BUCKET.get(key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  return new Response(obj.body, {
    headers: { "Content-Type": row.mime, "Content-Length": String(row.size_bytes), "X-Sha256": row.sha256, "Cache-Control": "no-store" },
  });
});
