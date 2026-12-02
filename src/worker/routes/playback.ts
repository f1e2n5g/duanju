import { Hono, type Context } from "hono";
import type { Actor, AppBindings } from "../env";
import { AppError, guardChanged, ok, parseJson, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { PlaybackCreate, ProgressPut } from "../../shared/schemas";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { MAX_SESSIONS_PER_USER, MEDIA_TOKEN_TTL_MS, TOKEN_REFRESH_MS, issuePlaybackCookie, resolveProtection, type EffectiveProtection } from "../media/playback";
import { serveBuffer, serveR2Object } from "../media/range";
import { reorderMasterForStartup } from "../media/hls";
import { verifyPlaybackCookie } from "../media/playback";
import { getCookie, setCookie } from "hono/cookie";
import { viewerAccess } from "../services/settings";
import { randomToken } from "../lib/crypto";
import { ipPrefix } from "../lib/rate-limit";
import { recordEventStmts } from "../services/stats";
import { sha256Hex } from "../lib/crypto";
import { clientIp, viaTrustedProxy } from "../lib/client-info";
import { liveForContent } from "../services/live";

/** 匿名访客标识（仅用于限制并发会话与续签归属；不含个人信息） */
export function anonKey(c: Context<AppBindings>, create: boolean): string | null {
  const name = c.env.PUBLIC_SITE_ORIGIN.startsWith("https://") ? "__Host-wkkw_anon" : "wkkw_anon";
  let v = getCookie(c, name) ?? null;
  if (v && !/^[A-Za-z0-9_-]{20,64}$/.test(v)) v = null;
  if (!v && create) {
    v = randomToken(24);
    setCookie(c, name, v, { httpOnly: true, secure: c.env.PUBLIC_SITE_ORIGIN.startsWith("https://"), sameSite: "Lax", path: "/", maxAge: 365 * 24 * 3600 });
  }
  return v;
}

export const playbackRoutes = new Hono<AppBindings>();
export const adminPreviewRoutes = new Hono<AppBindings>();
export const mediaRoutes = new Hono<AppBindings>();
export const progressRoutes = new Hono<AppBindings>();

interface Playable {
  content_id: string;
  revision_id: string;
  media_version_id: string;
  access_mode: string;
  publication_status: string;
  series_visibility: string | null;
  protection_override: string | null;
  processing_status: string;
  protection_asset_status: string;
  master_path: string;
}

async function loadPublishedPlayable(db: D1Database, contentId: string): Promise<Playable | null> {
  return db
    .prepare(
      `SELECT c.id AS content_id, r.id AS revision_id, r.media_version_id, r.access_mode, c.publication_status,
              s.visibility AS series_visibility, s.protection_override, v.processing_status, v.protection_asset_status, v.master_path
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       LEFT JOIN series s ON s.id = c.primary_series_id
       LEFT JOIN media_versions v ON v.id = r.media_version_id
       WHERE c.id = ?1`,
    )
    .bind(contentId)
    .first<Playable>();
}

/** 观众播放资格：权威状态（发布、可见、处理完成、访问规则） */
function assertWatchable(p: Playable | null, actor: Actor | null): asserts p is Playable {
  if (!p || p.publication_status !== "published" || p.series_visibility === "hidden") throw new AppError("RESOURCE_NOT_FOUND");
  if (!p.media_version_id || p.processing_status !== "ready") throw new AppError("MEDIA_NOT_READY");
  // 会员权益尚未接入：member 内容一律需要权益
  if (p.access_mode === "member") throw new AppError("ENTITLEMENT_REQUIRED");
  // 仅 public 内容允许匿名观看
  if (p.access_mode !== "public" && !actor) throw new AppError("AUTH_REQUIRED");
}

async function createSession(
  c: Context<AppBindings>,
  actor: Actor | null,
  p: { content_id: string; revision_id: string; media_version_id: string; master_path: string },
  purpose: "watch" | "review_preview",
  protection: EffectiveProtection,
) {
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("ps");
  const exp = now + MEDIA_TOKEN_TTL_MS;
  const anon = actor ? null : anonKey(c, true);
  const ownerCol = actor ? "user_id" : "anon_key";
  const ownerVal = actor ? actor.userId : anon;
  // 每人同时有效会话数：超出时撤销最早的会话（其旧令牌最迟 60 秒失效）
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO playback_sessions (id, user_id, anon_key, content_id, revision_id, media_version_id, purpose, policy_version, protection_mode, watermark_code, current_expires_at, created_at, updated_at)
         VALUES (?1, ?2, ?12, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`,
      )
      .bind(id, actor?.userId ?? null, p.content_id, p.revision_id, p.media_version_id, purpose, protection.policy_version, protection.mode, protection.watermark_label, exp, now, anon),
    db
      .prepare(
        `UPDATE playback_sessions SET revoked_at = ?2, revoke_reason = 'session_limit', updated_at = ?2
         WHERE ${ownerCol} = ?1 AND revoked_at IS NULL AND id NOT IN (SELECT id FROM playback_sessions WHERE ${ownerCol} = ?1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT ?3)`,
      )
      .bind(ownerVal, now, MAX_SESSIONS_PER_USER + 1),
    ...(purpose === "watch" ? recordEventStmts(db, p.content_id, "view", actor ? `u:${actor.userId}` : `a:${await sha256Hex(anon ?? "")}`, now) : []),
  ]);
  const token = await issuePlaybackCookie(c, id, p.media_version_id, exp);
  return {
    playback_session_id: id,
    content_id: p.content_id,
    revision_id: p.revision_id,
    media_version_id: p.media_version_id,
    purpose,
    delivery: {
      transport: "hls",
      manifest_path: `/media/sessions/${id}/r/${p.master_path}`,
      // 被浏览器接管到自家播放器（不带 Cookie）时使用：令牌放在网址里，子清单与分片地址由服务器逐级带上
      manifest_url_tokenized: `/media/sessions/${id}/r/${p.master_path}?pt=${encodeURIComponent(token)}`,
      authorization_transport: "signed_cookie",
      expires_at: iso(exp),
      refresh_after_ms: TOKEN_REFRESH_MS,
    },
    effective_protection: protection,
    // 即时观看人数（含自己）：前台显示“N 人正在看”
    live: purpose === "watch" ? await liveForContent(db, p.content_id, now).catch(() => null) : null,
  };
}

// ── 观众播放会话 ───────────────────────────────────────────────
playbackRoutes.post("/sessions", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const body = await parseJson(c, PlaybackCreate);
  // 两次数据库往返并行（跨境节点到数据库的往返较慢）；限流失败时整体仍按限流错误返回
  // 匿名访客优先按访客 Cookie 限流（共用出口 IP 的大量内地用户互不影响）；没有 Cookie 时才按 IP 网段
  const anon = actor ? null : anonKey(c, false);
  const bucket = actor ? [`pb:${actor.userId}`, 200] as const : anon ? [`pb-anon:c:${anon}`, 200] as const : [`pb-anon:ip:${ipPrefix(clientIp(c))}`, 1500] as const;
  const [, , p] = await Promise.all([
    rateLimit(db, bucket[0], bucket[1], 10 * 60_000),
    // Cookie 可被伪造：同一网段仍有总上限
    anon ? rateLimit(db, `pb-anon:ip:${ipPrefix(clientIp(c))}`, 3000, 10 * 60_000) : Promise.resolve(),
    loadPublishedPlayable(db, body.content_id),
  ]);
  assertWatchable(p, actor);
  const protection = resolveProtection(c.env, p.protection_override, p.protection_asset_status === "ready");
  return ok(c, await createSession(c, actor, p, "watch", protection), 201);
});

playbackRoutes.post("/sessions/:id/refresh", async (c) => {
  const actor = c.get("actor");
  const db = c.env.DB;
  const s = await db
    .prepare(`SELECT id, user_id, anon_key, content_id, revision_id, media_version_id, purpose, revoked_at FROM playback_sessions WHERE id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; user_id: string | null; anon_key: string | null; content_id: string; revision_id: string; media_version_id: string; purpose: string; revoked_at: number | null }>();
  const ownsIt = s && (s.user_id ? s.user_id === actor?.userId : s.anon_key !== null && s.anon_key === anonKey(c, false));
  if (!s || !ownsIt) throw new AppError("RESOURCE_NOT_FOUND");
  if (s.revoked_at) throw new AppError("INVALID_STATE_TRANSITION", { reason: "session_revoked" });
  // 续签重新核验权威状态：下架、撤权、公开访问关闭、权益变化立即拒绝
  if (s.purpose === "watch") {
    if (!s.user_id) await viewerAccess(c);
    const p = await loadPublishedPlayable(db, s.content_id);
    assertWatchable(p, s.user_id ? actor : null);
    resolveProtection(c.env, p.protection_override, p.protection_asset_status === "ready");
  } else {
    const series = await db.prepare(`SELECT c.primary_series_id, c.kind, r.review_status FROM contents c JOIN content_revisions r ON r.content_id = c.id WHERE c.id = ?1 AND r.id = ?2`).bind(s.content_id, s.revision_id).first<{ kind: string; review_status: string; primary_series_id: string | null }>();
    const fanPreview = series?.kind === "fan_work" && decide(actor, "fanwork.review_pending").allowed;
    if (!actor?.staff || !(fanPreview || decide(actor, "content.preview", series?.primary_series_id ?? undefined).allowed)) throw new AppError("PERMISSION_DENIED");
  }
  const now = nowMs();
  const exp = now + MEDIA_TOKEN_TTL_MS;
  await runBatch(db, [
    db.prepare(`UPDATE playback_sessions SET current_expires_at = ?2, refresh_count = refresh_count + 1, updated_at = ?3 WHERE id = ?1 AND revoked_at IS NULL`).bind(s.id, exp, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  await issuePlaybackCookie(c, s.id, s.media_version_id, exp);
  const live = s.purpose === "watch" ? await liveForContent(db, s.content_id, now).catch(() => null) : null;
  return ok(c, { playback_session_id: s.id, expires_at: iso(exp), refresh_after_ms: TOKEN_REFRESH_MS, live });
});

playbackRoutes.delete("/sessions/:id", async (c) => {
  const actor = c.get("actor");
  const now = nowMs();
  const anon = anonKey(c, false);
  const r = await c.env.DB.prepare(
    `UPDATE playback_sessions SET revoked_at = ?4, revoke_reason = 'client_closed', updated_at = ?4
     WHERE id = ?1 AND revoked_at IS NULL AND ((user_id IS NOT NULL AND user_id = ?2) OR (user_id IS NULL AND anon_key = ?3))`,
  )
    .bind(c.req.param("id"), actor?.userId ?? "", anon ?? "", now)
    .run();
  return ok(c, { playback_session_id: c.req.param("id"), revoked: true, changed: r.meta.changes === 1 });
});

// ── 后台审核预览（未发布版本，明确 review 用途） ──────────────────
adminPreviewRoutes.post("/revisions/:id/preview-sessions", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const r = await db
    .prepare(
      `SELECT r.id AS revision_id, r.content_id, r.media_version_id, c.kind, r.review_status, c.primary_series_id, v.processing_status, v.master_path
       FROM content_revisions r JOIN contents c ON c.id = r.content_id LEFT JOIN media_versions v ON v.id = r.media_version_id WHERE r.id = ?1`,
    )
    .bind(c.req.param("id"))
    .first<{ kind: string; review_status: string; revision_id: string; content_id: string; media_version_id: string | null; primary_series_id: string | null; processing_status: string | null; master_path: string }>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  const d = decide(actor, "content.preview", r.primary_series_id ?? undefined);
  const fanPreview = r.kind === "fan_work" && decide(actor, "fanwork.review_pending").allowed;
  if (!d.allowed && !fanPreview) throw new AppError("PERMISSION_DENIED");
  if (!r.media_version_id || r.processing_status !== "ready") throw new AppError("MEDIA_NOT_READY");
  const protection = resolveProtection(c.env, "off", false);
  return ok(c, await createSession(c, actor, { content_id: r.content_id, revision_id: r.revision_id, media_version_id: r.media_version_id, master_path: r.master_path }, "review_preview", protection), 201);
});

// 后台预览任意已就绪的媒体版本（上传处理后尚未挂到版本时用于检查）
adminPreviewRoutes.post("/media-versions/:id/preview-sessions", async (c) => {
  const actor = requireStaff(c);
  const db = c.env.DB;
  const v = await db
    .prepare(
      `SELECT v.id, v.processing_status, v.master_path, a.content_id, a.series_id,
              (SELECT id FROM content_revisions WHERE content_id = a.content_id ORDER BY revision_no DESC LIMIT 1) AS revision_id
       FROM media_versions v JOIN media_assets a ON a.id = v.asset_id WHERE v.id = ?1`,
    )
    .bind(c.req.param("id"))
    .first<{ id: string; processing_status: string; master_path: string; content_id: string; series_id: string | null; revision_id: string }>();
  if (!v) throw new AppError("RESOURCE_NOT_FOUND");
  if (!decide(actor, "content.preview", v.series_id ?? undefined).allowed) throw new AppError("PERMISSION_DENIED");
  if (v.processing_status !== "ready") throw new AppError("MEDIA_NOT_READY");
  const protection = resolveProtection(c.env, "off", false);
  return ok(c, await createSession(c, actor, { content_id: v.content_id, revision_id: v.revision_id, media_version_id: v.id, master_path: v.master_path }, "review_preview", protection), 201);
});

// ── 媒体字节：/media/sessions/{sessionId}/r/{relative_path} ─────────
mediaRoutes.on(["GET", "HEAD"], "/sessions/:sid/r/*", async (c) => {
  const sid = c.req.param("sid");
  // 只接受本站页面发起的请求：其他网站嵌入或跨站抓取一律拒绝
  const site = c.req.header("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") throw new AppError("PERMISSION_DENIED", { reason: "cross_site" });
  // 直接在地址栏/新标签打开媒体地址（下载功能常这样取文件）一律拒绝；播放器请求不会是 navigate/document
  if (c.req.header("Sec-Fetch-Mode") === "navigate" || c.req.header("Sec-Fetch-Dest") === "document") throw new AppError("PERMISSION_DENIED", { reason: "direct_open" });
  // 常见下载器与抓取工具
  if (DOWNLOADER_UA.test(c.req.header("User-Agent") ?? "")) throw new AppError("PERMISSION_DENIED", { reason: "downloader" });
  const mvid = await verifyPlaybackCookie(c, sid);
  const rel = decodeURIComponent(c.req.path.slice(`/media/sessions/${sid}/r/`.length));
  if (!rel || rel.includes("..")) throw new AppError("RESOURCE_NOT_FOUND");
  // 香港入口：转发服务器先问“这位观众能不能取这个分片”（上面的会话 / 防下载检查照常执行），
  // 通过后由香港本机缓存直接给分片。只回答分片；查不到或不是分片时回 204 但不带对象键，香港会改走原线路。
  if (c.req.header("X-WKKW-Auth-Only") === "1" && viaTrustedProxy(c)) {
    const r = await c.env.DB.prepare(`SELECT storage_key, resource_type FROM media_resources WHERE media_version_id = ?1 AND relative_path = ?2 AND uploaded_at IS NOT NULL`)
      .bind(mvid, rel)
      .first<{ storage_key: string; resource_type: string }>();
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (r?.resource_type === "segment" && /^[A-Za-z0-9_\-/.]+$/.test(r.storage_key) && !r.storage_key.includes("..")) headers["X-Media-Object"] = r.storage_key;
    return new Response(null, { status: 204, headers });
  }
  const qtok = c.req.query("pt");
  // 令牌在网址里时：清单里每个子地址都带上同一个 pt，接管播放器取子清单、分片和密钥才能通过
  const tokenize = (buf: ArrayBuffer, type: string): ArrayBuffer => {
    if (!qtok || !type.endsWith("playlist")) return buf;
    const q = `pt=${encodeURIComponent(qtok)}`;
    const add = (u: string) => (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `${u}${u.includes("?") ? "&" : "?"}${q}`);
    const out = new TextDecoder().decode(buf).split(/\r?\n/).map((l) => {
      const s = l.trim();
      if (!s) return l;
      if (s.startsWith("#")) return l.replace(/URI="([^"]*)"/g, (_m, u: string) => `URI="${add(u)}"`);
      return add(s);
    }).join("\n");
    return new TextEncoder().encode(out).buffer as ArrayBuffer;
  };
  const finish = (resp: Response, edge: string) => {
    resp.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    resp.headers.set("Content-Disposition", "inline");
    resp.headers.set("X-Edge-Cache", edge);
    resp.headers.set("X-Delivery", "origin");
    return resp;
  };
  const browserCache = (type: string) => (type.endsWith("playlist") || type === "key" ? "no-store" : "private, max-age=3600");

  // 边缘缓存（规格：媒体版本不可变）：授权仍按会话 Cookie 逐次校验，命中时不再访问 D1 与 R2。
  // 缓存键只在 Worker 内部使用（run_worker_first），外部请求无法直接读到缓存条目；浏览器侧仍按原策略不缓存清单与密钥。
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${new URL(c.req.url).origin}/__edge/media/${mvid}/${encodeURIComponent(rel)}`);
  const hit = cache ? await cache.match(cacheKey).catch(() => undefined) : undefined;
  if (hit) {
    const type = hit.headers.get("X-Resource-Type") ?? "segment";
    const buf = await hit.arrayBuffer();
    const mime = hit.headers.get("Content-Type") ?? "application/octet-stream";
    const out = tokenize(buf, type);
    return finish(await serveBuffer(c.req.raw, out, { mime, etag: out === buf ? hit.headers.get("X-Etag") ?? "" : "", cacheControl: browserCache(type) }), "HIT");
  }

  // 只能读取该会话绑定媒体版本内已登记的资源；不拼接任意 R2 key
  const res = await c.env.DB.prepare(`SELECT storage_key, mime, size_bytes, sha256, resource_type FROM media_resources WHERE media_version_id = ?1 AND relative_path = ?2 AND uploaded_at IS NOT NULL`)
    .bind(mvid, rel)
    .first<{ storage_key: string; mime: string; size_bytes: number; sha256: string; resource_type: string }>();
  if (!res) throw new AppError("RESOURCE_NOT_FOUND");
  const opts = { size: res.size_bytes, mime: res.mime, etag: res.sha256, cacheControl: browserCache(res.resource_type) };
  // 不超过 EDGE_CACHE_MAX_BYTES 的对象整个读出并写入边缘缓存；更大的对象（或 HEAD）直接按范围读 R2
  if (c.req.method === "HEAD" || res.size_bytes > EDGE_CACHE_MAX_BYTES || (!cache && res.resource_type !== "variant_playlist" && !(qtok && res.resource_type.endsWith("playlist")))) {
    return finish(await serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, res.storage_key, opts), "BYPASS");
  }
  const obj = await c.env.MEDIA_BUCKET.get(res.storage_key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  let buf = await obj.arrayBuffer();
  if (res.resource_type === "master_playlist") {
    buf = new TextEncoder().encode(reorderMasterForStartup(new TextDecoder().decode(buf))).buffer as ArrayBuffer;
    opts.size = buf.byteLength;
  }
  if (cache) {
    const put = cache
      .put(
        cacheKey,
        new Response(buf, {
          headers: { "Content-Type": res.mime, "X-Etag": res.sha256, "X-Resource-Type": res.resource_type, "Cache-Control": `public, max-age=${EDGE_CACHE_TTL_S}` },
        }),
      )
      .catch(() => undefined);
    try {
      c.executionCtx.waitUntil(put);
    } catch {
      await put;
    }
  }
  const out = tokenize(buf, res.resource_type);
  return finish(await serveBuffer(c.req.raw, out, out === buf ? opts : { ...opts, size: out.byteLength, etag: "" }), "MISS");
});

const DOWNLOADER_UA = /AndroidDownloadManager|Dalvik\/|okhttp|aria2|curl\/|Wget|ffmpeg|Lavf\/|libmpv|VLC\/|yt-dlp|youtube-dl|python-requests|python-urllib|Go-http-client|Java\/|N_m3u8DL|\bIDM\b|\bADM\/|\b1DM\b|M3U8Downloader/i;
const EDGE_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const EDGE_CACHE_TTL_S = 30 * 24 * 3600;

// ── 观看进度 ───────────────────────────────────────────────────
progressRoutes.put("/progress/:contentId", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, ProgressPut);
  const contentId = c.req.param("contentId");
  const s = await db
    .prepare(`SELECT ps.id, ps.created_at, ps.media_version_id, ps.purpose, v.duration_ms FROM playback_sessions ps JOIN media_versions v ON v.id = ps.media_version_id WHERE ps.id = ?1 AND ps.user_id = ?2 AND ps.content_id = ?3`)
    .bind(body.playback_session_id, actor.userId, contentId)
    .first<{ id: string; created_at: number; media_version_id: string; purpose: string; duration_ms: number }>();
  if (!s || s.purpose !== "watch") throw new AppError("RESOURCE_NOT_FOUND");
  const position = Math.min(body.position_ms, s.duration_ms);
  const now = nowMs();
  const prev = await db.prepare(`SELECT playback_session_id, sequence, position_ms, updated_at FROM watch_progress WHERE user_id = ?1 AND content_id = ?2`).bind(actor.userId, contentId).first<{ playback_session_id: string; sequence: number; position_ms: number; updated_at: number }>();
  // 同一会话内按序号丢弃过期请求；较早创建的会话不能覆盖较新会话写入的进度
  const r = await db
    .prepare(
      `INSERT INTO watch_progress (user_id, content_id, media_version_id, position_ms, duration_ms, playback_session_id, session_created_at, sequence, version, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)
       ON CONFLICT (user_id, content_id) DO UPDATE SET
         media_version_id = excluded.media_version_id, position_ms = excluded.position_ms, duration_ms = excluded.duration_ms,
         playback_session_id = excluded.playback_session_id, session_created_at = excluded.session_created_at,
         sequence = excluded.sequence, version = watch_progress.version + 1, updated_at = excluded.updated_at
       WHERE (watch_progress.playback_session_id = excluded.playback_session_id AND excluded.sequence > watch_progress.sequence)
          OR (watch_progress.playback_session_id != excluded.playback_session_id AND excluded.session_created_at >= watch_progress.session_created_at)`,
    )
    .bind(actor.userId, contentId, s.media_version_id, position, s.duration_ms, s.id, s.created_at, body.sequence, now)
    .run();
  const accepted = r.meta.changes === 1;
  if (accepted) {
    // 观看时长（投稿门槛用）：同一会话内，取进度增量与服务器实际经过时间的较小者，单次最多 40 秒（前端 30 秒提交一次）
    let creditMs = 0;
    if (prev && prev.playback_session_id === s.id && body.sequence > prev.sequence) {
      creditMs = Math.max(0, Math.min(position - prev.position_ms, now - prev.updated_at + 2000, 40_000));
    }
    const completed = position >= Math.min(s.duration_ms * 0.9, s.duration_ms - 5000);
    const stmts: D1PreparedStatement[] = [db.prepare(`INSERT OR IGNORE INTO watch_stats (user_id, watch_seconds, completed_count, updated_at) VALUES (?1, 0, 0, ?2)`).bind(actor.userId, now)];
    if (creditMs >= 1000) {
      stmts.push(db.prepare(`UPDATE watch_stats SET watch_seconds = watch_seconds + ?2, updated_at = ?3 WHERE user_id = ?1`).bind(actor.userId, Math.floor(creditMs / 1000), now));
      // 作品数据：按内容、按北京时间日期累计观看时长
      stmts.push(
        db
          .prepare(`INSERT INTO content_watch_daily (content_id, business_date, watch_seconds) VALUES (?1, ?2, ?3) ON CONFLICT (content_id, business_date) DO UPDATE SET watch_seconds = watch_seconds + excluded.watch_seconds`)
          .bind(contentId, businessDate(now), Math.floor(creditMs / 1000)),
      );
    }
    if (completed) {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO watch_completions (user_id, content_id, completed_at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM contents WHERE id = ?2 AND kind = 'official_episode')`).bind(actor.userId, contentId, now),
        db.prepare(`UPDATE watch_stats SET completed_count = completed_count + changes(), updated_at = ?2 WHERE user_id = ?1`).bind(actor.userId, now),
      );
    }
    await db.batch(stmts);
  }
  return ok(c, { content_id: contentId, position_ms: position, accepted });
});

progressRoutes.get("/progress", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT wp.content_id, wp.position_ms, wp.duration_ms, wp.updated_at, e.id AS episode_id, e.episode_no, s.title AS series_title, s.slug, r.title
     FROM watch_progress wp JOIN contents c ON c.id = wp.content_id AND c.publication_status = 'published'
     JOIN content_revisions r ON r.id = c.published_revision_id
     LEFT JOIN episodes e ON e.content_id = c.id LEFT JOIN series s ON s.id = c.primary_series_id
     WHERE wp.user_id = ?1 AND (s.visibility IS NULL OR s.visibility = 'visible') ORDER BY wp.updated_at DESC LIMIT 20`,
  )
    .bind(actor.userId)
    .all<{ updated_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, updated_at: iso(r.updated_at) })));
});
