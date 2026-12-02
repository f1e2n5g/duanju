import { awardNovelActivity, markChapterOpened, onReadProgress } from "../services/novel-points";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Actor, AppBindings } from "../env";
import { AppError, decodeCursor, encodeCursor, guardChanged, ok, parseJson, pageLimit, runBatch } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { decide, hasRole, mfaSatisfied, requireAnyPermission, requirePermission } from "../auth/authz";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { auditStmt } from "../lib/audit";
import { rateLimit } from "../lib/rate-limit";
import { sha256Hex } from "../lib/crypto";
import { clientIp } from "../lib/client-info";
import { loadSettings, viewerAccess } from "../services/settings";
import { enforceMemberLimits, requireVerifiedEmail } from "../services/limits";
import { serveR2Object } from "../media/range";
import { resolveMember } from "../services/releases";
import { imageDimensions, sniffImage } from "../media/sniff";
import { avatarUrl } from "../../shared/avatars";
import {
  DEFAULT_READER_PREFS,
  NOVEL_CATEGORY_KEYS,
  countWords,
  type NovelCategoryKey,
  type ReaderPrefs,
} from "../../shared/novels";

export const novelRoutes = new Hono<AppBindings>();
export const adminNovelRoutes = new Hono<AppBindings>();

const NOVEL_ID = /^nv_[a-z0-9]{10,40}$/;
const CHAPTER_ID = /^nc_[a-z0-9]{10,40}$/;
const COMMENT_ID = /^ncm_[a-z0-9]{10,40}$/;
const MAX_FAN_COVER = 2 * 1024 * 1024;
const MAX_ADMIN_COVER = 4 * 1024 * 1024;

interface NovelRow {
  id: string;
  origin: "official" | "fan";
  author_user_id: string;
  author_identity_id: string;
  author_pen_name: string;
  author_link_url: string;
  author_link_note: string;
  ai_continue_enabled: number;
  is_adult: number;
  title: string;
  synopsis: string;
  category: string;
  tags_json: string;
  series_id: string | null;
  cover_key: string | null;
  cover_mime: string | null;
  cover_size: number | null;
  update_status: "ongoing" | "completed" | "paused";
  publication_status: "draft" | "pending" | "published" | "rejected" | "suspended" | "archived";
  visibility: "public" | "owner_only";
  reject_reason: string | null;
  is_pinned: number;
  is_featured: number;
  chapter_count: number;
  total_words: number;
  view_count: number;
  like_count: number;
  shelf_count: number;
  last_chapter_no: number;
  last_chapter_title: string | null;
  last_chapter_at: number | null;
  published_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
  author_display_name: string;
  author_avatar_asset_id: string | null;
  author_is_official_badge: number;
  series_title: string | null;
  series_slug: string | null;
  liked: number;
  in_shelf: number;
}

interface ChapterRow {
  id: string;
  novel_id: string;
  chapter_no: number;
  title: string;
  body_text: string;
  author_note: string;
  word_count: number;
  status: "draft" | "pending" | "published" | "rejected" | "hidden";
  reject_reason: string | null;
  published_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
}

interface CommentRow {
  id: string;
  novel_id: string;
  chapter_no: number | null;
  user_id: string;
  parent_id: string | null;
  root_id: string | null;
  body_text: string;
  is_spoiler: number;
  status: string;
  is_pinned: number;
  reply_count: number;
  like_count: number;
  created_at: number;
  display_name: string;
  avatar_asset_id: string | null;
  liked: number;
  is_official: number;
}

const NOVEL_SELECT = `
  SELECT n.*,
         pi.display_name AS author_display_name,
         pi.avatar_asset_id AS author_avatar_asset_id,
         EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = n.author_identity_id AND b.revoked_at IS NULL) AS author_is_official_badge,
         s.title AS series_title, s.slug AS series_slug,
         EXISTS (SELECT 1 FROM novel_likes nl WHERE nl.novel_id = n.id AND nl.user_id = ?1) AS liked,
         EXISTS (SELECT 1 FROM novel_bookshelf nb WHERE nb.novel_id = n.id AND nb.user_id = ?1) AS in_shelf
  FROM novels n
  JOIN public_identities pi ON pi.id = n.author_identity_id
  LEFT JOIN series s ON s.id = n.series_id`;

function novelView(r: NovelRow, viewerId: string | null) {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(r.tags_json || "[]");
    if (Array.isArray(parsed)) tags = parsed.filter((x) => typeof x === "string");
  } catch { /* ignore */ }
  const pen = r.author_pen_name.trim() || r.author_display_name;
  return {
    id: r.id,
    origin: r.origin,
    title: r.title,
    synopsis: r.synopsis,
    category: r.category,
    tags,
    cover_url: r.cover_key ? `/api/v1/novels/${r.id}/cover?v=${encodeURIComponent(r.cover_key.slice(-10))}` : null,
    author: {
      pen_name: pen,
      display_name: r.author_display_name,
      is_official: r.origin === "official" || r.author_is_official_badge === 1,
      identity_id: r.origin === "official" ? null : r.author_identity_id,
      avatar_url: r.origin === "official" ? null : avatarUrl(r.author_avatar_asset_id),
      link_url: r.author_link_url || null,
      link_note: r.author_link_url ? r.author_link_note || "" : "",
    },
    series: r.series_id ? { id: r.series_id, title: r.series_title, slug: r.series_slug } : null,
    update_status: r.update_status,
    publication_status: r.publication_status,
    visibility: r.visibility,
    is_adult: r.is_adult === 1,
    reject_reason: r.reject_reason,
    is_pinned: r.is_pinned === 1,
    is_featured: r.is_featured === 1,
    is_mine: !!viewerId && r.author_user_id === viewerId,
    ai_continue_enabled: r.ai_continue_enabled !== 0,
    chapter_count: r.chapter_count,
    total_words: r.total_words,
    view_count: r.view_count,
    like_count: r.like_count,
    shelf_count: r.shelf_count,
    liked: r.liked === 1,
    in_shelf: r.in_shelf === 1,
    last_chapter_no: r.last_chapter_no,
    last_chapter_title: r.last_chapter_title,
    last_chapter_at: iso(r.last_chapter_at),
    published_at: iso(r.published_at),
    version: r.version,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

export function canReadAdminNovels(actor: Actor | null): boolean {
  if (!actor?.staff) return false;
  return decide(actor, "content.read_admin").allowed || decide(actor, "submission.review").allowed || decide(actor, "community.moderate").allowed || decide(actor, "novel.manage").allowed;
}

const staffPreviewNovelId = "nv_bfa1e36692554f6cbcc2b75749";

export function staffCanPreviewNovel(actor: Actor | null, id: string, status: string): boolean {
  return !!actor?.staff && id === staffPreviewNovelId && status === "draft";
}

function canModerateNovels(actor: Actor): boolean {
  return decide(actor, "submission.review").allowed || decide(actor, "content.publish").allowed || decide(actor, "community.moderate").allowed || decide(actor, "novel.manage").allowed;
}

export function isSiteOwner(actor: Actor | null): boolean {
  return !!actor?.staff && mfaSatisfied(actor) && hasRole(actor, "owner");
}

async function loadAdminNovelRow(db: D1Database, id: string, actor: Actor) {
  const r = await loadNovelRow(db, id, actor.userId);
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

export async function ensureNovelsEnabled(db: D1Database, actor: Actor | null) {
  const { values } = await loadSettings(db);
  if (!values["novels.enabled"] && !actor?.staff) {
    throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "novels_disabled", user_message: "小说专区暂未开放" });
  }
  return values;
}

export async function loadNovelRow(db: D1Database, id: string, viewerId: string | null) {
  if (!NOVEL_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await db.prepare(`${NOVEL_SELECT} WHERE n.id = ?2`).bind(viewerId ?? "", id).first<NovelRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

async function assertSeriesRef(db: D1Database, seriesId: string | null, visibleOnly: boolean) {
  if (!seriesId) return;
  const s = await db
    .prepare(`SELECT id FROM series WHERE id = ?1 ${visibleOnly ? "AND visibility = 'visible'" : ""}`)
    .bind(seriesId)
    .first();
  if (!s) throw new AppError("VALIDATION_FAILED", [{ path: "series_id", message: "关联的短剧作品不存在", code: "invalid" }]);
}

/** 重新统计已发布章节数、总字数与最新章节信息 */
async function refreshNovelStats(db: D1Database, novelId: string, now: number) {
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(word_count), 0) AS words
       FROM novel_chapters WHERE novel_id = ?1 AND status = 'published'`,
    )
    .bind(novelId)
    .first<{ cnt: number; words: number }>();
  const latest = await db
    .prepare(
      `SELECT chapter_no, title, COALESCE(published_at, updated_at) AS at
       FROM novel_chapters WHERE novel_id = ?1 AND status = 'published'
       ORDER BY chapter_no DESC LIMIT 1`,
    )
    .bind(novelId)
    .first<{ chapter_no: number; title: string; at: number }>();
  await db
    .prepare(
      `UPDATE novels
       SET chapter_count = ?2, total_words = ?3, last_chapter_no = ?4, last_chapter_title = ?5, last_chapter_at = ?6, updated_at = ?7
       WHERE id = ?1`,
    )
    .bind(novelId, agg?.cnt ?? 0, agg?.words ?? 0, latest?.chapter_no ?? 0, latest?.title ?? null, latest?.at ?? null, now)
    .run();
}

async function saveNovelCover(c: Context<AppBindings>, r: NovelRow, maxBytes: number) {
  const len = Number(c.req.header("Content-Length") ?? "0");
  const tooLarge = () => new AppError("FILE_TOO_LARGE", { max_bytes: maxBytes, user_message: `封面不能超过 ${Math.round(maxBytes / 1024 / 1024)} MB` });
  if (len > maxBytes) throw tooLarge();
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength === 0) throw new AppError("VALIDATION_FAILED", { reason: "empty_body" });
  if (buf.byteLength > maxBytes) throw tooLarge();
  const mime = sniffImage(buf);
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") {
    throw new AppError("UNSUPPORTED_MEDIA_TYPE", { reason: "unsupported_format", user_message: "封面只支持 PNG、JPG、WebP 图片" });
  }
  const dim = imageDimensions(buf, mime);
  if (!dim || dim.animated || dim.width < 120 || dim.height < 120 || dim.width > 2400 || dim.height > 2400) {
    throw new AppError("VALIDATION_FAILED", { reason: "bad_dimensions", user_message: "封面需要是静态图片，宽高在 120–2400 像素之间" });
  }
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const key = `novels/${r.id}/cover-${newId("c").slice(2, 14)}.${ext}`;
  await c.env.MEDIA_BUCKET.put(key, buf, { httpMetadata: { contentType: mime } });
  const now = nowMs();
  try {
    await c.env.DB.prepare(`UPDATE novels SET cover_key = ?2, cover_mime = ?3, cover_size = ?4, updated_at = ?5 WHERE id = ?1`)
      .bind(r.id, key, mime, buf.byteLength, now)
      .run();
  } catch (e) {
    await c.env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    throw e;
  }
  if (r.cover_key && r.cover_key !== key) {
    await c.env.MEDIA_BUCKET.delete(r.cover_key).catch(() => undefined);
  }
  return key;
}

const CategorySchema = z.enum(NOVEL_CATEGORY_KEYS as [NovelCategoryKey, ...NovelCategoryKey[]]);
const novelCreateFields = {
  title: z.string().trim().min(1, "请填写书名").max(60, "书名最多 60 字"),
  synopsis: z.string().trim().max(2000, "简介最多 2000 字").default(""),
  author_pen_name: z.string().trim().max(40, "笔名最多 40 字").default(""),
  category: CategorySchema.default("sweet"),
  tags: z.array(z.string().trim().min(1).max(16)).max(10).default([]),
  series_id: z.string().min(4).max(64).nullable().default(null),
  update_status: z.enum(["ongoing", "completed", "paused"]).default("ongoing"),
  submit: z.boolean().default(false),
};
const NovelCreateSchema = z.object(novelCreateFields).strict();
const AdminNovelCreateSchema = z
  .object({
    ...novelCreateFields,
    visibility: z.enum(["public", "owner_only"]).default("public"),
  })
  .strict();

const novelPatchFields = {
  title: z.string().trim().min(1, "请填写书名").max(60, "书名最多 60 字").optional(),
  synopsis: z.string().trim().max(2000, "简介最多 2000 字").optional(),
  author_pen_name: z.string().trim().max(40, "笔名最多 40 字").optional(),
  category: CategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(16)).max(10).optional(),
  series_id: z.string().min(4).max(64).nullable().optional(),
  update_status: z.enum(["ongoing", "completed", "paused"]).optional(),
  submit: z.boolean().optional(),
  expected_version: z.number().int().positive().optional(),
};
const NovelPatchSchema = z.object(novelPatchFields).strict();
const AdminNovelPatchSchema = z
  .object({
    ...novelPatchFields,
    visibility: z.enum(["public", "owner_only"]).optional(),
    // 作者外部主页（站主专用），仅允许 https
    author_link_url: z.union([z.literal(""), z.string().trim().max(300).url("链接格式不正确").refine((u) => u.startsWith("https://"), "只支持 https 链接")]).optional(),
    author_link_note: z.string().trim().max(60, "引导文字最多 60 字").optional(),
    // 作品类型（官方 / 同人）与限制级（成人文学）标记
    origin: z.enum(["official", "fan"]).optional(),
    is_adult: z.boolean().optional(),
  })
  .strict();

const ChapterCreateSchema = z
  .object({
    chapter_no: z.number().int().min(1).max(20000).optional(),
    title: z.string().trim().min(1, "请填写章节标题").max(80, "章节标题最多 80 字"),
    body_text: z.string().trim().min(1, "章节正文不能为空").max(80000, "单章正文最多 80000 字"),
    author_note: z.string().trim().max(500, "作者的话最多 500 字").default(""),
    submit: z.boolean().default(true),
  })
  .strict();

const ChapterPatchSchema = z
  .object({
    chapter_no: z.number().int().min(1).max(20000).optional(),
    title: z.string().trim().min(1, "请填写章节标题").max(80, "章节标题最多 80 字").optional(),
    body_text: z.string().trim().min(1, "章节正文不能为空").max(80000, "单章正文最多 80000 字").optional(),
    author_note: z.string().trim().max(500, "作者的话最多 500 字").optional(),
    submit: z.boolean().optional(),
  })
  .strict();

const ChapterBatchSchema = z
  .object({
    chapters: z
      .array(
        z
          .object({
            title: z.string().trim().min(1, "章节标题不能为空").max(80),
            body_text: z.string().trim().min(1, "章节正文不能为空").max(80000),
            author_note: z.string().trim().max(500).default(""),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    submit: z.boolean().default(true),
  })
  .strict();

const ReaderPrefsSchema = z
  .object({
    theme: z.enum(["paper", "green", "white", "warm-pink", "sepia-dark", "dark"]),
    lastLightTheme: z.enum(["paper", "green", "white", "warm-pink"]),
    lastDarkTheme: z.enum(["sepia-dark", "dark"]),
    fontSize: z.number().int().min(14).max(28),
    lineHeight: z.number().min(1.4).max(2.5),
    paraGap: z.number().min(0.4).max(1.8),
    fontFamily: z.enum(["sans", "serif", "kai", "round"]),
    indent: z.boolean(),
    pageWidth: z.enum(["narrow", "medium", "wide"]),
    textAlign: z.enum(["justify", "left"]),
    readMode: z.enum(["scroll", "page"]),
    brightness: z.number().int().min(35).max(100),
    warmth: z.number().int().min(0).max(50),
    autoScrollSpeed: z.number().int().min(1).max(5),
  })
  .strict();

async function insertChaptersBatch(
  db: D1Database,
  novelId: string,
  items: Array<{ title: string; body_text: string; author_note: string }>,
  status: "draft" | "pending" | "published",
  now: number,
) {
  const maxRow = await db.prepare(`SELECT COALESCE(MAX(chapter_no), 0) AS m FROM novel_chapters WHERE novel_id = ?1`).bind(novelId).first<{ m: number }>();
  let nextNo = (maxRow?.m ?? 0) + 1;
  const created: Array<{ id: string; chapter_no: number; title: string; word_count: number; status: string }> = [];
  const stmts: D1PreparedStatement[] = [];
  for (const it of items) {
    const id = newId("nc");
    const wc = countWords(it.body_text);
    const chNo = nextNo++;
    stmts.push(
      db
        .prepare(
          `INSERT INTO novel_chapters (id, novel_id, chapter_no, title, body_text, author_note, word_count, status, published_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
        )
        .bind(id, novelId, chNo, it.title, it.body_text, it.author_note, wc, status, status === "published" ? now : null, now),
    );
    created.push({ id, chapter_no: chNo, title: it.title, word_count: wc, status });
  }
  await runBatch(db, stmts);
  if (status === "published") await refreshNovelStats(db, novelId, now);
  return created;
}

// ── 公开：书城列表 ─────────────────────────────────────────────
novelRoutes.get("/novels", async (c) => {
  const { actor } = await viewerAccess(c);
  await ensureNovelsEnabled(c.env.DB, actor);
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const category = c.req.query("category") ?? "";
  const origin = c.req.query("origin") ?? "";
  const status = c.req.query("status") ?? "";
  const seriesId = c.req.query("series_id") ?? "";
  const featured = c.req.query("featured") === "1";
  const sort = c.req.query("sort") ?? "hot";
  const limit = pageLimit(c.req.query("limit"));
  const cursor = decodeCursor(c.req.query("cursor"));
  const offset = cursor ? Math.max(0, Math.floor(cursor[0])) : 0;

  const params: unknown[] = [actor?.userId ?? ""];
  const conds = [actor?.staff ? `(n.publication_status = 'published' OR (n.publication_status = 'draft' AND n.id = ?2))` : `n.publication_status = 'published'`];
  if (actor?.staff) params.push(staffPreviewNovelId);
  if (!isSiteOwner(actor)) conds.push(`n.visibility = 'public'`);
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    params.push(like);
    const p = `?${params.length}`;
    conds.push(`(n.title LIKE ${p} ESCAPE '\\' OR n.author_pen_name LIKE ${p} ESCAPE '\\' OR pi.display_name LIKE ${p} ESCAPE '\\' OR n.synopsis LIKE ${p} ESCAPE '\\')`);
  }
  if (category && NOVEL_CATEGORY_KEYS.includes(category as NovelCategoryKey)) {
    params.push(category);
    conds.push(`n.category = ?${params.length}`);
  }
  if (origin === "official" || origin === "fan") {
    params.push(origin);
    conds.push(`n.origin = ?${params.length}`);
  }
  if (status === "ongoing" || status === "completed" || status === "paused") {
    params.push(status);
    conds.push(`n.update_status = ?${params.length}`);
  }
  if (seriesId) {
    params.push(seriesId);
    conds.push(`n.series_id = ?${params.length}`);
  }
  if (featured) conds.push(`n.is_featured = 1`);

  const orderMap: Record<string, string> = {
    hot: `n.is_pinned DESC, n.is_featured DESC, (n.view_count + n.like_count * 5 + n.shelf_count * 8) DESC, COALESCE(n.last_chapter_at, n.published_at, n.created_at) DESC, n.id DESC`,
    updated: `n.is_pinned DESC, COALESCE(n.last_chapter_at, n.published_at, n.created_at) DESC, n.id DESC`,
    new: `n.is_pinned DESC, COALESCE(n.published_at, n.created_at) DESC, n.id DESC`,
    words: `n.is_pinned DESC, n.total_words DESC, n.id DESC`,
  };
  const order = orderMap[sort] ?? orderMap.hot!;
  params.push(limit + 1, offset);
  const rows = await c.env.DB.prepare(
    `${NOVEL_SELECT} WHERE ${conds.join(" AND ")} ORDER BY ${order} LIMIT ?${params.length - 1} OFFSET ?${params.length}`,
  )
    .bind(...params)
    .all<NovelRow>();
  const items = rows.results.slice(0, limit).map((r) => novelView(r, actor?.userId ?? null));
  return ok(c, { items }, 200, {
    next_cursor: rows.results.length > limit ? encodeCursor(offset + limit, "p") : null,
  });
});

// ── 公开：书籍详情与目录 ─────────────────────────────────────────
novelRoutes.get("/novels/:id", async (c) => {
  const { actor } = await viewerAccess(c);
  await ensureNovelsEnabled(c.env.DB, actor);
  const r = await loadNovelRow(c.env.DB, c.req.param("id"), actor?.userId ?? null);
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  const isPrivileged = !!actor && (r.author_user_id === actor.userId || canReadAdminNovels(actor) || staffCanPreviewNovel(actor, r.id, r.publication_status));
  if (r.publication_status !== "published" && !isPrivileged) throw new AppError("RESOURCE_NOT_FOUND");
  const chapters = await c.env.DB.prepare(
    `SELECT id, chapter_no, title, word_count, status, published_at, created_at
     FROM novel_chapters
     WHERE novel_id = ?1 ${r.publication_status === "published" && !isPrivileged ? "AND status = 'published'" : ""}
     ORDER BY chapter_no ASC LIMIT 5000`,
  )
    .bind(r.id)
    .all<{ id: string; chapter_no: number; title: string; word_count: number; status: string; published_at: number | null; created_at: number }>();
  const progress = actor
    ? await c.env.DB.prepare(`SELECT chapter_no, chapter_id, scroll_ratio, updated_at FROM novel_read_progress WHERE user_id = ?1 AND novel_id = ?2`)
        .bind(actor.userId, r.id)
        .first<{ chapter_no: number; chapter_id: string; scroll_ratio: number; updated_at: number }>()
    : null;
  return ok(c, {
    novel: novelView(r, actor?.userId ?? null),
    chapters: chapters.results.map((ch) => ({ ...ch, published_at: iso(ch.published_at), created_at: iso(ch.created_at) })),
    progress: progress ? { ...progress, updated_at: iso(progress.updated_at) } : null,
  });
});

// ── 公开：小说封面图片 ──────────────────────────────────────────
novelRoutes.on(["GET", "HEAD"], "/novels/:id/cover", async (c) => {
  const id = c.req.param("id");
  if (!NOVEL_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const actor = c.get("actor");
  const r = await c.env.DB.prepare(`SELECT publication_status, visibility, author_user_id, cover_key, cover_mime, cover_size FROM novels WHERE id = ?1`)
    .bind(id)
    .first<{ publication_status: string; visibility: string; author_user_id: string; cover_key: string | null; cover_mime: string | null; cover_size: number | null }>();
  if (!r || !r.cover_key || !r.cover_mime || !r.cover_size) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  let publicAccess = false;
  if (r.publication_status === "published") {
    ({ publicAccess } = await viewerAccess(c));
  } else if (!actor || (r.author_user_id !== actor.userId && !canReadAdminNovels(actor) && !staffCanPreviewNovel(actor, id, r.publication_status))) {
    throw new AppError("RESOURCE_NOT_FOUND");
  }
  return serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, r.cover_key, {
    size: r.cover_size,
    mime: r.cover_mime,
    etag: r.cover_key,
    cacheControl:
      r.visibility === "owner_only"
        ? "private, no-store"
        : publicAccess && r.publication_status === "published"
          ? "public, max-age=3600"
          : "private, max-age=600",
  });
});

// ── 公开：章节阅读（附上下章导航与每日去重阅读计数） ────────────────
novelRoutes.get("/novels/:id/chapters/:chapterNo", async (c) => {
  const { actor } = await viewerAccess(c);
  await ensureNovelsEnabled(c.env.DB, actor);
  const novelId = c.req.param("id");
  const chapterNo = Number(c.req.param("chapterNo"));
  if (!NOVEL_ID.test(novelId) || !Number.isInteger(chapterNo) || chapterNo < 1) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const r = await loadNovelRow(db, novelId, actor?.userId ?? null);
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  const isPrivileged = !!actor && (r.author_user_id === actor.userId || canReadAdminNovels(actor) || staffCanPreviewNovel(actor, r.id, r.publication_status));
  if (r.publication_status !== "published" && !isPrivileged) throw new AppError("RESOURCE_NOT_FOUND");

  const ch = await db
    .prepare(`SELECT * FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2`)
    .bind(novelId, chapterNo)
    .first<ChapterRow>();
  if (!ch || (ch.status !== "published" && !isPrivileged)) throw new AppError("RESOURCE_NOT_FOUND");

  const statusFilter = isPrivileged && r.publication_status !== "published" ? "" : "AND status = 'published'";
  const [prevRow, nextRow, countRow] = await Promise.all([
    db.prepare(`SELECT MAX(chapter_no) AS no FROM novel_chapters WHERE novel_id = ?1 AND chapter_no < ?2 ${statusFilter}`).bind(novelId, chapterNo).first<{ no: number | null }>(),
    db.prepare(`SELECT MIN(chapter_no) AS no FROM novel_chapters WHERE novel_id = ?1 AND chapter_no > ?2 ${statusFilter}`).bind(novelId, chapterNo).first<{ no: number | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM novel_chapters WHERE novel_id = ?1 ${statusFilter}`).bind(novelId).first<{ n: number }>(),
  ]);

  if (actor && ch.status === "published") c.executionCtx.waitUntil(markChapterOpened(db, actor.userId, ch.id).catch(() => undefined));
  // 仅对全站公开且已发布书籍与章节计阅读量（每人每天每书计一次）
  if (r.publication_status === "published" && r.visibility === "public" && ch.status === "published") {
    const anonCookie = c.req.header("Cookie")?.match(/(?:__Host-)?wkkw_anon=([A-Za-z0-9_-]+)/)?.[1] ?? clientIp(c) ?? "anon";
    const viewerKey = actor ? `u:${actor.userId}` : `a:${await sha256Hex(anonCookie)}`;
    const now = nowMs();
    const mark = await db
      .prepare(`INSERT OR IGNORE INTO novel_view_marks (novel_id, business_date, viewer_key, created_at) VALUES (?1, ?2, ?3, ?4)`)
      .bind(novelId, businessDate(now), viewerKey, now)
      .run();
    if (mark.meta.changes === 1) {
      await db.prepare(`UPDATE novels SET view_count = view_count + 1 WHERE id = ?1`).bind(novelId).run();
      r.view_count += 1;
    }
  }

  return ok(c, {
    novel: novelView(r, actor?.userId ?? null),
    chapter: {
      id: ch.id,
      chapter_no: ch.chapter_no,
      title: ch.title,
      body_text: ch.body_text,
      author_note: ch.author_note,
      word_count: ch.word_count,
      status: ch.status,
      published_at: iso(ch.published_at),
      updated_at: iso(ch.updated_at),
    },
    prev_chapter_no: prevRow?.no ?? null,
    next_chapter_no: nextRow?.no ?? null,
    total_chapters: countRow?.n ?? 0,
  });
});

// ── 会员：点赞 / 书架 ────────────────────────────────────────────
async function toggleNovelRel(c: Context<AppBindings>, table: "novel_likes" | "novel_bookshelf", on: boolean) {
  const actor = requireUser(c);
  const db = c.env.DB;
  await ensureNovelsEnabled(db, actor);
  const id = c.req.param("id") ?? "";
  if (!NOVEL_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const n = await db
    .prepare(`SELECT id, visibility FROM novels WHERE id = ?1 AND publication_status = 'published'`)
    .bind(id)
    .first<{ id: string; visibility: string }>();
  if (!n || (n.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  await rateLimit(db, `${table}:${actor.userId}`, 120, 60_000);
  if (on) {
    await db.prepare(`INSERT OR IGNORE INTO ${table} (user_id, novel_id, created_at) VALUES (?1, ?2, ?3)`).bind(actor.userId, id, nowMs()).run();
  } else {
    await db.prepare(`DELETE FROM ${table} WHERE user_id = ?1 AND novel_id = ?2`).bind(actor.userId, id).run();
  }
  const counts = await db.prepare(`SELECT like_count, shelf_count FROM novels WHERE id = ?1`).bind(id).first<{ like_count: number; shelf_count: number }>();
  return ok(c, table === "novel_likes" ? { liked: on, like_count: counts?.like_count ?? 0 } : { in_shelf: on, shelf_count: counts?.shelf_count ?? 0 });
}

novelRoutes.put("/novels/:id/like", (c) => toggleNovelRel(c, "novel_likes", true));
novelRoutes.delete("/novels/:id/like", (c) => toggleNovelRel(c, "novel_likes", false));
novelRoutes.put("/novels/:id/shelf", (c) => toggleNovelRel(c, "novel_bookshelf", true));
novelRoutes.delete("/novels/:id/shelf", (c) => toggleNovelRel(c, "novel_bookshelf", false));

// ── 会员：我的书架与阅读进度 ────────────────────────────────────
novelRoutes.get("/me/bookshelf", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  await ensureNovelsEnabled(db, actor);
  const ownerFlag = isSiteOwner(actor) ? 1 : 0;
  const [shelfRows, historyRows] = await Promise.all([
    db
      .prepare(
        `SELECT n.*, pi.display_name AS author_display_name, pi.avatar_asset_id AS author_avatar_asset_id,
                EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = n.author_identity_id AND b.revoked_at IS NULL) AS author_is_official_badge,
                s.title AS series_title, s.slug AS series_slug,
                EXISTS (SELECT 1 FROM novel_likes nl WHERE nl.novel_id = n.id AND nl.user_id = ?1) AS liked,
                1 AS in_shelf,
                nb.created_at AS added_at,
                rp.chapter_no AS read_chapter_no, rp.scroll_ratio AS read_scroll_ratio, rp.updated_at AS read_at
         FROM novel_bookshelf nb
         JOIN novels n ON n.id = nb.novel_id AND n.publication_status = 'published' AND (n.visibility = 'public' OR ?2 = 1)
         JOIN public_identities pi ON pi.id = n.author_identity_id
         LEFT JOIN series s ON s.id = n.series_id
         LEFT JOIN novel_read_progress rp ON rp.user_id = nb.user_id AND rp.novel_id = n.id
         WHERE nb.user_id = ?1
         ORDER BY COALESCE(rp.updated_at, nb.created_at) DESC LIMIT 100`,
      )
      .bind(actor.userId, ownerFlag)
      .all<NovelRow & { added_at: number; read_chapter_no: number | null; read_scroll_ratio: number | null; read_at: number | null }>(),
    db
      .prepare(
        `SELECT n.*, pi.display_name AS author_display_name, pi.avatar_asset_id AS author_avatar_asset_id,
                EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = n.author_identity_id AND b.revoked_at IS NULL) AS author_is_official_badge,
                s.title AS series_title, s.slug AS series_slug,
                EXISTS (SELECT 1 FROM novel_likes nl WHERE nl.novel_id = n.id AND nl.user_id = ?1) AS liked,
                EXISTS (SELECT 1 FROM novel_bookshelf nb WHERE nb.novel_id = n.id AND nb.user_id = ?1) AS in_shelf,
                rp.chapter_no AS read_chapter_no, rp.scroll_ratio AS read_scroll_ratio, rp.updated_at AS read_at,
                nc.title AS read_chapter_title
         FROM novel_read_progress rp
         JOIN novels n ON n.id = rp.novel_id AND n.publication_status = 'published' AND (n.visibility = 'public' OR ?2 = 1)
         JOIN novel_chapters nc ON nc.id = rp.chapter_id
         JOIN public_identities pi ON pi.id = n.author_identity_id
         LEFT JOIN series s ON s.id = n.series_id
         WHERE rp.user_id = ?1
         ORDER BY rp.updated_at DESC LIMIT 30`,
      )
      .bind(actor.userId, ownerFlag)
      .all<NovelRow & { read_chapter_no: number; read_scroll_ratio: number; read_at: number; read_chapter_title: string }>(),
  ]);
  return ok(c, {
    shelf: shelfRows.results.map((r) => ({
      ...novelView(r, actor.userId),
      added_at: iso(r.added_at),
      read_chapter_no: r.read_chapter_no,
      read_scroll_ratio: r.read_scroll_ratio ?? 0,
      read_at: iso(r.read_at),
      has_update: r.last_chapter_no > (r.read_chapter_no ?? 0),
    })),
    history: historyRows.results.map((r) => ({
      ...novelView(r, actor.userId),
      read_chapter_no: r.read_chapter_no,
      read_chapter_title: r.read_chapter_title,
      read_scroll_ratio: r.read_scroll_ratio,
      read_at: iso(r.read_at),
    })),
  });
});

const ProgressBody = z.object({ chapter_no: z.number().int().min(1), scroll_ratio: z.number().min(0).max(1).default(0) }).strict();
novelRoutes.put("/me/novels/:id/progress", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const novelId = c.req.param("id");
  if (!NOVEL_ID.test(novelId)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, ProgressBody);
  const ch = await db
    .prepare(`SELECT nc.id, n.visibility FROM novel_chapters nc JOIN novels n ON n.id = nc.novel_id WHERE nc.novel_id = ?1 AND nc.chapter_no = ?2 AND (nc.status = 'published' OR n.author_user_id = ?3)`)
    .bind(novelId, body.chapter_no, actor.userId)
    .first<{ id: string; visibility: string }>();
  if (!ch || (ch.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  const now = nowMs();
  await db
    .prepare(
      `INSERT INTO novel_read_progress (user_id, novel_id, chapter_no, chapter_id, scroll_ratio, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(user_id, novel_id) DO UPDATE SET chapter_no = excluded.chapter_no, chapter_id = excluded.chapter_id, scroll_ratio = excluded.scroll_ratio, updated_at = excluded.updated_at`,
    )
    .bind(actor.userId, novelId, body.chapter_no, ch.id, body.scroll_ratio, now)
    .run();
  const reward = await onReadProgress(c.env, actor.userId, ch.id, body.scroll_ratio).catch(() => null);
  return ok(c, { saved: true, chapter_no: body.chapter_no, scroll_ratio: body.scroll_ratio, read_reward: reward?.awarded ?? 0 });
});

novelRoutes.get("/me/reader-prefs", async (c) => {
  const actor = requireUser(c);
  const row = await c.env.DB.prepare(`SELECT prefs_json FROM reader_preferences WHERE user_id = ?1`).bind(actor.userId).first<{ prefs_json: string }>();
  let prefs: ReaderPrefs = { ...DEFAULT_READER_PREFS };
  if (row) {
    try {
      const parsed = ReaderPrefsSchema.safeParse(JSON.parse(row.prefs_json));
      if (parsed.success) prefs = parsed.data;
    } catch { /* fallback default */ }
  }
  return ok(c, prefs);
});

novelRoutes.put("/me/reader-prefs", async (c) => {
  const actor = requireUser(c);
  const prefs = await parseJson(c, ReaderPrefsSchema);
  await c.env.DB.prepare(
    `INSERT INTO reader_preferences (user_id, prefs_json, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(user_id) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at`,
  )
    .bind(actor.userId, JSON.stringify(prefs), nowMs())
    .run();
  return ok(c, prefs);
});

// ── 书评 / 章评 ────────────────────────────────────────────────
const COMMENT_SELECT = `
  SELECT cm.id, cm.novel_id, cm.chapter_no, cm.user_id, cm.parent_id, cm.root_id, cm.body_text, cm.is_spoiler, cm.status, cm.is_pinned, cm.reply_count, cm.like_count, cm.created_at,
         pi.display_name, pi.avatar_asset_id,
         EXISTS (SELECT 1 FROM novel_comment_likes l WHERE l.comment_id = cm.id AND l.user_id = ?1) AS liked,
         EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = cm.author_identity_id AND b.revoked_at IS NULL) AS is_official
  FROM novel_comments cm
  JOIN public_identities pi ON pi.id = cm.author_identity_id`;

function commentView(r: CommentRow, viewerId: string | null) {
  const visible = r.status === "published" || (r.status === "pending" && r.user_id === viewerId);
  return {
    id: r.id,
    novel_id: r.novel_id,
    chapter_no: r.chapter_no,
    parent_id: r.parent_id,
    root_id: r.root_id,
    author: {
      display_name: r.status === "deleted" ? "" : r.display_name,
      is_official: r.is_official === 1,
      avatar_url: r.status === "deleted" ? null : avatarUrl(r.avatar_asset_id),
    },
    body_text: visible ? r.body_text : r.status === "deleted" ? "该书评已删除" : "该书评已隐藏",
    is_spoiler: r.is_spoiler === 1,
    status: r.status,
    is_mine: r.user_id === viewerId,
    is_pinned: r.is_pinned === 1,
    reply_count: r.reply_count,
    like_count: r.like_count,
    liked: r.liked === 1,
    created_at: iso(r.created_at),
  };
}

novelRoutes.get("/novels/:id/comments", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  await ensureNovelsEnabled(db, actor);
  const novelId = c.req.param("id");
  if (!NOVEL_ID.test(novelId)) throw new AppError("RESOURCE_NOT_FOUND");
  const n = await db
    .prepare(`SELECT id, visibility FROM novels WHERE id = ?1 AND publication_status = 'published'`)
    .bind(novelId)
    .first<{ id: string; visibility: string }>();
  if (!n || (n.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");

  const sort = c.req.query("sort") === "popular" ? "popular" : "newest";
  const chapterRaw = c.req.query("chapter_no");
  const chapterNo = chapterRaw ? Number(chapterRaw) : null;
  if (chapterRaw !== undefined && (!Number.isInteger(chapterNo) || chapterNo! < 1)) throw new AppError("VALIDATION_FAILED");
  const limit = pageLimit(c.req.query("limit"));
  const cursor = decodeCursor(c.req.query("cursor"));
  const viewer = actor?.userId ?? "";

  const paragraphRaw = c.req.query("paragraph_index");
  const paragraph = paragraphRaw === undefined ? null : Number(paragraphRaw);
  if (paragraphRaw !== undefined && (!/^\d+$/.test(paragraphRaw) || !Number.isSafeInteger(paragraph) || chapterNo === null)) {
    throw new AppError("VALIDATION_FAILED");
  }
  const params: unknown[] = [viewer, novelId];
  let chFilter = "";
  if (chapterNo !== null) {
    params.push(chapterNo);
    chFilter = `AND cm.chapter_no = ?${params.length}`;
  }
  if (paragraph !== null) {
    params.push(paragraph);
    chFilter += ` AND cm.paragraph_index = ?${params.length}`;
    const chapter = await db.prepare("SELECT id FROM novel_chapters WHERE novel_id = ? AND chapter_no = ? AND status = 'published'").bind(novelId, chapterNo).first();
    if (!chapter) throw new AppError("RESOURCE_NOT_FOUND");
  }
  const scopeParams = params.slice();
  let cur = "";
  if (cursor && sort === "newest") {
    params.push(cursor[0], cursor[1]);
    cur = `AND cm.is_pinned = 0 AND (cm.created_at < ?${params.length - 1} OR (cm.created_at = ?${params.length - 1} AND cm.id < ?${params.length}))`;
  }
  params.push(limit + 1);
  const order = sort === "popular" ? "cm.is_pinned DESC, cm.like_count DESC, cm.created_at DESC, cm.id DESC" : "cm.is_pinned DESC, cm.created_at DESC, cm.id DESC";
  const tops = await db
    .prepare(
      `${COMMENT_SELECT} WHERE cm.novel_id = ?2 AND cm.root_id IS NULL ${chFilter}
       AND (cm.status = 'published' OR (cm.status = 'pending' AND cm.user_id = ?1) OR (cm.status = 'deleted' AND cm.reply_count > 0))
       ${cur} ORDER BY ${order} LIMIT ?${params.length}`,
    )
    .bind(...params)
    .all<CommentRow>();

  const items = tops.results.slice(0, limit);
  const out = [];
  for (const t of items) {
    const replies = await db
      .prepare(`${COMMENT_SELECT} WHERE cm.root_id = ?2 AND (cm.status = 'published' OR (cm.status = 'pending' AND cm.user_id = ?1)) ORDER BY cm.created_at LIMIT 20`)
      .bind(viewer, t.id)
      .all<CommentRow>();
    out.push({ ...commentView(t, actor?.userId ?? null), replies: replies.results.map((r) => commentView(r, actor?.userId ?? null)) });
  }
  const total = await db
    .prepare(`SELECT COUNT(*) AS n FROM novel_comments cm WHERE cm.novel_id = ?2 AND cm.status = 'published' ${chFilter}`)
    .bind(...scopeParams)
    .first<{ n: number }>();
  const last = items[items.length - 1];
  return ok(c, { items: out, total: total?.n ?? 0 }, 200, {
    next_cursor: tops.results.length > limit && last && sort === "newest" ? encodeCursor(last.created_at, last.id) : null,
  });
});

const NovelCommentCreate = z
  .object({
    body_text: z.string().trim().min(1, "请输入书评内容"),
    is_spoiler: z.boolean().default(false),
    chapter_no: z.number().int().min(1).nullable().default(null),
    paragraph_index: z.number().int().nonnegative().nullable().default(null),
    parent_id: z.string().min(4).max(64).nullable().default(null),
  })
  .strict()
  .refine((b) => [...b.body_text].length <= 500, { message: "书评最多 500 字", path: ["body_text"] });

novelRoutes.post("/novels/:id/comments", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const novelId = c.req.param("id");
  if (!NOVEL_ID.test(novelId)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, NovelCommentCreate);
  if (body.paragraph_index !== null && (body.chapter_no === null || body.parent_id)) {
    throw new AppError("VALIDATION_FAILED");
  }
  const { values: s } = await loadSettings(db);
  if (!s["novels.enabled"] && !actor.staff) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "novels_disabled" });
  if (!s["community.comments_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "comments_disabled" });
  const n = await db
    .prepare(`SELECT id, visibility FROM novels WHERE id = ?1 AND publication_status = 'published'`)
    .bind(novelId)
    .first<{ id: string; visibility: string }>();
  if (!n || (n.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
  if (u?.muted_until && u.muted_until > nowMs()) throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until) });
  await requireVerifiedEmail(db, actor, "comment", s);
  await enforceMemberLimits(db, actor, "comment", s);

  const now = nowMs();
  if (body.paragraph_index !== null) {
    const chapter = await db.prepare("SELECT body_text FROM novel_chapters WHERE novel_id = ? AND chapter_no = ? AND status = 'published'")
      .bind(novelId, body.chapter_no).first<{ body_text: string }>();
    if (!chapter) throw new AppError("RESOURCE_NOT_FOUND");
    const paragraphs = chapter.body_text.split(/\n+/).map((text) => text.trim()).filter(Boolean);
    if (body.paragraph_index >= paragraphs.length) throw new AppError("VALIDATION_FAILED");
  }
  let rootId: string | null = null;
  let parentAuthor: string | null = null;
  if (body.parent_id) {
    const p = await db
      .prepare(`SELECT id, root_id, user_id, status FROM novel_comments WHERE id = ?1 AND novel_id = ?2`)
      .bind(body.parent_id, novelId)
      .first<{ id: string; root_id: string | null; user_id: string; status: string }>();
    if (!p || p.status !== "published") throw new AppError("RESOURCE_NOT_FOUND");
    rootId = p.root_id ?? p.id;
    parentAuthor = p.user_id;
  }

  const status = actor.staff || s["community.comment_review_mode"] === "post_moderation" ? "published" : "pending";
  const id = newId("ncm");
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO novel_comments (id, novel_id, chapter_no, author_identity_id, user_id, parent_id, root_id, body_text, is_spoiler, status, created_at, updated_at, paragraph_index)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)`,
      )
      .bind(id, novelId, body.chapter_no, actor.identityId, actor.userId, body.parent_id, rootId, body.body_text, body.is_spoiler ? 1 : 0, status, now, body.paragraph_index),
  ];
  if (status === "published") {
    if (rootId) stmts.push(db.prepare(`UPDATE novel_comments SET reply_count = reply_count + 1 WHERE id = ?1`).bind(rootId));
    if (parentAuthor && parentAuthor !== actor.userId) {
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'comment_reply', '有人回复了你的书评', '', '/novels/' || ?3, ?4, ?5)`)
          .bind(newId("ntf"), parentAuthor, novelId, `nreply:${id}`, now),
      );
    }
  }
  await runBatch(db, stmts);
  if (status === "published") c.executionCtx.waitUntil(awardNovelActivity(c.env, actor.userId).catch(() => 0));
  return ok(c, { comment_id: id, status, message: status === "pending" ? "书评已提交，审核通过后公开显示" : "书评已发布" }, 201);
});

async function setNovelCommentLike(c: Context<AppBindings>, on: boolean) {
  const actor = requireUser(c);
  const db = c.env.DB;
  const id = c.req.param("id") ?? "";
  if (!COMMENT_ID.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const cm = await db
    .prepare(`SELECT cm.id, n.visibility FROM novel_comments cm JOIN novels n ON n.id = cm.novel_id WHERE cm.id = ?1 AND cm.status = 'published'`)
    .bind(id)
    .first<{ id: string; visibility: string }>();
  if (!cm || (cm.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  await rateLimit(db, `nclike:${actor.userId}`, 120, 60_000);
  if (on) await db.prepare(`INSERT OR IGNORE INTO novel_comment_likes (user_id, comment_id, created_at) VALUES (?1, ?2, ?3)`).bind(actor.userId, id, nowMs()).run();
  else await db.prepare(`DELETE FROM novel_comment_likes WHERE user_id = ?1 AND comment_id = ?2`).bind(actor.userId, id).run();
  const res = await db.prepare(`SELECT like_count FROM novel_comments WHERE id = ?1`).bind(id).first<{ like_count: number }>();
  return ok(c, { liked: on, like_count: res?.like_count ?? 0 });
}

novelRoutes.put("/novel-comments/:id/like", (c) => setNovelCommentLike(c, true));
novelRoutes.delete("/novel-comments/:id/like", (c) => setNovelCommentLike(c, false));

novelRoutes.delete("/novel-comments/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const cm = await db
    .prepare(`SELECT id, user_id, status, root_id FROM novel_comments WHERE id = ?1`)
    .bind(c.req.param("id"))
    .first<{ id: string; user_id: string; status: string; root_id: string | null }>();
  if (!cm || cm.user_id !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (cm.status === "deleted") return ok(c, { comment_id: cm.id, status: "deleted" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE novel_comments SET status = 'deleted', updated_at = ?2 WHERE id = ?1 AND status != 'deleted'`).bind(cm.id, now),
    ...(cm.status === "published" && cm.root_id ? [db.prepare(`UPDATE novel_comments SET reply_count = MAX(reply_count - 1, 0) WHERE id = ?1`).bind(cm.root_id)] : []),
  ]);
  return ok(c, { comment_id: cm.id, status: "deleted" });
});

// ── 会员创作投稿：/me/novels ────────────────────────────────────
async function assertCanFanPublish(db: D1Database, actor: Actor) {
  const { values: s } = await loadSettings(db);
  if (!s["novels.enabled"] && !actor.staff) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "novels_disabled", user_message: "小说专区暂未开放" });
  if (!s["novels.fan_publish_enabled"] && !actor.staff) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "novel_fan_publish_disabled", user_message: "暂未开放会员投稿小说" });
  if (!actor.staff) {
    const u = await db.prepare(`SELECT muted_until FROM users WHERE id = ?1`).bind(actor.userId).first<{ muted_until: number | null }>();
    if (u?.muted_until && u.muted_until > nowMs()) {
      throw new AppError("PERMISSION_DENIED", { reason: "muted", until: iso(u.muted_until), user_message: `你已被禁言至 ${new Date(u.muted_until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}` });
    }
    await requireVerifiedEmail(db, actor, "novel", s);
    await enforceMemberLimits(db, actor, "novel", s);
  }
  return s;
}

async function loadOwnNovel(db: D1Database, actor: Actor, novelId: string) {
  const r = await loadNovelRow(db, novelId, actor.userId);
  if (r.author_user_id !== actor.userId) throw new AppError("RESOURCE_NOT_FOUND");
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

novelRoutes.get("/me/novels", async (c) => {
  const actor = requireUser(c);
  const rows = await c.env.DB.prepare(
    `${NOVEL_SELECT} WHERE n.author_user_id = ?2 AND n.publication_status != 'archived' AND (n.visibility = 'public' OR ?3 = 1) ORDER BY n.updated_at DESC LIMIT 100`,
  )
    .bind(actor.userId, actor.userId, isSiteOwner(actor) ? 1 : 0)
    .all<NovelRow>();
  return ok(c, rows.results.map((r) => novelView(r, actor.userId)));
});

novelRoutes.post("/me/novels", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const s = await assertCanFanPublish(db, actor);
  const body = await parseJson(c, NovelCreateSchema);
  await assertSeriesRef(db, body.series_id, true);
  const now = nowMs();
  if (!actor.staff) {
    const dayStart = Date.parse(`${businessDate(now)}T00:00:00+08:00`);
    const today = await db.prepare(`SELECT COUNT(*) AS n FROM novels WHERE author_user_id = ?1 AND origin = 'fan' AND created_at >= ?2`).bind(actor.userId, dayStart).first<{ n: number }>();
    const max = s["limits.novel_per_day"];
    if ((today?.n ?? 0) >= max) throw new AppError("RATE_LIMITED", { reason: "daily_novel_limit", max, user_message: `每人每天最多新建 ${max} 本小说，明天再来吧` });
  }
  const id = newId("nv");
  const autoPub = !!actor.staff || s["novels.review_mode"] === "post_moderation";
  const pubStatus = !body.submit ? "draft" : autoPub ? "published" : "pending";
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO novels (id, origin, author_user_id, author_identity_id, author_pen_name, title, synopsis, category, tags_json, series_id, update_status, publication_status, published_at, created_at, updated_at)
         VALUES (?1, 'fan', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)`,
      )
      .bind(id, actor.userId, actor.identityId, body.author_pen_name, body.title, body.synopsis, body.category, JSON.stringify(body.tags), body.series_id, body.update_status, pubStatus, pubStatus === "published" ? now : null, now),
    auditStmt(db, { actor, action: "novel.fan_create", targetType: "novel", targetId: id, after: { title: body.title, status: pubStatus }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, novelView(await loadNovelRow(db, id, actor.userId), actor.userId), 201);
});

novelRoutes.patch("/me/novels/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const s = await assertCanFanPublish(db, actor);
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "suspended" || r.publication_status === "archived") {
    throw new AppError("INVALID_STATE_TRANSITION", { user_message: "当前小说已被下架或撤回，无法编辑" });
  }
  const body = await parseJson(c, NovelPatchSchema);
  if (body.series_id !== undefined) await assertSeriesRef(db, body.series_id, true);
  const nextTitle = body.title ?? r.title;
  const nextSyn = body.synopsis ?? r.synopsis;
  const nextPen = body.author_pen_name ?? r.author_pen_name;
  const nextCat = body.category ?? r.category;
  const nextTags = body.tags !== undefined ? JSON.stringify(body.tags) : r.tags_json;
  const nextSeries = body.series_id !== undefined ? body.series_id : r.series_id;
  const nextUpdate = body.update_status ?? r.update_status;
  let nextPub = r.publication_status;
  let nextReject = r.reject_reason;
  let nextPubAt = r.published_at;
  const now = nowMs();
  if (body.submit === true && r.publication_status !== "published") {
    const autoPub = !!actor.staff || s["novels.review_mode"] === "post_moderation";
    nextPub = autoPub ? "published" : "pending";
    nextReject = null;
    if (nextPub === "published" && !nextPubAt) nextPubAt = now;
  }
  await runBatch(db, [
    db
      .prepare(
        `UPDATE novels SET title = ?2, synopsis = ?3, author_pen_name = ?4, category = ?5, tags_json = ?6, series_id = ?7, update_status = ?8,
                publication_status = ?9, reject_reason = ?10, published_at = ?11, version = version + 1, updated_at = ?12
         WHERE id = ?1 ${body.expected_version ? "AND version = ?13" : ""}`,
      )
      .bind(r.id, nextTitle, nextSyn, nextPen, nextCat, nextTags, nextSeries, nextUpdate, nextPub, nextReject, nextPubAt, now, ...(body.expected_version ? [body.expected_version] : [])),
    guardChanged(db, "VERSION_CONFLICT"),
  ]);
  return ok(c, novelView(await loadNovelRow(db, r.id, actor.userId), actor.userId));
});

// 作者（或可发布内容的工作人员）开关本作品的 AI 续写
novelRoutes.put("/me/novels/:id/ai-continue", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const body = await parseJson(c, z.object({ enabled: z.boolean() }).strict());
  const r = await loadNovelRow(db, c.req.param("id") ?? "", actor.userId);
  const canStaff = !!actor.staff && decide(actor, "content.publish").allowed;
  if (r.author_user_id !== actor.userId && !canStaff) throw new AppError("RESOURCE_NOT_FOUND");
  await db.prepare(`UPDATE novels SET ai_continue_enabled = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.enabled ? 1 : 0, nowMs()).run();
  return ok(c, { ai_continue_enabled: body.enabled });
});

novelRoutes.put("/me/novels/:id/cover", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  await assertCanFanPublish(db, actor);
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "suspended" || r.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION");
  await saveNovelCover(c, r, MAX_FAN_COVER);
  return ok(c, novelView(await loadNovelRow(db, r.id, actor.userId), actor.userId));
});

novelRoutes.delete("/me/novels/:id", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "archived") return ok(c, { id: r.id, status: "archived" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE novels SET publication_status = 'archived', is_pinned = 0, version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(r.id, now),
    auditStmt(db, { actor, action: "novel.fan_withdraw", targetType: "novel", targetId: r.id, before: { status: r.publication_status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id: r.id, status: "archived" });
});

novelRoutes.get("/me/novels/:id/chapters", async (c) => {
  const actor = requireUser(c);
  const r = await loadOwnNovel(db(c), actor, c.req.param("id") ?? "");
  const rows = await c.env.DB.prepare(
    `SELECT id, novel_id, chapter_no, title, author_note, word_count, status, reject_reason, published_at, version, created_at, updated_at
     FROM novel_chapters WHERE novel_id = ?1 ORDER BY chapter_no ASC LIMIT 5000`,
  )
    .bind(r.id)
    .all<Omit<ChapterRow, "body_text">>();
  return ok(c, { novel: novelView(r, actor.userId), chapters: rows.results.map((ch) => ({ ...ch, published_at: iso(ch.published_at), created_at: iso(ch.created_at), updated_at: iso(ch.updated_at) })) });
});

novelRoutes.get("/me/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT * FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, c.req.param("id")).first<ChapterRow>();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  return ok(c, { ...ch, published_at: iso(ch.published_at), created_at: iso(ch.created_at), updated_at: iso(ch.updated_at) });
});

novelRoutes.post("/me/novels/:id/chapters", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const s = await assertCanFanPublish(db, actor);
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "suspended" || r.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION", { user_message: "当前小说已被下架或撤回，无法添加章节" });
  const body = await parseJson(c, ChapterCreateSchema, 180_000);
  const now = nowMs();
  const autoPub = !!actor.staff || s["novels.review_mode"] === "post_moderation";
  const status: "draft" | "pending" | "published" = !body.submit ? "draft" : autoPub ? "published" : "pending";

  let chNo = body.chapter_no;
  if (chNo !== undefined) {
    const dup = await db.prepare(`SELECT id FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2`).bind(r.id, chNo).first();
    if (dup) throw new AppError("VALIDATION_FAILED", [{ path: "chapter_no", message: `第 ${chNo} 章已存在`, code: "duplicate" }]);
  } else {
    const maxRow = await db.prepare(`SELECT COALESCE(MAX(chapter_no), 0) AS m FROM novel_chapters WHERE novel_id = ?1`).bind(r.id).first<{ m: number }>();
    chNo = (maxRow?.m ?? 0) + 1;
  }

  const chId = newId("nc");
  const wc = countWords(body.body_text);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO novel_chapters (id, novel_id, chapter_no, title, body_text, author_note, word_count, status, published_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
      )
      .bind(chId, r.id, chNo, body.title, body.body_text, body.author_note, wc, status, status === "published" ? now : null, now),
  ];
  if (body.submit) {
    if (autoPub && r.publication_status !== "published") {
      stmts.push(db.prepare(`UPDATE novels SET publication_status = 'published', reject_reason = NULL, published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
    } else if (!autoPub && (r.publication_status === "draft" || r.publication_status === "rejected")) {
      stmts.push(db.prepare(`UPDATE novels SET publication_status = 'pending', reject_reason = NULL, updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
    }
  }
  await runBatch(db, stmts);
  if (status === "published") await refreshNovelStats(db, r.id, now);
  return ok(c, { id: chId, chapter_no: chNo, title: body.title, word_count: wc, status }, 201);
});

novelRoutes.post("/me/novels/:id/chapters/batch", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const s = await assertCanFanPublish(db, actor);
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "suspended" || r.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION");
  const body = await parseJson(c, ChapterBatchSchema, 512 * 1024);
  const now = nowMs();
  const autoPub = !!actor.staff || s["novels.review_mode"] === "post_moderation";
  const status: "draft" | "pending" | "published" = !body.submit ? "draft" : autoPub ? "published" : "pending";
  const created = await insertChaptersBatch(db, r.id, body.chapters, status, now);
  if (body.submit) {
    if (autoPub && r.publication_status !== "published") {
      await db.prepare(`UPDATE novels SET publication_status = 'published', reject_reason = NULL, published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE id = ?1`).bind(r.id, now).run();
    } else if (!autoPub && (r.publication_status === "draft" || r.publication_status === "rejected")) {
      await db.prepare(`UPDATE novels SET publication_status = 'pending', reject_reason = NULL, updated_at = ?2 WHERE id = ?1`).bind(r.id, now).run();
    }
  }
  return ok(c, { imported: created.length, chapters: created }, 201);
});

novelRoutes.patch("/me/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const s = await assertCanFanPublish(db, actor);
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  if (r.publication_status === "suspended" || r.publication_status === "archived") throw new AppError("INVALID_STATE_TRANSITION");
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT * FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first<ChapterRow>();
  if (!ch || ch.status === "hidden") throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, ChapterPatchSchema, 180_000);
  if (body.chapter_no !== undefined && body.chapter_no !== ch.chapter_no) {
    const dup = await db.prepare(`SELECT id FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2 AND id != ?3`).bind(r.id, body.chapter_no, cid).first();
    if (dup) throw new AppError("VALIDATION_FAILED", [{ path: "chapter_no", message: `第 ${body.chapter_no} 章已存在`, code: "duplicate" }]);
  }
  const nextBody = body.body_text ?? ch.body_text;
  const nextTitle = body.title ?? ch.title;
  const nextNote = body.author_note ?? ch.author_note;
  const nextNo = body.chapter_no ?? ch.chapter_no;
  const wc = countWords(nextBody);
  const now = nowMs();
  const autoPub = !!actor.staff || s["novels.review_mode"] === "post_moderation";
  let nextStatus = ch.status;
  let nextPubAt = ch.published_at;
  if (body.submit === true) {
    nextStatus = autoPub ? "published" : "pending";
    if (nextStatus === "published" && !nextPubAt) nextPubAt = now;
  } else if (body.submit === false) {
    nextStatus = "draft";
  } else if (ch.status === "published" && !autoPub && (body.body_text !== undefined || body.title !== undefined)) {
    nextStatus = "pending";
  }
  await db
    .prepare(
      `UPDATE novel_chapters SET chapter_no = ?2, title = ?3, body_text = ?4, author_note = ?5, word_count = ?6, status = ?7, reject_reason = NULL, published_at = ?8, version = version + 1, updated_at = ?9 WHERE id = ?1`,
    )
    .bind(cid, nextNo, nextTitle, nextBody, nextNote, wc, nextStatus, nextPubAt, now)
    .run();
  await refreshNovelStats(db, r.id, now);
  return ok(c, { id: cid, chapter_no: nextNo, title: nextTitle, word_count: wc, status: nextStatus });
});

async function ensureChapterHasNoAiHistory(db: D1Database, chapterId: string) {
  const history = await db.prepare(
    `SELECT 1 FROM ai_threads WHERE chapter_id = ?1 UNION ALL SELECT 1 FROM ai_continuations WHERE chapter_id = ?1 LIMIT 1`,
  ).bind(chapterId).first();
  if (history) throw new AppError("INVALID_STATE_TRANSITION", { user_message: "本章有关联的 AI 续写记录，请联系管理员隐藏章节，以保留读者的续写。" });
}

novelRoutes.delete("/me/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const r = await loadOwnNovel(db, actor, c.req.param("id") ?? "");
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT id FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  await ensureChapterHasNoAiHistory(db, cid);
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM novel_read_progress WHERE chapter_id = ?1`).bind(cid),
    db.prepare(`DELETE FROM novel_chapter_reads WHERE chapter_id = ?1`).bind(cid),
    db.prepare(`DELETE FROM novel_chapters WHERE id = ?1`).bind(cid),
  ]);
  await refreshNovelStats(db, r.id, now);
  return ok(c, { deleted: true });
});

function db(c: Context<AppBindings>) {
  return c.env.DB;
}

// ── 后台：小说管理 / 审核 / TXT 批量导入 / 书评管理 ───────────────
adminNovelRoutes.get("/novels", async (c) => {
  const actor = requireStaff(c);
  if (!canReadAdminNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const status = c.req.query("status") ?? "all";
  const origin = c.req.query("origin") ?? "all";
  const q = (c.req.query("q") ?? "").trim().slice(0, 60);
  const params: unknown[] = [actor.userId];
  const conds: string[] = [];
  if (!isSiteOwner(actor)) conds.push(`n.visibility = 'public'`);
  if (["draft", "pending", "published", "rejected", "suspended"].includes(status)) {
    params.push(status);
    conds.push(`n.publication_status = ?${params.length}`);
  } else {
    conds.push(`n.publication_status != 'archived'`);
  }
  if (origin === "official" || origin === "fan") {
    params.push(origin);
    conds.push(`n.origin = ?${params.length}`);
  }
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    const p = `?${params.length}`;
    conds.push(`(n.title LIKE ${p} ESCAPE '\\' OR n.author_pen_name LIKE ${p} ESCAPE '\\' OR pi.display_name LIKE ${p} ESCAPE '\\')`);
  }
  const rows = await c.env.DB.prepare(
    `${NOVEL_SELECT} WHERE ${conds.join(" AND ")}
     ORDER BY (n.publication_status = 'pending') DESC, n.is_pinned DESC, n.updated_at DESC LIMIT 200`,
  )
    .bind(...params)
    .all<NovelRow>();
  const pendingChs = await c.env.DB.prepare(`SELECT novel_id, COUNT(*) AS n FROM novel_chapters WHERE status = 'pending' GROUP BY novel_id`).all<{ novel_id: string; n: number }>();
  const pendingMap = new Map(pendingChs.results.map((x) => [x.novel_id, x.n]));
  return ok(c, rows.results.map((r) => ({ ...novelView(r, actor.userId), pending_chapter_count: pendingMap.get(r.id) ?? 0 })));
});

adminNovelRoutes.post("/novels", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const body = await parseJson(c, AdminNovelCreateSchema);
  if (body.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("PERMISSION_DENIED");
  await assertSeriesRef(db, body.series_id, false);
  const now = nowMs();
  const id = newId("nv");
  const canPub = decide(actor, "content.publish").allowed || canModerateNovels(actor);
  const pubStatus = !body.submit ? "draft" : canPub ? "published" : "pending";
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO novels (id, origin, author_user_id, author_identity_id, author_pen_name, title, synopsis, category, tags_json, series_id, update_status, publication_status, visibility, published_at, created_at, updated_at)
         VALUES (?1, 'official', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)`,
      )
      .bind(id, actor.userId, actor.identityId, body.author_pen_name, body.title, body.synopsis, body.category, JSON.stringify(body.tags), body.series_id, body.update_status, pubStatus, body.visibility, pubStatus === "published" ? now : null, now),
    auditStmt(db, { actor, action: "novel.official_create", targetType: "novel", targetId: id, after: { title: body.title, status: pubStatus, visibility: body.visibility }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, novelView(await loadNovelRow(db, id, actor.userId), actor.userId), 201);
});

adminNovelRoutes.get("/novels/:id", async (c) => {
  const actor = requireStaff(c);
  if (!canReadAdminNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const r = await loadAdminNovelRow(c.env.DB, c.req.param("id") ?? "", actor);
  const chs = await c.env.DB.prepare(
    `SELECT id, novel_id, chapter_no, title, author_note, word_count, status, reject_reason, published_at, version, created_at, updated_at
     FROM novel_chapters WHERE novel_id = ?1 ORDER BY chapter_no ASC LIMIT 5000`,
  )
    .bind(r.id)
    .all<Omit<ChapterRow, "body_text">>();
  return ok(c, {
    novel: novelView(r, actor.userId),
    chapters: chs.results.map((ch) => ({ ...ch, published_at: iso(ch.published_at), created_at: iso(ch.created_at), updated_at: iso(ch.updated_at) })),
  });
});

adminNovelRoutes.patch("/novels/:id", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const body = await parseJson(c, AdminNovelPatchSchema);
  if (body.visibility !== undefined && body.visibility !== r.visibility && !isSiteOwner(actor)) {
    throw new AppError("PERMISSION_DENIED");
  }
  if (
    ((body.author_link_url !== undefined && body.author_link_url !== r.author_link_url) ||
      (body.author_link_note !== undefined && body.author_link_note !== r.author_link_note)) &&
    !isSiteOwner(actor)
  ) {
    throw new AppError("PERMISSION_DENIED");
  }
  if (body.origin !== undefined && body.origin !== r.origin && !isSiteOwner(actor) && !canModerateNovels(actor)) {
    throw new AppError("PERMISSION_DENIED");
  }
  if (body.series_id !== undefined) await assertSeriesRef(db, body.series_id, false);
  const now = nowMs();
  const canPub = decide(actor, "content.publish").allowed || canModerateNovels(actor);
  let nextPub = r.publication_status;
  let nextPubAt = r.published_at;
  if (body.submit === true && r.publication_status !== "published") {
    nextPub = canPub ? "published" : "pending";
    if (nextPub === "published" && !nextPubAt) nextPubAt = now;
  }
  const nextVis = body.visibility ?? r.visibility;
  const nextAdult = body.is_adult !== undefined ? (body.is_adult ? 1 : 0) : r.is_adult;
  await runBatch(db, [
    db
      .prepare(
        `UPDATE novels SET title = ?2, synopsis = ?3, author_pen_name = ?4, category = ?5, tags_json = ?6, series_id = ?7, update_status = ?8,
                publication_status = ?9, visibility = ?10, published_at = ?11, version = version + 1, updated_at = ?12,
                author_link_url = ?13, author_link_note = ?14, origin = ?15, is_adult = ?16
         WHERE id = ?1`,
      )
      .bind(
        r.id,
        body.title ?? r.title,
        body.synopsis ?? r.synopsis,
        body.author_pen_name ?? r.author_pen_name,
        body.category ?? r.category,
        body.tags !== undefined ? JSON.stringify(body.tags) : r.tags_json,
        body.series_id !== undefined ? body.series_id : r.series_id,
        body.update_status ?? r.update_status,
        nextPub,
        nextVis,
        nextPubAt,
        now,
        body.author_link_url ?? r.author_link_url,
        body.author_link_note ?? r.author_link_note,
        body.origin ?? r.origin,
        nextAdult,
      ),
    auditStmt(db, { actor, action: "novel.admin_update", targetType: "novel", targetId: r.id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, novelView(await loadNovelRow(db, r.id, actor.userId), actor.userId));
});

/** 代会员发布：作者改成某位会员（作品算在他名下、显示在他的主页）；或只改笔名（外部作者，作品仍挂官方） */
adminNovelRoutes.patch("/novels/:id/author", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const body = await parseJson(c, z.object({ member: z.string().trim().max(64).default(""), pen_name: z.string().trim().max(40).default("") }).strict());
  if (!body.member && !body.pen_name) throw new AppError("VALIDATION_FAILED", [{ path: "member", message: "请填写会员或笔名", code: "required" }]);
  const m = body.member ? await resolveMember(db, body.member) : null;
  const now = nowMs();
  await runBatch(db, [
    m
      ? db.prepare(`UPDATE novels SET author_user_id = ?2, author_identity_id = ?3, author_pen_name = ?4, origin = 'fan', version = version + 1, updated_at = ?5 WHERE id = ?1`).bind(r.id, m.user_id, m.identity_id, body.pen_name, now)
      : db.prepare(`UPDATE novels SET author_pen_name = ?2, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.pen_name, now),
    auditStmt(db, { actor, action: "novel.author_changed", targetType: "novel", targetId: r.id, before: { author_user_id: r.author_user_id, pen_name: r.author_pen_name }, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, novelView(await loadNovelRow(db, r.id, actor.userId), actor.userId));
});

adminNovelRoutes.put("/novels/:id/cover", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const r = await loadAdminNovelRow(c.env.DB, c.req.param("id") ?? "", actor);
  await saveNovelCover(c, r, MAX_ADMIN_COVER);
  return ok(c, novelView(await loadNovelRow(c.env.DB, r.id, actor.userId), actor.userId));
});

adminNovelRoutes.get("/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireStaff(c);
  if (!canReadAdminNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const r = await loadAdminNovelRow(c.env.DB, c.req.param("id") ?? "", actor);
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await c.env.DB.prepare(`SELECT * FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first<ChapterRow>();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  return ok(c, { ...ch, published_at: iso(ch.published_at), created_at: iso(ch.created_at), updated_at: iso(ch.updated_at) });
});

adminNovelRoutes.post("/novels/:id/chapters", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const body = await parseJson(c, ChapterCreateSchema, 180_000);
  const now = nowMs();
  const canPub = decide(actor, "content.publish").allowed || canModerateNovels(actor);
  const status: "draft" | "pending" | "published" = !body.submit ? "draft" : canPub ? "published" : "pending";
  let chNo = body.chapter_no;
  if (chNo !== undefined) {
    const dup = await db.prepare(`SELECT id FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2`).bind(r.id, chNo).first();
    if (dup) throw new AppError("VALIDATION_FAILED", [{ path: "chapter_no", message: `第 ${chNo} 章已存在`, code: "duplicate" }]);
  } else {
    const maxRow = await db.prepare(`SELECT COALESCE(MAX(chapter_no), 0) AS m FROM novel_chapters WHERE novel_id = ?1`).bind(r.id).first<{ m: number }>();
    chNo = (maxRow?.m ?? 0) + 1;
  }
  const chId = newId("nc");
  const wc = countWords(body.body_text);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO novel_chapters (id, novel_id, chapter_no, title, body_text, author_note, word_count, status, published_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
      )
      .bind(chId, r.id, chNo, body.title, body.body_text, body.author_note, wc, status, status === "published" ? now : null, now),
  ];
  if (status === "published" && r.publication_status !== "published") {
    stmts.push(db.prepare(`UPDATE novels SET publication_status = 'published', published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
  }
  await runBatch(db, stmts);
  if (status === "published") await refreshNovelStats(db, r.id, now);
  return ok(c, { id: chId, chapter_no: chNo, title: body.title, word_count: wc, status }, 201);
});

adminNovelRoutes.post("/novels/:id/chapters/batch", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const body = await parseJson(c, ChapterBatchSchema, 512 * 1024);
  const now = nowMs();
  const canPub = decide(actor, "content.publish").allowed || canModerateNovels(actor);
  const status: "draft" | "pending" | "published" = !body.submit ? "draft" : canPub ? "published" : "pending";
  const created = await insertChaptersBatch(db, r.id, body.chapters, status, now);
  if (status === "published" && r.publication_status !== "published") {
    await db.prepare(`UPDATE novels SET publication_status = 'published', published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE id = ?1`).bind(r.id, now).run();
  }
  return ok(c, { imported: created.length, chapters: created }, 201);
});

adminNovelRoutes.patch("/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT * FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first<ChapterRow>();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, ChapterPatchSchema, 180_000);
  if (body.chapter_no !== undefined && body.chapter_no !== ch.chapter_no) {
    const dup = await db.prepare(`SELECT id FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2 AND id != ?3`).bind(r.id, body.chapter_no, cid).first();
    if (dup) throw new AppError("VALIDATION_FAILED", [{ path: "chapter_no", message: `第 ${body.chapter_no} 章已存在`, code: "duplicate" }]);
  }
  const nextBody = body.body_text ?? ch.body_text;
  const nextTitle = body.title ?? ch.title;
  const nextNote = body.author_note ?? ch.author_note;
  const nextNo = body.chapter_no ?? ch.chapter_no;
  const wc = countWords(nextBody);
  const now = nowMs();
  const canPub = decide(actor, "content.publish").allowed || canModerateNovels(actor);
  let nextStatus = ch.status;
  let nextPubAt = ch.published_at;
  if (body.submit === true) {
    nextStatus = canPub ? "published" : "pending";
    if (nextStatus === "published" && !nextPubAt) nextPubAt = now;
  } else if (body.submit === false) {
    nextStatus = "draft";
  }
  await db
    .prepare(
      `UPDATE novel_chapters SET chapter_no = ?2, title = ?3, body_text = ?4, author_note = ?5, word_count = ?6, status = ?7, published_at = ?8, version = version + 1, updated_at = ?9 WHERE id = ?1`,
    )
    .bind(cid, nextNo, nextTitle, nextBody, nextNote, wc, nextStatus, nextPubAt, now)
    .run();
  await refreshNovelStats(db, r.id, now);
  return ok(c, { id: cid, chapter_no: nextNo, title: nextTitle, word_count: wc, status: nextStatus });
});

adminNovelRoutes.delete("/novels/:id/chapters/:chapterId", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["content.draft.write", "novel.manage"], { modes: ["all", "scope", "addon"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT id FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  await ensureChapterHasNoAiHistory(db, cid);
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM novel_read_progress WHERE chapter_id = ?1`).bind(cid),
    db.prepare(`DELETE FROM novel_chapter_reads WHERE chapter_id = ?1`).bind(cid),
    db.prepare(`DELETE FROM novel_chapters WHERE id = ?1`).bind(cid),
  ]);
  await refreshNovelStats(db, r.id, now);
  return ok(c, { deleted: true });
});

const NovelModBody = z
  .object({
    action: z.enum(["approve", "reject", "suspend", "restore", "pin", "unpin", "feature", "unfeature", "set_public", "set_owner_only"]),
    reason: z.string().trim().min(1, "请填写原因").max(200),
  })
  .strict();

adminNovelRoutes.post("/novels/:id/moderation", async (c) => {
  const actor = requireStaff(c);
  if (!canModerateNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const body = await parseJson(c, NovelModBody);
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [];
  let nextPub = r.publication_status;
  let nextVis = r.visibility;
  switch (body.action) {
    case "approve":
      stmts.push(
        db.prepare(`UPDATE novels SET publication_status = 'published', reject_reason = NULL, published_at = COALESCE(published_at, ?2), version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(r.id, now),
        db.prepare(`UPDATE novel_chapters SET status = 'published', reject_reason = NULL, published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE novel_id = ?1 AND status = 'pending'`).bind(r.id, now),
      );
      if (r.origin === "fan" && r.author_user_id !== actor.userId) {
        stmts.push(
          db
            .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你的小说已通过审核', ?3, '/novels/' || ?4, ?5, ?6)`)
            .bind(newId("ntf"), r.author_user_id, `《${r.title}》及待审章节已公开发布`, r.id, `nv-approved:${r.id}:${now}`, now),
        );
      }
      nextPub = "published";
      break;
    case "reject":
      stmts.push(
        db.prepare(`UPDATE novels SET publication_status = 'rejected', reject_reason = ?2, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.reason, now),
        db.prepare(`UPDATE novel_chapters SET status = 'rejected', reject_reason = ?2, updated_at = ?3 WHERE novel_id = ?1 AND status = 'pending'`).bind(r.id, body.reason, now),
      );
      if (r.origin === "fan" && r.author_user_id !== actor.userId) {
        stmts.push(
          db
            .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', '你的小说未通过审核', ?3, '/me/novels/' || ?4, ?5, ?6)`)
            .bind(newId("ntf"), r.author_user_id, `原因：${body.reason}`, r.id, `nv-rejected:${r.id}:${now}`, now),
        );
      }
      nextPub = "rejected";
      break;
    case "suspend":
      stmts.push(db.prepare(`UPDATE novels SET publication_status = 'suspended', is_pinned = 0, version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
      nextPub = "suspended";
      break;
    case "restore":
      stmts.push(db.prepare(`UPDATE novels SET publication_status = 'published', reject_reason = NULL, published_at = COALESCE(published_at, ?2), version = version + 1, updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
      nextPub = "published";
      break;
    case "pin":
    case "unpin":
      stmts.push(db.prepare(`UPDATE novels SET is_pinned = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.action === "pin" ? 1 : 0, now));
      break;
    case "feature":
    case "unfeature":
      stmts.push(db.prepare(`UPDATE novels SET is_featured = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, body.action === "feature" ? 1 : 0, now));
      break;
    case "set_public":
    case "set_owner_only":
      if (!isSiteOwner(actor)) throw new AppError("PERMISSION_DENIED");
      nextVis = body.action === "set_public" ? "public" : "owner_only";
      stmts.push(db.prepare(`UPDATE novels SET visibility = ?2, version = version + 1, updated_at = ?3 WHERE id = ?1`).bind(r.id, nextVis, now));
      break;
  }
  stmts.push(
    auditStmt(db, {
      actor,
      action: `novel.${body.action}`,
      targetType: "novel",
      targetId: r.id,
      before: { status: r.publication_status, visibility: r.visibility },
      after: { status: nextPub, visibility: nextVis },
      reason: body.reason,
      requestId: c.get("requestId"),
      at: now,
    }),
  );
  await runBatch(db, stmts);
  if (body.action === "approve" || body.action === "restore") await refreshNovelStats(db, r.id, now);
  return ok(c, novelView(await loadNovelRow(db, r.id, actor.userId), actor.userId));
});

const ChapterModBody = z.object({ action: z.enum(["approve", "reject", "hide", "restore"]), reason: z.string().trim().min(1).max(200) }).strict();
adminNovelRoutes.post("/novels/:id/chapters/:chapterId/moderation", async (c) => {
  const actor = requireStaff(c);
  if (!canModerateNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const cid = c.req.param("chapterId");
  if (!CHAPTER_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT * FROM novel_chapters WHERE id = ?1 AND novel_id = ?2`).bind(cid, r.id).first<ChapterRow>();
  if (!ch) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, ChapterModBody);
  const now = nowMs();
  const nextStatus = body.action === "approve" || body.action === "restore" ? "published" : body.action === "reject" ? "rejected" : "hidden";
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`UPDATE novel_chapters SET status = ?2, reject_reason = ?3, published_at = CASE WHEN ?2 = 'published' THEN COALESCE(published_at, ?4) ELSE published_at END, updated_at = ?4 WHERE id = ?1`)
      .bind(cid, nextStatus, nextStatus === "rejected" ? body.reason : null, now),
    auditStmt(db, { actor, action: `novel_chapter.${body.action}`, targetType: "novel_chapter", targetId: cid, before: { status: ch.status }, after: { status: nextStatus }, reason: body.reason, requestId: c.get("requestId"), at: now }),
  ];
  if (nextStatus === "published" && r.publication_status === "pending") {
    stmts.push(db.prepare(`UPDATE novels SET publication_status = 'published', published_at = COALESCE(published_at, ?2), updated_at = ?2 WHERE id = ?1`).bind(r.id, now));
  }
  if (r.origin === "fan" && r.author_user_id !== actor.userId && (body.action === "approve" || body.action === "reject")) {
    stmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?5, ?6, ?7)`)
        .bind(
          newId("ntf"),
          r.author_user_id,
          body.action === "approve" ? "你的章节已通过审核" : "你的章节未通过审核",
          body.action === "approve" ? `《${r.title}》第 ${ch.chapter_no} 章已发布` : `《${r.title}》第 ${ch.chapter_no} 章原因：${body.reason}`,
          body.action === "approve" ? `/novels/${r.id}/read/${ch.chapter_no}` : `/me/novels/${r.id}`,
          `nc-${body.action}:${cid}:${now}`,
          now,
        ),
    );
  }
  await runBatch(db, stmts);
  await refreshNovelStats(db, r.id, now);
  return ok(c, { id: cid, status: nextStatus });
});

adminNovelRoutes.delete("/novels/:id", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "content.delete", { modes: ["all"] });
  const db = c.env.DB;
  const r = await loadAdminNovelRow(db, c.req.param("id") ?? "", actor);
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`DELETE FROM novel_comment_likes WHERE comment_id IN (SELECT id FROM novel_comments WHERE novel_id = ?1)`).bind(r.id),
    db.prepare(`UPDATE novel_comments SET parent_id = NULL, root_id = NULL WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_comments WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_read_progress WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_bookshelf WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_likes WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_view_marks WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novel_chapters WHERE novel_id = ?1`).bind(r.id),
    db.prepare(`DELETE FROM novels WHERE id = ?1`).bind(r.id),
    auditStmt(db, { actor, action: "novel.delete", targetType: "novel", targetId: r.id, before: { title: r.title, origin: r.origin }, reason: "彻底删除小说", requestId: c.get("requestId"), at: now }),
  ]);
  if (r.cover_key) await c.env.MEDIA_BUCKET.delete(r.cover_key).catch(() => undefined);
  return ok(c, { deleted: true });
});

// ── 后台：书评审核 ─────────────────────────────────────────────
adminNovelRoutes.get("/novel-comments", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "novel.manage"], { modes: ["all", "addon", "readonly"] });
  const status = c.req.query("status") ?? "pending";
  if (!["pending", "published", "hidden", "rejected"].includes(status)) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `SELECT cm.id, cm.novel_id, cm.chapter_no, cm.body_text, cm.is_spoiler, cm.status, cm.is_pinned, cm.created_at,
            pi.display_name, u.login_name, u.id AS user_id, n.title AS novel_title
     FROM novel_comments cm
     JOIN public_identities pi ON pi.id = cm.author_identity_id
     JOIN users u ON u.id = cm.user_id
     JOIN novels n ON n.id = cm.novel_id
     WHERE cm.status = ?1 AND (?2 = 1 OR n.visibility = 'public')
     ORDER BY cm.created_at ${status === "pending" ? "ASC" : "DESC"} LIMIT 100`,
  )
    .bind(status, isSiteOwner(actor) ? 1 : 0)
    .all<{ created_at: number } & Record<string, unknown>>();
  return ok(c, rows.results.map((r) => ({ ...r, created_at: iso(r.created_at) })));
});

const NovelCommentMod = z.object({ action: z.enum(["approve", "reject", "hide", "restore", "pin", "unpin"]), reason: z.string().trim().min(1).max(200) }).strict();
const CM_TRANSITIONS: Record<string, { from: string[]; to: string | null }> = {
  approve: { from: ["pending"], to: "published" },
  reject: { from: ["pending"], to: "rejected" },
  hide: { from: ["published"], to: "hidden" },
  restore: { from: ["hidden", "rejected"], to: "published" },
  pin: { from: ["published"], to: null },
  unpin: { from: ["published"], to: null },
};

adminNovelRoutes.post("/novel-comments/:id/moderation", async (c) => {
  const actor = requireStaff(c);
  requireAnyPermission(actor, ["community.moderate", "novel.manage"], { modes: ["all", "addon"] });
  const db = c.env.DB;
  const cid = c.req.param("id");
  if (!COMMENT_ID.test(cid)) throw new AppError("RESOURCE_NOT_FOUND");
  const body = await parseJson(c, NovelCommentMod);
  const cm = await db
    .prepare(
      `SELECT cm.id, cm.status, cm.user_id, cm.root_id, cm.parent_id, cm.novel_id, n.visibility
       FROM novel_comments cm JOIN novels n ON n.id = cm.novel_id WHERE cm.id = ?1`,
    )
    .bind(cid)
    .first<{ id: string; status: string; user_id: string; root_id: string | null; parent_id: string | null; novel_id: string; visibility: string }>();
  if (!cm || (cm.visibility === "owner_only" && !isSiteOwner(actor))) throw new AppError("RESOURCE_NOT_FOUND");
  const tr = CM_TRANSITIONS[body.action]!;
  if (!tr.from.includes(cm.status)) throw new AppError("INVALID_STATE_TRANSITION");
  const now = nowMs();
  const stmts: D1PreparedStatement[] = [];
  if (tr.to) {
    stmts.push(db.prepare(`UPDATE novel_comments SET status = ?2, updated_at = ?3 WHERE id = ?1 AND status = ?4`).bind(cm.id, tr.to, now, cm.status), guardChanged(db, "VERSION_CONFLICT"));
    if (tr.to === "published") {
      if (cm.root_id) stmts.push(db.prepare(`UPDATE novel_comments SET reply_count = reply_count + 1 WHERE id = ?1`).bind(cm.root_id));
      if (cm.parent_id) {
        const p = await db.prepare(`SELECT user_id FROM novel_comments WHERE id = ?1`).bind(cm.parent_id).first<{ user_id: string }>();
        if (p && p.user_id !== cm.user_id) {
          stmts.push(
            db
              .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'comment_reply', '有人回复了你的书评', '', '/novels/' || ?3, ?4, ?5)`)
              .bind(newId("ntf"), p.user_id, cm.novel_id, `nreply:${cm.id}`, now),
          );
        }
      }
    }
    if (cm.status === "published" && cm.root_id) stmts.push(db.prepare(`UPDATE novel_comments SET reply_count = MAX(reply_count - 1, 0) WHERE id = ?1`).bind(cm.root_id));
    if (body.action === "reject") {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, event_key, created_at) VALUES (?1, ?2, 'comment_rejected', '你的书评未通过审核', ?3, ?4, ?5)`).bind(newId("ntf"), cm.user_id, `原因：${body.reason}`, `nrejected:${cm.id}`, now),
      );
    }
  } else {
    stmts.push(db.prepare(`UPDATE novel_comments SET is_pinned = ?2, updated_at = ?3 WHERE id = ?1`).bind(cm.id, body.action === "pin" ? 1 : 0, now));
  }
  stmts.push(auditStmt(db, { actor, action: `novel_comment.${body.action}`, targetType: "novel_comment", targetId: cm.id, before: { status: cm.status }, after: { status: tr.to ?? cm.status }, reason: body.reason, requestId: c.get("requestId"), at: now }));
  await runBatch(db, stmts);
  return ok(c, { comment_id: cm.id, status: tr.to ?? cm.status });
});

