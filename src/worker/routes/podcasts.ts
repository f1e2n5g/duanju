import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, requireAnyPermission, requirePermission } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { guardSql, runBatch } from "../lib/http";
import { DAY, businessDate, iso, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { hmacSha256, sha256Hex, timingSafeEqualStr } from "../lib/crypto";
import { clientIp } from "../lib/client-info";
import type { Context } from "hono";
import type { Env } from "../env";
import { newId } from "../lib/ids";
import { dailyRateLimit } from "../lib/rate-limit";
import { loadSettings, viewerAccess } from "../services/settings";
import { requireVerifiedEmail } from "../services/limits";
import { serveR2Object } from "../media/range";
import { sniffAudio, sniffImage } from "../media/sniff";
import { avatarUrl } from "../../shared/avatars";
import { growthSql, memberGrowth, overrideSql } from "../services/member-growth";
import { enforceMemberLimits } from "../services/limits";
import { decodeCursor, encodeCursor } from "../lib/http";
import { AuthorBody } from "./admin-releases";
import { resolveMember } from "../services/releases";

/**
 * 播客：会员上传一段音频（可附封面）即发表，和短视频、小说一样出现在个人主页。
 *   POST   /podcasts                    multipart：audio（必填）、cover、title、description、duration_ms
 *   GET    /podcasts                    最新播客列表（?author=身份ID 只看某人）
 *   GET    /podcasts/:id                详情
 *   GET    /podcasts/:id/audio          音频（支持 Range；不提供下载按钮）
 *   GET    /podcasts/:id/cover          封面
 *   POST   /podcasts/:id/play           播放数 +1
 *   PATCH  /podcasts/:id                作者改标题 / 简介
 *   DELETE /podcasts/:id                作者删除；管理员可下架
 */
export const podcastRoutes = new Hono<AppBindings>();
export const adminPodcastRoutes = new Hono<AppBindings>();

export const PODCAST_AUDIO_MAX = 95 * 1024 * 1024;
const COVER_MAX = 5 * 1024 * 1024;
const ID = /^pc_[a-z0-9]{10,40}$/;

// ── 防下载：音频地址带 3 小时签名；拒绝跨站、直接打开和常见下载器 ──
const URL_TTL_MS = 3 * 3600_000;
const DOWNLOADER_UA = /AndroidDownloadManager|Dalvik\/|okhttp|aria2|curl\/|Wget|ffmpeg|Lavf\/|libmpv|VLC\/|yt-dlp|youtube-dl|python-requests|python-urllib|Go-http-client|Java\/|N_m3u8DL|\bIDM\b|\bADM\/|\b1DM\b|M3U8Downloader|you-get|lux\//i;
const signAudio = (env: Env, id: string, exp: number) => hmacSha256(`${env.PLAYBACK_SIGNING_KEY_CURRENT}|podcast-audio-v1`, `${id}|${exp}`);
async function audioUrl(env: Env, id: string) {
  const exp = Math.ceil((nowMs() + URL_TTL_MS) / 1_800_000) * 1_800_000; // 30 分钟取整，浏览器缓存有效
  return `/api/v1/podcasts/${id}/audio?t=${exp}.${await signAudio(env, id, exp)}`;
}
async function checkAudioRequest(c: Context<AppBindings>, id: string) {
  const site = c.req.header("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") throw new AppError("PERMISSION_DENIED", { reason: "cross_site" });
  if (c.req.header("Sec-Fetch-Mode") === "navigate" || c.req.header("Sec-Fetch-Dest") === "document") throw new AppError("PERMISSION_DENIED", { reason: "direct_open", user_message: "播客只能在本站收听" });
  if (DOWNLOADER_UA.test(c.req.header("User-Agent") ?? "")) throw new AppError("PERMISSION_DENIED", { reason: "downloader" });
  const [expS, sig] = (c.req.query("t") ?? "").split(".");
  const exp = Number(expS);
  if (!sig || !Number.isFinite(exp) || exp < nowMs() || !timingSafeEqualStr(sig, await signAudio(c.env, id, exp))) throw new AppError("RESOURCE_NOT_FOUND");
}
/** 近 7 天（含今天）收听人次 */
const WEEK_SQL = `SELECT podcast_id, COUNT(*) AS n FROM podcast_plays WHERE business_date >= ?1 GROUP BY podcast_id`;
const weekStart = () => businessDate(nowMs() - 6 * 86_400_000);

interface Row {
  id: string; owner_user_id: string; author_identity_id: string; title: string; description: string;
  audio_key: string; audio_mime: string; audio_bytes: number; duration_ms: number | null;
  cover_key: string | null; cover_mime: string | null; status: string; play_count: number; created_at: number;
  author_name_override?: string | null; author_name: string | null; author_avatar: string | null;
}
const SELECT = `SELECT p.*, pi.display_name AS author_name, pi.avatar_asset_id AS author_avatar
  FROM podcasts p LEFT JOIN public_identities pi ON pi.id = p.author_identity_id`;

function view(r: Row, viewerId?: string | null) {
  return {
    id: r.id, title: r.title, description: r.description, duration_ms: r.duration_ms, play_count: r.play_count,
    cover_url: r.cover_key ? `/api/v1/podcasts/${r.id}/cover` : null,
    author: r.author_name_override
      ? { id: null, name: r.author_name_override, avatar_url: null, external: true }
      : { id: r.author_identity_id, name: r.author_name ?? "会员", avatar_url: avatarUrl(r.author_avatar), external: false },
    status: r.status, mine: !!viewerId && viewerId === r.owner_user_id, created_at: iso(r.created_at),
  };
}

async function load(db: D1Database, id: string) {
  if (!ID.test(id)) return null;
  return db.prepare(`${SELECT} WHERE p.id = ?1`).bind(id).first<Row>();
}
/** 公开的才给看；作者和管理员能看到自己的 / 下架的 */
async function visible(c: Parameters<typeof viewerAccess>[0], id: string) {
  const r = await load(c.env.DB, id);
  if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  const { actor } = await viewerAccess(c);
  const mod = !!actor?.staff && (decide(actor, "community.moderate").allowed || decide(actor, "podcast.moderate").allowed);
  if (r.status !== "published" && actor?.userId !== r.owner_user_id && !mod) throw new AppError("RESOURCE_NOT_FOUND");
  return { r, actor, mod };
}

podcastRoutes.get("/podcasts", async (c) => {
  const { actor } = await viewerAccess(c);
  const author = c.req.query("author");
  const before = Number(c.req.query("before") ?? "0") || Number.MAX_SAFE_INTEGER;
  const rows = author
    ? await c.env.DB.prepare(`${SELECT} WHERE p.author_identity_id = ?1 AND p.status = 'published' AND p.author_name_override = '' AND p.created_at < ?2 ORDER BY p.created_at DESC LIMIT 30`).bind(author, before).all<Row>()
    : await c.env.DB.prepare(`${SELECT} WHERE p.status = 'published' AND p.created_at < ?1 ORDER BY p.created_at DESC LIMIT 30`).bind(before).all<Row>();
  const ranks = await weeklyRanks(c.env.DB);
  return ok(c, rows.results.map((r) => ({ ...view(r, actor?.userId), cursor: r.created_at, week_plays: ranks.get(r.id)?.n ?? 0, week_rank: ranks.get(r.id)?.rank ?? null })));
});

/** 本周热播榜：按近 7 天收听人次排序（同分按总播放、再按新旧），只排有收听的 */
async function weeklyRanks(db: D1Database) {
  const rows = (await db.prepare(`SELECT w.podcast_id, w.n FROM (${WEEK_SQL}) w JOIN podcasts p ON p.id = w.podcast_id AND p.status = 'published'
      ORDER BY w.n DESC, p.play_count DESC, p.created_at DESC LIMIT 50`).bind(weekStart()).all<{ podcast_id: string; n: number }>()).results;
  return new Map(rows.map((r, i) => [r.podcast_id, { n: r.n, rank: i + 1 }]));
}

podcastRoutes.get("/podcasts/charts/weekly", async (c) => {
  const { actor } = await viewerAccess(c);
  const ranks = await weeklyRanks(c.env.DB);
  const author = c.req.query("author");
  const ids = [...ranks.keys()];
  if (!ids.length) return ok(c, { since: weekStart(), items: [] });
  const rows = (await c.env.DB.prepare(`${SELECT} WHERE p.id IN (${ids.map((_, i) => `?${i + 1}`).join(",")})`).bind(...ids).all<Row>()).results;
  const items = rows
    .filter((r) => !author || r.author_identity_id === author)
    .map((r) => ({ ...view(r, actor?.userId), week_plays: ranks.get(r.id)!.n, week_rank: ranks.get(r.id)!.rank }))
    .sort((a, b) => a.week_rank - b.week_rank)
    .slice(0, 20);
  return ok(c, { since: weekStart(), items });
});

/** 前台说明用：发表开关、发表奖励、每周必看播客热播榜规则 */
podcastRoutes.get("/podcasts/rules", async (c) => {
  await viewerAccess(c);
  const { values: s } = await loadSettings(c.env.DB);
  return ok(c, {
    publish_enabled: s["podcasts.publish_enabled"],
    publish_reward: s["points.podcast_publish_reward"], publish_reward_daily_max: s["points.podcast_reward_daily_max"],
    weekly: {
      enabled: s["weekly.enabled"] && s["weekly.podcasts_enabled"], size: s["weekly.podcast_size"], min_plays: s["weekly.podcast_min_plays"],
      rewards: { rank1: s["weekly.podcast_reward_rank1"], rank2_3: s["weekly.podcast_reward_rank2_3"], rank4_10: s["weekly.podcast_reward_rank4_10"], rank11_plus: s["weekly.podcast_reward_rank11_plus"] },
    },
  });
});

podcastRoutes.get("/me/podcasts", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(`${SELECT} WHERE p.owner_user_id = ?1 AND p.status != 'deleted' ORDER BY p.created_at DESC LIMIT 100`).bind(actor.userId).all<Row>();
  c.header("Cache-Control", "private, no-store");
  return ok(c, rows.results.map((r) => view(r, actor.userId)));
});

/**
 * 连播的下一期（站主 2026-11-30）：mode=order 按发布时间往下（列表从新到旧，播到最旧一期再回到最新）；
 * mode=shuffle 随机另一期。只取已发布的；没有别的节目时返回 null。
 */
podcastRoutes.get("/podcasts/:id/next", async (c) => {
  const { r, actor } = await visible(c, c.req.param("id"));
  const mode = c.req.query("mode") === "shuffle" ? "shuffle" : "order";
  const db = c.env.DB;
  let n: Row | null = null;
  if (mode === "shuffle") {
    n = await db.prepare(`${SELECT} WHERE p.status = 'published' AND p.id != ?1 ORDER BY RANDOM() LIMIT 1`).bind(r.id).first<Row>();
  } else {
    n = await db.prepare(`${SELECT} WHERE p.status = 'published' AND p.id != ?1 AND p.created_at < ?2 ORDER BY p.created_at DESC LIMIT 1`).bind(r.id, r.created_at).first<Row>()
      ?? await db.prepare(`${SELECT} WHERE p.status = 'published' AND p.id != ?1 ORDER BY p.created_at DESC LIMIT 1`).bind(r.id).first<Row>();
  }
  c.header("Cache-Control", "private, no-store");
  if (!n) return ok(c, null);
  return ok(c, { ...view(n, actor?.userId), audio_url: await audioUrl(c.env, n.id) });
});

podcastRoutes.get("/podcasts/:id", async (c) => {
  const { r, actor, mod } = await visible(c, c.req.param("id"));
  const ranks = await weeklyRanks(c.env.DB);
  const more = r.author_name_override ? [] : (await c.env.DB.prepare(`${SELECT} WHERE p.author_identity_id = ?1 AND p.status = 'published' AND p.author_name_override = '' AND p.id != ?2 ORDER BY p.created_at DESC LIMIT 6`).bind(r.author_identity_id, r.id).all<Row>()).results;
  c.header("Cache-Control", "private, no-store");
  return ok(c, {
    ...view(r, actor?.userId), can_moderate: mod,
    audio_url: await audioUrl(c.env, r.id),
    week_plays: ranks.get(r.id)?.n ?? 0, week_rank: ranks.get(r.id)?.rank ?? null,
    more_from_author: more.map((m) => view(m, actor?.userId)),
  });
});

podcastRoutes.post("/podcasts", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  if (!actor.identityId) throw new AppError("PERMISSION_DENIED", { reason: "no_identity", user_message: "请先设置昵称再发表" });
  const now = nowMs();
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > now) throw new AppError("PERMISSION_DENIED", { reason: "muted", user_message: "你已被禁言，暂时不能发表" });
  const { values: s } = await loadSettings(db);
  if (!s["podcasts.publish_enabled"] && !actor.staff) throw new AppError("PERMISSION_DENIED", { reason: "podcasts_closed", user_message: "播客暂时不开放发表" });
  await requireVerifiedEmail(db, actor, "post", s);
  if (Number(c.req.header("Content-Length") ?? "0") > PODCAST_AUDIO_MAX + COVER_MAX + 65536) throw new AppError("FILE_TOO_LARGE", { user_message: "音频不能超过 95 MB" });
  if (!actor.staff) await dailyRateLimit(db, `podcast-day:${actor.userId}`, 10, { reason: "podcast_daily", user_message: "每天最多发表 10 期播客" });

  const form = await c.req.formData();
  const title = String(form.get("title") ?? "").trim().slice(0, 80);
  const description = String(form.get("description") ?? "").replace(/\r/g, "").trim().slice(0, 2000);
  if (!title) throw new AppError("VALIDATION_FAILED", [{ path: "title", message: "请填写标题", code: "required" }]);
  const audio = form.get("audio");
  if (!(audio instanceof File) || audio.size === 0) throw new AppError("VALIDATION_FAILED", [{ path: "audio", message: "请选择音频文件", code: "required" }]);
  if (audio.size > PODCAST_AUDIO_MAX) throw new AppError("FILE_TOO_LARGE", { user_message: "音频不能超过 95 MB" });
  const abuf = new Uint8Array(await audio.arrayBuffer());
  const amime = sniffAudio(abuf);
  if (!amime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { user_message: "只支持 MP3、M4A、AAC、WAV、OGG、FLAC 音频" });
  const cover = form.get("cover");
  let cbuf: Uint8Array | null = null;
  let cmime: string | null = null;
  if (cover instanceof File && cover.size > 0) {
    if (cover.size > COVER_MAX) throw new AppError("FILE_TOO_LARGE", { user_message: "封面不能超过 5 MB" });
    cbuf = new Uint8Array(await cover.arrayBuffer());
    cmime = sniffImage(cbuf);
    if (!cmime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { user_message: "封面只支持 JPG、PNG、GIF、WebP" });
  }
  const dur = Number(form.get("duration_ms"));
  const duration = Number.isFinite(dur) && dur > 0 ? Math.min(Math.round(dur), 24 * 3600_000) : null;

  const id = newId("pc");
  const akey = `podcasts/${actor.userId}/${id}/audio`;
  const ckey = cbuf ? `podcasts/${actor.userId}/${id}/cover` : null;
  await c.env.MEDIA_BUCKET.put(akey, abuf, { httpMetadata: { contentType: amime } });
  if (cbuf && ckey) await c.env.MEDIA_BUCKET.put(ckey, cbuf, { httpMetadata: { contentType: cmime! } });
  try {
    await db.prepare(`INSERT INTO podcasts (id, owner_user_id, author_identity_id, title, description, audio_key, audio_mime, audio_bytes, duration_ms, cover_key, cover_mime, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)`)
      .bind(id, actor.userId, actor.identityId, title, description, akey, amime, abuf.byteLength, duration, ckey, cmime, now).run();
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete([akey, ...(ckey ? [ckey] : [])]).catch(() => undefined);
    throw e;
  }
  const reward = await awardPodcastPublish(c.env, id, actor.userId, title, s).catch(() => 0);
  return ok(c, { ...view((await load(db, id))!, actor.userId), reward_points: reward }, 201);
});

/** 发表播客奖励：每期一次，每人每天最多 N 期（北京时间零点重置）；超过上限静默不发 */
async function awardPodcastPublish(env: Env, id: string, userId: string, title: string, s: Awaited<ReturnType<typeof loadSettings>>["values"]): Promise<number> {
  const pts = s["points.podcast_publish_reward"];
  if (!pts) return 0;
  const db = env.DB;
  const now = nowMs();
  const dayStart = nextBusinessDayStartUtc(now) - DAY;
  try {
    await runBatch(db, [
      db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(userId, now),
      guardSql(db, "INVALID_STATE_TRANSITION", `(SELECT COUNT(*) FROM points_ledger WHERE user_id = ?2 AND event_type = 'activity_reward' AND source_key LIKE 'podcast:%' AND created_at >= ?3) < ?4`, userId, dayStart, s["points.podcast_reward_daily_max"]),
      db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'activity_reward', ?4, ?5, ?6)`)
        .bind(newId("pl"), userId, pts, `podcast:${id}`, `发表播客《${title}》`, now),
      db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`)
        .bind(newId("ntf"), userId, `发表播客奖励 +${pts} 积分`, `你的播客《${title}》已发表；进入每周必看「播客热播榜」还能再拿积分`, `/podcasts/${id}`, `podcast:${id}`, now),
    ]);
    return pts;
  } catch (e) {
    if (e instanceof AppError) return 0;
    throw e;
  }
}

podcastRoutes.patch("/podcasts/:id", async (c) => {
  const actor = requireUser(c);
  const body = await parseJson(c, z.object({ title: z.string().trim().min(1).max(80).optional(), description: z.string().max(2000).optional() }).strict());
  const r = await load(c.env.DB, c.req.param("id"));
  if (!r || r.status === "deleted" || r.owner_user_id !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  await c.env.DB.prepare(`UPDATE podcasts SET title = COALESCE(?2, title), description = COALESCE(?3, description), updated_at = ?4 WHERE id = ?1`)
    .bind(r.id, body.title ?? null, body.description?.replace(/\r/g, "").trim() ?? null, nowMs()).run();
  return ok(c, view((await load(c.env.DB, r.id))!, actor.userId));
});

podcastRoutes.delete("/podcasts/:id", async (c) => {
  const actor = requireUser(c);
  const r = await load(c.env.DB, c.req.param("id"));
  if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  const own = r.owner_user_id === actor.userId;
  const mod = !!actor.staff && (decide(actor, "community.moderate").allowed || decide(actor, "podcast.moderate").allowed);
  if (!own && !mod) throw new AppError("RESOURCE_NOT_FOUND");
  if (own) {
    await c.env.DB.prepare(`UPDATE podcasts SET status = 'deleted', updated_at = ?2 WHERE id = ?1`).bind(r.id, nowMs()).run();
    await c.env.MEDIA_BUCKET.delete([r.audio_key, ...(r.cover_key ? [r.cover_key] : [])]).catch(() => undefined);
    return ok(c, { id: r.id, deleted: true });
  }
  const restore = c.req.query("restore") === "1";
  await c.env.DB.prepare(`UPDATE podcasts SET status = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, restore ? "published" : "hidden", nowMs()).run();
  return ok(c, { id: r.id, status: restore ? "published" : "hidden" });
});

podcastRoutes.post("/podcasts/:id/play", async (c) => {
  const id = c.req.param("id");
  if (!ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  // 同一位听众每天每期只算 1 次（登录按账号，未登录按 IP），刷不了榜
  const { actor } = await viewerAccess(c);
  const key = actor ? `u:${actor.userId}` : `a:${(await sha256Hex(`${clientIp(c) ?? ""}|${c.req.header("User-Agent") ?? ""}`)).slice(0, 24)}`;
  const now = nowMs();
  const ins = await c.env.DB.prepare(`INSERT OR IGNORE INTO podcast_plays (podcast_id, viewer_key, business_date, created_at) SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM podcasts WHERE id = ?1 AND status = 'published')`)
    .bind(id, key, businessDate(now), now).run();
  if (ins.meta.changes) await c.env.DB.prepare(`UPDATE podcasts SET play_count = play_count + 1 WHERE id = ?1`).bind(id).run();
  return ok(c, { ok: true, counted: !!ins.meta.changes });
});

podcastRoutes.on(["GET", "HEAD"], "/podcasts/:id/audio", async (c) => {
  // 只允许站内播放器读取：需要详情页给的签名地址；直接打开、跨站、下载器一律拒绝
  await checkAudioRequest(c, c.req.param("id"));
  const { r } = await visible(c, c.req.param("id"));
  const resp = await serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, r.audio_key, { size: r.audio_bytes, mime: r.audio_mime, etag: r.id, cacheControl: "private, max-age=600" });
  resp.headers.set("Content-Disposition", "inline");
  resp.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return resp;
});

podcastRoutes.on(["GET", "HEAD"], "/podcasts/:id/cover", async (c) => {
  const { r } = await visible(c, c.req.param("id"));
  if (!r.cover_key) throw new AppError("RESOURCE_NOT_FOUND");
  const o = await c.env.MEDIA_BUCKET.head(r.cover_key);
  if (!o) throw new AppError("RESOURCE_NOT_FOUND");
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, r.cover_key, { size: o.size, mime: r.cover_mime ?? "image/jpeg", etag: `${r.id}-c`, cacheControl: "public, max-age=86400" });
});

// ── 后台：播客统一管理 ────────────────────────────────────────────
const AdminList = z.object({
  status: z.enum(["all", "published", "hidden"]).default("all"),
  q: z.string().trim().max(60).default(""),
  sort: z.enum(["new", "week", "plays"]).default("new"),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});

adminPodcastRoutes.get("/podcasts", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  const db = c.env.DB;
  const f = AdminList.parse(Object.fromEntries(new URL(c.req.url).searchParams));
  const since = nowMs() - 7 * DAY;
  const order = f.sort === "week" ? "week_plays DESC, p.created_at DESC" : f.sort === "plays" ? "p.play_count DESC, p.created_at DESC" : "p.created_at DESC";
  const like = f.q ? `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : "";
  const rows = await db
    .prepare(
      `SELECT p.id, p.title, p.status, p.hidden_reason, p.play_count, p.duration_ms, p.audio_bytes, p.created_at, p.cover_key IS NOT NULL AS has_cover,
              p.owner_user_id, pi.id AS author_id, COALESCE(NULLIF(p.author_name_override, ''), pi.display_name, '会员') AS author_name, p.author_name_override != '' AS author_external,
              EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id = p.owner_user_id AND sm.status = 'active') AS author_staff,
              (SELECT COUNT(*) FROM podcast_plays pp WHERE pp.podcast_id = p.id AND pp.created_at >= ?3 AND pp.viewer_key != 'u:' || p.owner_user_id) AS week_plays
       FROM podcasts p LEFT JOIN public_identities pi ON pi.id = p.author_identity_id
       WHERE p.status != 'deleted' AND (?1 = 'all' OR p.status = ?1)
         AND (?2 = '' OR p.title LIKE ?2 ESCAPE '\\' OR pi.display_name LIKE ?2 ESCAPE '\\' OR p.author_name_override LIKE ?2 ESCAPE '\\')
       ORDER BY ${order} LIMIT 51 OFFSET ?4`,
    )
    .bind(f.status, like, since, f.offset)
    .all<{ id: string; title: string; status: string; hidden_reason: string | null; play_count: number; duration_ms: number | null; audio_bytes: number; created_at: number; has_cover: number; owner_user_id: string; author_id: string | null; author_name: string; author_staff: number; week_plays: number; author_external: number }>();
  const stats = await db
    .prepare(
      `SELECT SUM(status = 'published') AS published, SUM(status = 'hidden') AS hidden, COALESCE(SUM(CASE WHEN status != 'deleted' THEN audio_bytes END), 0) AS bytes,
              COALESCE(SUM(CASE WHEN status != 'deleted' THEN play_count END), 0) AS plays,
              (SELECT COUNT(*) FROM podcasts WHERE status != 'deleted' AND created_at >= ?1) AS week_new,
              (SELECT COUNT(*) FROM podcast_plays WHERE created_at >= ?1) AS week_plays
       FROM podcasts`,
    )
    .bind(since)
    .first<Record<string, number | null>>();
  c.header("Cache-Control", "private, no-store");
  const list = rows.results.slice(0, 50);
  return ok(c, {
    stats: { published: stats?.published ?? 0, hidden: stats?.hidden ?? 0, bytes: stats?.bytes ?? 0, plays: stats?.plays ?? 0, week_new: stats?.week_new ?? 0, week_plays: stats?.week_plays ?? 0 },
    items: list.map((r) => ({
      id: r.id, title: r.title, status: r.status, hidden_reason: r.hidden_reason, play_count: r.play_count, week_plays: r.week_plays,
      duration_ms: r.duration_ms, audio_bytes: r.audio_bytes, created_at: iso(r.created_at),
      cover_url: r.has_cover ? `/api/v1/podcasts/${r.id}/cover` : null,
      author: { id: r.author_id, user_id: r.owner_user_id, name: r.author_name, staff: r.author_staff === 1, external: r.author_external === 1 },
    })),
    next_offset: rows.results.length > 50 ? f.offset + 50 : null,
  });
});

const AdminPatch = z.object({
  status: z.enum(["published", "hidden"]).optional(),
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(2000).optional(),
  reason: z.string().trim().max(200).default(""),
}).strict();

adminPodcastRoutes.patch("/podcasts/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  const body = await parseJson(c, AdminPatch);
  const r = await load(c.env.DB, c.req.param("id"));
  if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  if (body.status === "hidden" && !body.reason) throw new AppError("VALIDATION_FAILED", [{ path: "reason", message: "下架请填写原因", code: "required" }]);
  const now = nowMs();
  const status = body.status ?? r.status;
  const db = c.env.DB;
  await db.batch([
    db.prepare(`UPDATE podcasts SET status = ?2, title = COALESCE(?3, title), description = COALESCE(?4, description), hidden_reason = CASE WHEN ?2 = 'hidden' THEN COALESCE(NULLIF(?5, ''), hidden_reason) ELSE NULL END, updated_at = ?6 WHERE id = ?1`)
      .bind(r.id, status, body.title ?? null, body.description?.replace(/\r/g, "").trim() ?? null, body.reason, now),
    ...(body.status === "hidden" && r.status !== "hidden"
      ? [db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
          .bind(newId("ntf"), r.owner_user_id, "你的播客已被下架", `《${r.title}》已被管理员下架。原因：${body.reason}`, `/podcasts/${r.id}`, `podcast-hidden:${r.id}:${now}`, now)]
      : []),
    auditStmt(db, { actor, action: body.status === "hidden" ? "podcast.hidden" : body.status === "published" ? "podcast.restored" : "podcast.edited", targetType: "podcast", targetId: r.id, before: { status: r.status, title: r.title }, after: { status, title: body.title ?? r.title }, reason: body.reason || undefined, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: r.id, status });
});

/** 永久删除（删除音频与封面文件，不可恢复） */
adminPodcastRoutes.delete("/podcasts/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  const r = await load(c.env.DB, c.req.param("id"));
  if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  const reason = (c.req.query("reason") ?? "").trim().slice(0, 200);
  if (!reason) throw new AppError("VALIDATION_FAILED", [{ path: "reason", message: "请填写删除原因", code: "required" }]);
  const now = nowMs();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE podcasts SET status = 'deleted', hidden_reason = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, reason, now),
    auditStmt(c.env.DB, { actor, action: "podcast.deleted", targetType: "podcast", targetId: r.id, before: { status: r.status, title: r.title }, reason, requestId: c.get("requestId"), at: now }),
  ]);
  await c.env.MEDIA_BUCKET.delete([r.audio_key, ...(r.cover_key ? [r.cover_key] : [])]).catch(() => undefined);
  return ok(c, { id: r.id, deleted: true });
});
/**
 * 后台上传播客（代发）：multipart audio（必填）、cover、title、description、duration_ms，
 *   作者二选一：member（登录名 / 昵称 / 主页 ID，节目算在该会员名下）或 author_name（外部作者，挂在上传的管理员名下）。
 *   上传后先不公开（hidden，原因「待发布」），再用排程发布上架。
 */
adminPodcastRoutes.post("/podcasts", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  const db = c.env.DB;
  if (Number(c.req.header("Content-Length") ?? "0") > PODCAST_AUDIO_MAX + COVER_MAX + 65536) throw new AppError("FILE_TOO_LARGE", { user_message: "音频不能超过 95 MB" });
  const form = await c.req.formData();
  const title = String(form.get("title") ?? "").trim().slice(0, 80);
  const description = String(form.get("description") ?? "").replace(/\r/g, "").trim().slice(0, 2000);
  if (!title) throw new AppError("VALIDATION_FAILED", [{ path: "title", message: "请填写标题", code: "required" }]);
  // 官方（我自己）：会员与外部作者都留空；两者同时填才算错误
  const author = { member: String(form.get("member") ?? "").trim().slice(0, 64), name: String(form.get("author_name") ?? "").trim().slice(0, 40) };
  if (author.member && author.name) throw new AppError("VALIDATION_FAILED", [{ path: "member", message: "会员和外部作者只能选一个", code: "invalid" }]);
  let ownerId = actor.userId;
  let identityId = actor.identityId;
  if (author.member) {
    const m = await resolveMember(db, author.member);
    ownerId = m.user_id;
    identityId = m.identity_id;
  }
  if (!identityId) throw new AppError("PERMISSION_DENIED", { reason: "no_identity", user_message: "你的账号还没有昵称，请改用会员代发" });
  const audio = form.get("audio");
  if (!(audio instanceof File) || audio.size === 0) throw new AppError("VALIDATION_FAILED", [{ path: "audio", message: "请选择音频文件", code: "required" }]);
  if (audio.size > PODCAST_AUDIO_MAX) throw new AppError("FILE_TOO_LARGE", { user_message: "音频不能超过 95 MB" });
  const abuf = new Uint8Array(await audio.arrayBuffer());
  const amime = sniffAudio(abuf);
  if (!amime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { user_message: "只支持 MP3、M4A、AAC、WAV、OGG、FLAC 音频" });
  const cover = form.get("cover");
  let cbuf: Uint8Array | null = null;
  let cmime: string | null = null;
  if (cover instanceof File && cover.size > 0) {
    if (cover.size > COVER_MAX) throw new AppError("FILE_TOO_LARGE", { user_message: "封面不能超过 5 MB" });
    cbuf = new Uint8Array(await cover.arrayBuffer());
    cmime = sniffImage(cbuf);
    if (!cmime) throw new AppError("UNSUPPORTED_MEDIA_TYPE", { user_message: "封面只支持 JPG、PNG、GIF、WebP" });
  }
  const dur = Number(form.get("duration_ms"));
  const duration = Number.isFinite(dur) && dur > 0 ? Math.min(Math.round(dur), 24 * 3600_000) : null;
  const now = nowMs();
  const id = newId("pc");
  const akey = `podcasts/${ownerId}/${id}/audio`;
  const ckey = cbuf ? `podcasts/${ownerId}/${id}/cover` : null;
  await c.env.MEDIA_BUCKET.put(akey, abuf, { httpMetadata: { contentType: amime } });
  if (cbuf && ckey) await c.env.MEDIA_BUCKET.put(ckey, cbuf, { httpMetadata: { contentType: cmime! } });
  try {
    await db.batch([
      db.prepare(`INSERT INTO podcasts (id, owner_user_id, author_identity_id, title, description, audio_key, audio_mime, audio_bytes, duration_ms, cover_key, cover_mime, status, hidden_reason, author_name_override, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'hidden', '待发布', ?12, ?13, ?13)`)
        .bind(id, ownerId, identityId, title, description, akey, amime, abuf.byteLength, duration, ckey, cmime, author.name, now),
      auditStmt(db, { actor, action: "podcast.admin_upload", targetType: "podcast", targetId: id, after: { title, member: author.member || undefined, author_name: author.name || undefined }, requestId: c.get("requestId"), at: now }),
    ]);
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete([akey, ...(ckey ? [ckey] : [])]).catch(() => undefined);
    throw e;
  }
  return ok(c, view((await load(db, id))!, actor.userId), 201);
});

/** 改作者：member 或外部作者名称（二选一）。改成会员时音频文件位置不变 */
adminPodcastRoutes.patch("/podcasts/:id/author", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "podcast.moderate"]);
  const body = await parseJson(c, AuthorBody);
  const db = c.env.DB;
  const r = await load(db, c.req.param("id"));
  if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  const m = body.member ? await resolveMember(db, body.member) : null;
  await db.batch([
    m
      ? db.prepare(`UPDATE podcasts SET owner_user_id = ?2, author_identity_id = ?3, author_name_override = '', updated_at = ?4 WHERE id = ?1`).bind(r.id, m.user_id, m.identity_id, now)
      : db.prepare(`UPDATE podcasts SET author_name_override = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.name, now),
    auditStmt(db, { actor, action: "podcast.author_changed", targetType: "podcast", targetId: r.id, before: { owner: r.owner_user_id, name: r.author_name_override ?? "" }, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, view((await load(db, r.id))!, actor.userId));
});

// ── 播客评论（与短剧 / 帖子评论同一回应格式，前台共用 CommentsSheet） ──────
interface PcRow { id: string; user_id: string; parent_id: string | null; root_id: string | null; body_text: string; status: string; reply_count: number; like_count: number; created_at: number;
  display_name: string; avatar_asset_id: string | null; growth_points: number; manual_level: number | null; liked: number; is_official: number }
const PC_SELECT = `SELECT cm.id, cm.user_id, cm.parent_id, cm.root_id, cm.body_text, cm.status, cm.reply_count, cm.like_count, cm.created_at,
    pi.display_name, pi.avatar_asset_id, ${growthSql} AS growth_points, ${overrideSql} AS manual_level,
    EXISTS (SELECT 1 FROM podcast_comment_likes l WHERE l.comment_id = cm.id AND l.user_id = ?1) AS liked,
    EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = cm.author_identity_id AND b.revoked_at IS NULL) AS is_official
  FROM podcast_comments cm JOIN public_identities pi ON pi.id = cm.author_identity_id`;
const pcView = (r: PcRow, viewer: string | null) => {
  const gone = r.status === "deleted";
  return {
    id: r.id, parent_id: r.parent_id, root_id: r.root_id,
    author: { level: gone ? null : memberGrowth(r.growth_points, r.manual_level).level, display_name: gone ? "" : r.display_name, is_official: r.is_official === 1, avatar_url: gone ? null : avatarUrl(r.avatar_asset_id) },
    body_text: r.status === "published" ? r.body_text : gone ? "该评论已删除" : "该评论已隐藏",
    is_spoiler: false, status: r.status, is_mine: r.user_id === viewer, is_pinned: false,
    reply_count: r.reply_count, like_count: r.like_count, liked: r.liked === 1, created_at: iso(r.created_at),
  };
};
const PcCreate = z.object({ body_text: z.string().trim().min(1, "请输入评论内容"), is_spoiler: z.boolean().default(false), parent_id: z.string().min(4).max(64).nullable().default(null) })
  .strict().refine((b) => [...b.body_text].length <= 500, { message: "评论最多 500 字", path: ["body_text"] });

podcastRoutes.get("/podcasts/:id/comments", async (c) => {
  const { r } = await visible(c, c.req.param("id"));
  const { actor } = await viewerAccess(c);
  const viewer = actor?.userId ?? "";
  const db = c.env.DB;
  const popular = c.req.query("sort") === "popular";
  const limit = 20;
  const cursor = decodeCursor(c.req.query("cursor"));
  const offset = popular ? Math.min(10000, Math.max(0, Number(c.req.query("offset") ?? 0) | 0)) : 0;
  const cur = cursor && !popular ? `AND (cm.created_at < ?3 OR (cm.created_at = ?3 AND cm.id < ?4))` : "";
  const params: unknown[] = [viewer, r.id, ...(cur ? [cursor![0], cursor![1]] : [])];
  params.push(limit + 1);
  const tops = (await db.prepare(`${PC_SELECT} WHERE cm.podcast_id = ?2 AND cm.root_id IS NULL AND (cm.status = 'published' OR (cm.status = 'deleted' AND cm.reply_count > 0)) ${cur}
      ORDER BY ${popular ? "cm.like_count DESC, " : ""}cm.created_at DESC, cm.id DESC LIMIT ?${params.length} OFFSET ${offset}`).bind(...params).all<PcRow>()).results;
  const items = tops.slice(0, limit);
  const out = [];
  for (const t of items) {
    const replies = (await db.prepare(`${PC_SELECT} WHERE cm.root_id = ?2 AND cm.status = 'published' ORDER BY cm.created_at LIMIT 30`).bind(viewer, t.id).all<PcRow>()).results;
    out.push({ ...pcView(t, actor?.userId ?? null), replies: replies.map((x) => pcView(x, actor?.userId ?? null)) });
  }
  const last = items[items.length - 1];
  const more = tops.length > limit && !!last;
  c.header("Cache-Control", "private, no-store");
  return ok(c, { items: out, total: (await db.prepare(`SELECT comment_count FROM podcasts WHERE id = ?1`).bind(r.id).first<number>("comment_count")) ?? 0 }, 200, {
    next_cursor: more && !popular ? encodeCursor(last.created_at, last.id) : null,
    next_offset: more && popular ? offset + limit : null,
  });
});

podcastRoutes.post("/podcasts/:id/comments", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { r } = await visible(c, c.req.param("id"));
  if (r.status !== "published") throw new AppError("RESOURCE_NOT_FOUND");
  if (!actor.identityId) throw new AppError("PERMISSION_DENIED", { reason: "no_identity", user_message: "请先设置昵称再评论" });
  const body = await parseJson(c, PcCreate);
  const { values: s } = await loadSettings(db);
  if (!s["community.comments_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "comments_disabled" });
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", user_message: "你已被禁言，暂时不能评论" });
  await requireVerifiedEmail(db, actor, "comment", s);
  await enforceMemberLimits(db, actor, "comment", s);
  let root: string | null = null;
  let parentAuthor: string | null = null;
  if (body.parent_id) {
    const p = await db.prepare(`SELECT id, root_id, user_id, status FROM podcast_comments WHERE id = ?1 AND podcast_id = ?2`).bind(body.parent_id, r.id).first<{ id: string; root_id: string | null; user_id: string; status: string }>();
    if (!p || p.status !== "published") throw new AppError("RESOURCE_NOT_FOUND");
    root = p.root_id ?? p.id;
    parentAuthor = p.user_id;
  }
  const id = newId("pcm");
  const now = nowMs();
  const notify = (uid: string, title: string, key: string) => db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`)
    .bind(newId("ntf"), uid, parentAuthor === uid ? "comment_reply" : "system", title, body.body_text.slice(0, 80), `/podcasts/${r.id}`, key, now);
  const who = (await db.prepare(`SELECT display_name FROM public_identities WHERE id = ?1`).bind(actor.identityId).first<string>("display_name")) ?? "有人";
  await db.batch([
    db.prepare(`INSERT INTO podcast_comments (id, podcast_id, user_id, author_identity_id, parent_id, root_id, body_text, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`)
      .bind(id, r.id, actor.userId, actor.identityId, body.parent_id, root, body.body_text, now),
    db.prepare(`UPDATE podcasts SET comment_count = comment_count + 1 WHERE id = ?1`).bind(r.id),
    ...(root ? [db.prepare(`UPDATE podcast_comments SET reply_count = reply_count + 1 WHERE id = ?1`).bind(root)] : []),
    ...(parentAuthor && parentAuthor !== actor.userId ? [notify(parentAuthor, `${who} 回复了你的评论`, `pc-reply:${id}`)] : []),
    ...(r.owner_user_id !== actor.userId && r.owner_user_id !== parentAuthor ? [notify(r.owner_user_id, `${who} 评论了你的播客《${r.title}》`, `pc-comment:${id}`)] : []),
  ]);
  return ok(c, { comment_id: id, status: "published", message: "评论已发布" }, 201);
});

podcastRoutes.on(["PUT", "DELETE"], "/podcast-comments/:id/like", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id");
  const cm = await db.prepare(`SELECT id FROM podcast_comments WHERE id = ?1 AND status = 'published'`).bind(id).first();
  if (!cm) throw new AppError("RESOURCE_NOT_FOUND");
  const on = c.req.method === "PUT";
  const res = await (on
    ? db.prepare(`INSERT OR IGNORE INTO podcast_comment_likes (comment_id, user_id, created_at) VALUES (?1, ?2, ?3)`).bind(id, actor.userId, nowMs())
    : db.prepare(`DELETE FROM podcast_comment_likes WHERE comment_id = ?1 AND user_id = ?2`).bind(id, actor.userId)).run();
  if (res.meta.changes) await db.prepare(`UPDATE podcast_comments SET like_count = MAX(0, like_count + ?2) WHERE id = ?1`).bind(id, on ? 1 : -1).run();
  return ok(c, { liked: on });
});

/** 作者本人删除；播客作者与管理员也能删（管理） */
podcastRoutes.delete("/podcast-comments/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const cm = await db.prepare(`SELECT pc.id, pc.user_id, pc.status, pc.root_id, pc.podcast_id, p.owner_user_id FROM podcast_comments pc JOIN podcasts p ON p.id = pc.podcast_id WHERE pc.id = ?1`)
    .bind(c.req.param("id")).first<{ id: string; user_id: string; status: string; root_id: string | null; podcast_id: string; owner_user_id: string }>();
  const mod = !!actor.staff && (decide(actor, "community.moderate").allowed || decide(actor, "podcast.moderate").allowed);
  if (!cm || (cm.user_id !== actor.userId && cm.owner_user_id !== actor.userId && !mod)) throw new AppError("RESOURCE_NOT_FOUND");
  if (cm.status !== "published") return ok(c, { comment_id: cm.id, status: cm.status });
  await db.batch([
    db.prepare(`UPDATE podcast_comments SET status = 'deleted', updated_at = ?2 WHERE id = ?1`).bind(cm.id, nowMs()),
    db.prepare(`UPDATE podcasts SET comment_count = MAX(0, comment_count - 1) WHERE id = ?1`).bind(cm.podcast_id),
    ...(cm.root_id ? [db.prepare(`UPDATE podcast_comments SET reply_count = MAX(0, reply_count - 1) WHERE id = ?1`).bind(cm.root_id)] : []),
  ]);
  return ok(c, { comment_id: cm.id, status: "deleted" });
});