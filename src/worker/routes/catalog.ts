import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, ok } from "../lib/http";
import { loadSettings, viewerAccess } from "../services/settings";
import { iso } from "../lib/time";
import { fanMetaView } from "../services/content";

/**
 * 观众目录。P0 为邀请制预览（site.public_access=false）：全部目录接口要求登录。
 * 只返回已发布版本；不返回草稿、私有存储 key、假播放数。
 */
export const catalogRoutes = new Hono<AppBindings>();

const EPISODE_SELECT = `
  SELECT e.id AS episode_id, e.content_id, e.season_no, e.episode_no, e.display_title, r.title, r.synopsis, r.access_mode,
         c.published_at, v.duration_ms, v.width, v.height
  FROM episodes e JOIN contents c ON c.id = e.content_id
  JOIN content_revisions r ON r.id = c.published_revision_id
  LEFT JOIN media_versions v ON v.id = r.media_version_id
  WHERE c.publication_status = 'published'`;

type EpRow = Record<string, unknown> & { published_at: number };
const epView = (r: EpRow) => ({ ...r, published_at: iso(r.published_at) });

catalogRoutes.get("/home", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const series = await db
    .prepare(
      `SELECT s.id, s.slug, s.title, s.synopsis, s.update_status, s.planned_episode_count,
              (SELECT COUNT(*) FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published') AS published_count,
              (SELECT e.id FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published' ORDER BY e.season_no, e.episode_no LIMIT 1) AS first_episode_id,
              (SELECT e.content_id FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published' ORDER BY e.season_no, e.episode_no LIMIT 1) AS first_content_id,
              (SELECT COUNT(*) FROM series_follows f WHERE f.series_id = s.id) AS follower_count,
              (SELECT COUNT(*) FROM contents x WHERE x.primary_series_id = s.id AND x.kind = 'official_extra' AND x.publication_status = 'published') AS extra_count,
              (SELECT x.id FROM contents x WHERE x.primary_series_id = s.id AND x.kind = 'official_extra' AND x.publication_status = 'published' ORDER BY x.published_at DESC LIMIT 1) AS first_extra_id
       FROM series s WHERE s.visibility = 'visible' ORDER BY s.sort_order, s.created_at LIMIT 50`,
    )
    .all<{ id: string; published_count: number; extra_count: number; first_extra_id: string | null; first_content_id: string | null } & Record<string, unknown>>();
  // 只有花絮、还没有正片的作品（如「武凯凯武的日常」）也列出；封面用最新一支花絮
  const visible = series.results
    .filter((s) => s.published_count > 0 || s.extra_count > 0)
    .map((s) => ({ ...s, first_content_id: s.first_content_id ?? s.first_extra_id }));
  const hero = visible.find((s) => s.published_count > 0) ?? visible[0] ?? null;
  const latest = await db
    .prepare(`${EPISODE_SELECT} AND e.series_id IN (SELECT id FROM series WHERE visibility = 'visible') ORDER BY c.published_at DESC LIMIT 12`)
    .all<EpRow>();
  const progress = await db
    .prepare(
      `SELECT wp.content_id, wp.position_ms, wp.duration_ms, e.id AS episode_id, e.episode_no, s.title AS series_title
       FROM watch_progress wp JOIN contents c ON c.id = wp.content_id AND c.publication_status = 'published'
       JOIN episodes e ON e.content_id = c.id JOIN series s ON s.id = e.series_id AND s.visibility = 'visible'
       WHERE wp.user_id = ?1 ORDER BY wp.updated_at DESC LIMIT 6`,
    )
    .bind(actor?.userId ?? "")
    .all();
  return ok(c, { hero, series: visible, latest_episodes: latest.results.map(epView), continue_watching: actor ? progress.results : [] });
});

async function loadVisibleSeries(db: D1Database, where: string, value: string) {
  const s = await db
    .prepare(`SELECT id, slug, title, synopsis, update_status, planned_episode_count FROM series WHERE ${where} = ?1 AND visibility = 'visible'`)
    .bind(value)
    .first<{ id: string } & Record<string, unknown>>();
  if (!s) throw new AppError("RESOURCE_NOT_FOUND");
  return s;
}

catalogRoutes.get("/series/by-slug/:slug", async (c) => {
  await viewerAccess(c);
  const s = await loadVisibleSeries(c.env.DB, "slug", c.req.param("slug"));
  const n = await c.env.DB.prepare(`SELECT COUNT(*) AS n, MAX(e.episode_no) AS latest FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = ?1 AND c.publication_status = 'published'`)
    .bind(s.id)
    .first<{ n: number; latest: number | null }>();
  return ok(c, { ...s, published_episode_count: n?.n ?? 0, latest_episode_no: n?.latest ?? null });
});

catalogRoutes.get("/series/:id/episodes", async (c) => {
  await viewerAccess(c);
  const s = await loadVisibleSeries(c.env.DB, "id", c.req.param("id"));
  const rows = await c.env.DB.prepare(`${EPISODE_SELECT} AND e.series_id = ?1 ORDER BY e.season_no, e.episode_no LIMIT 500`).bind(s.id).all<EpRow>();
  return ok(c, rows.results.map(epView));
});

catalogRoutes.get("/episodes/:id", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const ep = await db
    .prepare(`${EPISODE_SELECT} AND e.id = ?1 AND e.series_id IN (SELECT id FROM series WHERE visibility = 'visible')`)
    .bind(c.req.param("id"))
    .first<EpRow & { content_id: string; season_no: number; episode_no: number }>();
  if (!ep) throw new AppError("RESOURCE_NOT_FOUND");
  const series = await db.prepare(`SELECT s.id, s.slug, s.title, s.update_status FROM series s JOIN episodes e ON e.series_id = s.id WHERE e.id = ?1`).bind(c.req.param("id")).first<{ id: string }>();
  const [prev, next, progress] = await db.batch([
    db.prepare(`${EPISODE_SELECT} AND e.series_id = ?1 AND (e.season_no < ?2 OR (e.season_no = ?2 AND e.episode_no < ?3)) ORDER BY e.season_no DESC, e.episode_no DESC LIMIT 1`).bind(series!.id, ep.season_no, ep.episode_no),
    db.prepare(`${EPISODE_SELECT} AND e.series_id = ?1 AND (e.season_no > ?2 OR (e.season_no = ?2 AND e.episode_no > ?3)) ORDER BY e.season_no, e.episode_no LIMIT 1`).bind(series!.id, ep.season_no, ep.episode_no),
    db.prepare(`SELECT position_ms, duration_ms FROM watch_progress WHERE user_id = ?1 AND content_id = ?2`).bind(actor?.userId ?? "", ep.content_id),
  ]);
  return ok(c, {
    episode: epView(ep),
    series,
    previous_episode_id: (prev!.results[0] as { episode_id?: string } | undefined)?.episode_id ?? null,
    next_episode_id: (next!.results[0] as { episode_id?: string } | undefined)?.episode_id ?? null,
    progress: progress!.results[0] ?? null,
    playback_hint: ep.access_mode === "member" ? "entitlement_required" : ep.access_mode !== "public" && !actor ? "login_required" : "available",
  });
});


/**
 * 刷剧推荐流：可见作品的已发布正片，按作品顺序、集数顺序排列（连续剧情按官方顺序前进，不插入无关推荐）。
 * 返回互动计数与当前用户的点赞/追剧状态，供全屏竖滑播放使用。
 */
catalogRoutes.get("/feed", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  let seriesId = c.req.query("series_id");
  if (seriesId && !/^ser_[a-z0-9]{10,40}$/.test(seriesId)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_series" });
  // content_id：单支影片的分享链接，返回它所属作品的整条刷剧流（前端从这一支开始播放）
  const contentId = c.req.query("content_id");
  if (contentId) {
    if (!/^ct_[a-z0-9]{10,40}$/.test(contentId)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_content" });
    const ct = await db
      .prepare(`SELECT c.primary_series_id FROM contents c JOIN series s ON s.id = c.primary_series_id AND s.visibility = 'visible' WHERE c.id = ?1 AND c.publication_status = 'published' AND c.kind IN ('official_episode','official_extra')`)
      .bind(contentId)
      .first<{ primary_series_id: string }>();
    if (!ct) throw new AppError("RESOURCE_NOT_FOUND");
    seriesId = ct.primary_series_id;
  }
  // 未登录访客看到的推荐流完全相同：在边缘节点缓存 15 秒，人多时不必每人都查一次数据库
  const cache = !actor && typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${new URL(c.req.url).origin}/__edge/feed?series_id=${seriesId ?? ""}`);
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => undefined);
    if (hit) return new Response(hit.body, { status: 200, headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store", "X-Edge-Cache": "HIT" } });
  }
  // 每个作品：先正片（按季、集），再官方幕后/预告/花絮（已发布且有就绪影片，新的在前）
  const common = `c.published_at, r.title, r.synopsis, r.access_mode, v.duration_ms, v.width, v.height, c.extra_type,
              s.id AS series_id, s.slug AS series_slug, s.title AS series_title, s.update_status, s.planned_episode_count,
              (SELECT COUNT(*) FROM episodes e2 JOIN contents c2 ON c2.id = e2.content_id WHERE e2.series_id = s.id AND c2.publication_status = 'published') AS series_published_count,
              COALESCE(t.like_count, 0) AS like_count, t.id AS target_id,
              (SELECT COUNT(*) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS comment_count,
              EXISTS (SELECT 1 FROM likes l WHERE l.target_id = t.id AND l.user_id = ?1) AS liked,
              EXISTS (SELECT 1 FROM series_follows f WHERE f.series_id = s.id AND f.user_id = ?1) AS following,
              (SELECT COUNT(*) FROM series_follows f WHERE f.series_id = s.id) AS follower_count,
              COALESCE((SELECT st.views FROM content_stats st WHERE st.content_id = c.id), 0) AS views,
              COALESCE((SELECT st.shares FROM content_stats st WHERE st.content_id = c.id), 0) AS shares,
              s.sort_order AS _s1, s.created_at AS _s2`;
  const rows = await db
    .prepare(
      `SELECT 'episode' AS kind, e.id AS episode_id, e.content_id, e.episode_no, ${common}, 0 AS _g, e.season_no AS _k1, e.episode_no AS _k2
       FROM episodes e JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published'
       JOIN content_revisions r ON r.id = c.published_revision_id
       JOIN media_versions v ON v.id = r.media_version_id AND v.processing_status = 'ready'
       JOIN series s ON s.id = e.series_id AND s.visibility = 'visible'
       LEFT JOIN interaction_targets t ON t.content_id = c.id
       WHERE (?2 = '' OR s.id = ?2)
       UNION ALL
       SELECT 'extra' AS kind, NULL AS episode_id, c.id AS content_id, 0 AS episode_no, ${common}, 1 AS _g, -COALESCE(c.published_at, 0) AS _k1, 0 AS _k2
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       JOIN media_versions v ON v.id = r.media_version_id AND v.processing_status = 'ready'
       JOIN series s ON s.id = c.primary_series_id AND s.visibility = 'visible'
       LEFT JOIN interaction_targets t ON t.content_id = c.id
       WHERE c.kind = 'official_extra' AND c.publication_status = 'published' AND (?2 = '' OR s.id = ?2)
       ORDER BY _s1, _s2, _g, _k1, _k2 LIMIT 200`,
    )
    .bind(actor?.userId ?? "", seriesId ?? "")
    .all<Record<string, unknown> & { liked: number; following: number }>();
  const res = ok(c, {
    items: rows.results.map(({ _s1, _s2, _g, _k1, _k2, ...r }) => ({ ...r, liked: r.liked === 1, following: r.following === 1 })),
    viewer: actor ? { logged_in: true } : { logged_in: false },
  });
  if (cache) {
    const put = res
      .clone()
      .text()
      .then((body) => cache.put(cacheKey, new Response(body, { headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "public, max-age=15" } })))
      .catch(() => undefined);
    try {
      c.executionCtx.waitUntil(put);
    } catch {
      await put;
    }
  }
  return res;
});

/**
 * 发现：已发布的粉丝二创（全屏竖滑）。sort=latest|hot；featured=1 只看首页精选；id=<content> 定位单件作品。
 */
catalogRoutes.get("/discover", async (c) => {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  const sort = c.req.query("sort") === "hot" ? "hot" : "latest";
  const featured = c.req.query("featured") === "1";
  const one = c.req.query("id");
  if (one && !/^ct_[a-z0-9]{10,40}$/.test(one)) throw new AppError("VALIDATION_FAILED");
  const { values } = await loadSettings(db);
  const w = values["kpi.weights"];
  const rows = await db
    .prepare(
      `SELECT 'fan_work' AS kind, c.id AS content_id, NULL AS episode_id, 0 AS episode_no, r.title, r.body_text AS synopsis, r.access_mode,
              v.duration_ms, v.width, v.height, pi.display_name AS author, pi.id AS author_identity_id, r.external_url, c.featured_at, c.published_at,
              r.source_episodes, r.spoiler_upto, r.warning_tags,
              (SELECT pi2.display_name FROM fan_collaborators fc JOIN users u2 ON u2.id = fc.user_id JOIN public_identities pi2 ON pi2.id = u2.default_identity_id WHERE fc.content_id = c.id AND fc.status = 'accepted') AS co_author,
              (SELECT u2.default_identity_id FROM fan_collaborators fc JOIN users u2 ON u2.id = fc.user_id WHERE fc.content_id = c.id AND fc.status = 'accepted') AS co_author_identity_id,
              s.id AS series_id, s.slug AS series_slug, s.title AS series_title, s.update_status, s.planned_episode_count,
              (SELECT COUNT(*) FROM episodes e2 JOIN contents c2 ON c2.id = e2.content_id WHERE e2.series_id = s.id AND c2.publication_status = 'published') AS series_published_count,
              COALESCE(t.like_count, 0) AS like_count, COALESCE(st.views, 0) AS views, COALESCE(st.shares, 0) AS shares,
              (SELECT COUNT(*) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS comment_count,
              EXISTS (SELECT 1 FROM likes l WHERE l.target_id = t.id AND l.user_id = ?1) AS liked,
              EXISTS (SELECT 1 FROM series_follows f WHERE f.series_id = s.id AND f.user_id = ?1) AS following,
              (SELECT COUNT(*) FROM series_follows f WHERE f.series_id = s.id) AS follower_count
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       JOIN media_versions v ON v.id = r.media_version_id AND v.processing_status = 'ready'
       JOIN public_identities pi ON pi.id = c.author_identity_id
       LEFT JOIN series s ON s.id = c.primary_series_id
       LEFT JOIN interaction_targets t ON t.content_id = c.id
       LEFT JOIN content_stats st ON st.content_id = c.id
       WHERE c.kind = 'fan_work' AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')
         AND (?2 = 0 OR c.featured_at IS NOT NULL OR (COALESCE(st.views,0) >= 5 AND COALESCE(t.like_count,0) >= 1)) AND (?3 = '' OR c.id = ?3)
       ORDER BY ${sort === "hot" ? "(COALESCE(st.views,0) * ?4 + COALESCE(t.like_count,0) * ?5 + COALESCE(st.shares,0) * ?6) DESC," : featured ? "c.featured_at DESC," : ""} c.published_at DESC LIMIT 100`,
    )
    .bind(...[actor?.userId ?? "", featured ? 1 : 0, one ?? "", ...(sort === "hot" ? [w.views, w.likes, w.shares] : [])])
    .all<Record<string, unknown> & { liked: number; following: number; featured_at: number | null; published_at: number; source_episodes: string | null; spoiler_upto: number | null; warning_tags: string | null }>();
  return ok(c, { items: rows.results.map((r) => ({ ...r, ...fanMetaView(r), liked: r.liked === 1, following: r.following === 1, featured: !!r.featured_at || (Number(r.views) >= 5 && Number(r.like_count) >= 1), featured_at: undefined, published_at: iso(r.published_at) })) });
});


/**
 * 封面图：已发布内容当前版本的 poster.jpg（转码时生成）。只读已登记的 poster 资源，不拼接任意 R2 key。
 * 边缘缓存 30 天（键含不可变的媒体版本存储路径），浏览器缓存 1 小时。
 */
catalogRoutes.get("/contents/:id/poster", async (c) => {
  await viewerAccess(c);
  const id = c.req.param("id");
  if (!/^ct_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const res = await c.env.DB.prepare(
    `SELECT mr.storage_key, mr.mime FROM contents c
     JOIN content_revisions r ON r.id = c.published_revision_id
     JOIN media_resources mr ON mr.media_version_id = r.media_version_id AND mr.resource_type = 'poster' AND mr.uploaded_at IS NOT NULL
     LEFT JOIN series s ON s.id = c.primary_series_id
     WHERE c.id = ?1 AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible') LIMIT 1`,
  )
    .bind(id)
    .first<{ storage_key: string; mime: string }>();
  if (!res) throw new AppError("RESOURCE_NOT_FOUND");
  const headers = { "Content-Type": res.mime || "image/jpeg", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" };
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`${new URL(c.req.url).origin}/__edge/poster/${encodeURIComponent(res.storage_key)}`);
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return new Response(hit.body, { headers: { ...headers, "X-Edge-Cache": "HIT" } });
  const obj = await c.env.MEDIA_BUCKET.get(res.storage_key);
  if (!obj) throw new AppError("RESOURCE_NOT_FOUND");
  const buf = await obj.arrayBuffer();
  if (cache) {
    const put = cache.put(key, new Response(buf, { headers: { "Content-Type": headers["Content-Type"], "Cache-Control": "public, max-age=2592000" } })).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(put);
    } catch {
      await put;
    }
  }
  return new Response(buf, { headers: { ...headers, "X-Edge-Cache": "MISS" } });
});
