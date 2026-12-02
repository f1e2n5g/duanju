import type { Env } from "../env";

/**
 * 搜索引擎收录（robots.txt、sitemap.xml、页面 <head> 标签）。
 *
 * 安全边界：
 * - 只输出「可见作品 + 已发布集数」的公开信息（标题、简介、封面地址），与匿名访客在公开观看下能看到的一致。
 * - 收录白名单只有 /、/series、/series/:slug、/watch/:id；其余页面（后台、个人、社区、登录）一律 noindex。
 * - 写进 HTML 的文字全部转义；JSON-LD 转义 `<`，不能借作品标题注入标记。
 * - robots.txt 只是礼貌约定，不是权限；真正的访问控制仍由会话和接口权限负责。
 */

export type AiPolicy = "allow_all" | "allow_search_only" | "block_all";
export interface SeoConfig {
  indexable: boolean; // 收录开关 且 公开观看
  ai: AiPolicy;
  description: string;
  google: string;
  baidu: string;
  bing: string;
  analytics: AnalyticsConfig;
}
/** 第三方统计与广告（ID 已在后台设置时按格式校验） */
export interface AnalyticsConfig {
  ga4: string;
  tongji: string;
  clarity: string;
  adsense: string;
}

const SITE_NAME = "武凯凯武主群";
const TTL_MS = 30_000;
let cache: { v: SeoConfig; at: number } | null = null;
export function invalidateSeoCache() {
  cache = null;
}

export async function loadSeo(env: Env): Promise<SeoConfig> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS && now >= cache.at) return cache.v;
  const rows = await env.DB.prepare(
    `SELECT key, value_json FROM site_settings WHERE key IN ('site.public_access','seo.indexing_enabled','seo.ai_crawlers','seo.site_description','seo.google_verification','seo.baidu_verification','seo.bing_verification','analytics.ga4_id','analytics.baidu_tongji_id','analytics.clarity_id','ads.adsense_client')`,
  ).all<{ key: string; value_json: string }>();
  const m = new Map(rows.results.map((r) => [r.key, JSON.parse(r.value_json) as unknown]));
  const str = (k: string) => (typeof m.get(k) === "string" ? (m.get(k) as string) : "");
  const ai = str("seo.ai_crawlers");
  const v: SeoConfig = {
    indexable: m.get("seo.indexing_enabled") === true && m.get("site.public_access") === true,
    ai: ai === "allow_search_only" || ai === "block_all" ? ai : "allow_all",
    description: str("seo.site_description"),
    google: str("seo.google_verification"),
    baidu: str("seo.baidu_verification"),
    bing: str("seo.bing_verification"),
    analytics: { ga4: str("analytics.ga4_id"), tongji: str("analytics.baidu_tongji_id"), clarity: str("analytics.clarity_id"), adsense: str("ads.adsense_client") },
  };
  cache = { v, at: now };
  return v;
}

// —— robots.txt ——

/** 抓内容拿去训练模型的爬虫 */
const AI_TRAINING_BOTS = [
  "GPTBot", "ClaudeBot", "anthropic-ai", "CCBot", "Google-Extended", "Applebot-Extended", "Bytespider",
  "meta-externalagent", "FacebookBot", "cohere-ai", "cohere-training-data-crawler", "Diffbot", "Amazonbot",
  "PanguBot", "Timpibot", "img2dataset", "Omgilibot", "AI2Bot",
];
/** AI 搜索／问答时实时引用并附链接的爬虫 */
const AI_SEARCH_BOTS = ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User", "DuckAssistBot", "MistralAI-User"];

/** 渲染页面需要的匿名只读接口（Google 会执行脚本，挡掉这些接口就看不到内容） */
const RENDER_APIS = ["/api/v1/site", "/api/v1/home", "/api/v1/series/", "/api/v1/episodes/", "/api/v1/contents/"];
const PRIVATE_PATHS = ["/api/", "/media/", "/uploads/", "/admin", "/me", "/settings/", "/notifications", "/following", "/submit", "/login", "/register", "/forgot-password", "/invite", "/setup/", "/mfa", "/community", "/discover", "/posts/", "/rewards", "/weekly", "/u/", "/oauth/", "/novels"];

export function robotsTxt(env: Env, seo: SeoConfig): string {
  const origin = env.PUBLIC_SITE_ORIGIN.replace(/\/$/, "");
  if (!seo.indexable) return "User-agent: *\nDisallow: /\n";
  const lines = ["# " + SITE_NAME, "User-agent: *", "Allow: /$", "Allow: /series", "Allow: /watch/"];
  for (const p of RENDER_APIS) lines.push(`Allow: ${p}`);
  for (const p of PRIVATE_PATHS) lines.push(`Disallow: ${p}`);
  const blocked = seo.ai === "block_all" ? [...AI_TRAINING_BOTS, ...AI_SEARCH_BOTS] : seo.ai === "allow_search_only" ? AI_TRAINING_BOTS : [];
  if (blocked.length) {
    lines.push("");
    for (const b of blocked) lines.push(`User-agent: ${b}`);
    lines.push("Disallow: /");
  }
  lines.push("", `Sitemap: ${origin}/sitemap.xml`, "");
  return lines.join("\n");
}

// —— sitemap.xml ——

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const day = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().slice(0, 10) : null);

export async function sitemapXml(env: Env): Promise<string> {
  const origin = env.PUBLIC_SITE_ORIGIN.replace(/\/$/, "");
  const db = env.DB;
  const [series, eps] = await db.batch([
    db.prepare(
      `SELECT s.slug, MAX(c.published_at) AS last FROM series s
       JOIN episodes e ON e.series_id = s.id JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published'
       WHERE s.visibility = 'visible' GROUP BY s.id ORDER BY s.sort_order, s.created_at LIMIT 500`,
    ),
    db.prepare(
      `SELECT e.id, c.published_at AS last FROM episodes e
       JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published'
       JOIN series s ON s.id = e.series_id AND s.visibility = 'visible'
       ORDER BY s.sort_order, e.season_no, e.episode_no LIMIT 20000`,
    ),
  ]);
  const sRows = series!.results as { slug: string; last: number | null }[];
  const eRows = eps!.results as { id: string; last: number | null }[];
  const newest = Math.max(0, ...sRows.map((r) => r.last ?? 0));
  const url = (loc: string, last: number | null, freq: string, pri: string) =>
    `  <url><loc>${xmlEsc(origin + loc)}</loc>${day(last) ? `<lastmod>${day(last)}</lastmod>` : ""}<changefreq>${freq}</changefreq><priority>${pri}</priority></url>`;
  const body = [
    url("/", newest || null, "daily", "1.0"),
    url("/series", newest || null, "daily", "0.8"),
    ...sRows.map((r) => url(`/series/${encodeURIComponent(r.slug)}`, r.last, "daily", "0.9")),
    ...eRows.map((r) => url(`/watch/${encodeURIComponent(r.id)}`, r.last, "weekly", "0.7")),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body.join("\n")}\n</urlset>\n`;
}

// —— 页面 <head> ——

export interface PageMeta {
  indexable: boolean;
  status: number;
  title: string;
  description: string;
  canonical: string | null;
  image: string | null;
  ogType: string;
  jsonLd: unknown | null;
  links: { href: string; text: string }[]; // 无脚本时可见的链接（百度蜘蛛基本不执行脚本）
  verification: { google: string; baidu: string; bing: string } | null;
  analytics?: AnalyticsConfig;
}

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return [...t].length > n ? [...t].slice(0, n - 1).join("") + "…" : t;
};

const NOINDEX: Omit<PageMeta, "title" | "description"> = { indexable: false, status: 200, canonical: null, image: null, ogType: "website", jsonLd: null, links: [], verification: null };

export async function pageMeta(env: Env, path: string, seo: SeoConfig): Promise<PageMeta> {
  const origin = env.PUBLIC_SITE_ORIGIN.replace(/\/$/, "");
  const desc = seo.description || `${SITE_NAME}官方短剧平台`;
  const base = { ...NOINDEX, title: SITE_NAME, description: desc };
  if (!seo.indexable) return base;
  const db = env.DB;
  const poster = (contentId: string | null | undefined) => (contentId ? `${origin}/api/v1/contents/${contentId}/poster` : null);

  if (path === "/" || path === "/series") {
    const rows = await db
      .prepare(
        `SELECT s.slug, s.title,
                (SELECT e.content_id FROM episodes e JOIN contents c ON c.id = e.content_id WHERE e.series_id = s.id AND c.publication_status = 'published' ORDER BY e.season_no, e.episode_no LIMIT 1) AS first_content
         FROM series s WHERE s.visibility = 'visible' ORDER BY s.sort_order, s.created_at LIMIT 50`,
      )
      .all<{ slug: string; title: string; first_content: string | null }>();
    const list = rows.results.filter((r) => r.first_content);
    const home = path === "/";
    return {
      ...base,
      indexable: true,
      title: home ? SITE_NAME : `全部作品 - ${SITE_NAME}`,
      canonical: origin + path,
      image: poster(list[0]?.first_content),
      links: list.map((r) => ({ href: `/series/${encodeURIComponent(r.slug)}`, text: r.title })),
      verification: home ? { google: seo.google, baidu: seo.baidu, bing: seo.bing } : null,
      jsonLd: home
        ? { "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: origin + "/", description: desc, inLanguage: "zh-CN" }
        : { "@context": "https://schema.org", "@type": "ItemList", itemListElement: list.map((r, i) => ({ "@type": "ListItem", position: i + 1, url: `${origin}/series/${encodeURIComponent(r.slug)}`, name: r.title })) },
    };
  }

  let m = /^\/series\/([^/]{1,120})$/.exec(path);
  if (m) {
    let slug: string;
    try {
      slug = decodeURIComponent(m[1]!);
    } catch {
      return { ...base, status: 404 };
    }
    const s = await db.prepare(`SELECT id, slug, title, synopsis FROM series WHERE slug = ?1 AND visibility = 'visible'`).bind(slug).first<{ id: string; slug: string; title: string; synopsis: string | null }>();
    if (!s) return { ...base, status: 404, title: `页面不存在 - ${SITE_NAME}` };
    const eps = await db
      .prepare(
        `SELECT e.id, e.episode_no, e.display_title, e.content_id FROM episodes e JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published'
         WHERE e.series_id = ?1 ORDER BY e.season_no, e.episode_no LIMIT 500`,
      )
      .bind(s.id)
      .all<{ id: string; episode_no: number; display_title: string | null; content_id: string }>();
    if (!eps.results.length) return { ...base, title: `${s.title} - ${SITE_NAME}` };
    const url = `${origin}/series/${encodeURIComponent(s.slug)}`;
    const d = clip(s.synopsis || `${s.title}，共 ${eps.results.length} 集，在${SITE_NAME}在线观看。`, 150);
    return {
      ...base,
      indexable: true,
      title: `${s.title} - ${SITE_NAME}`,
      description: d,
      canonical: url,
      image: poster(eps.results[0]!.content_id),
      ogType: "video.tv_show",
      links: eps.results.map((e) => ({ href: `/watch/${e.id}`, text: `第${e.episode_no}集${e.display_title ? " " + e.display_title : ""}` })),
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "TVSeries",
        name: s.title,
        description: d,
        url,
        image: poster(eps.results[0]!.content_id),
        numberOfEpisodes: eps.results.length,
        inLanguage: "zh-CN",
      },
    };
  }

  m = /^\/watch\/(ep_[a-z0-9]{10,40})$/.exec(path);
  if (m) {
    const e = await db
      .prepare(
        `SELECT e.id, e.episode_no, e.display_title, e.content_id, r.title, r.synopsis, c.published_at, v.duration_ms, s.slug, s.title AS series_title
         FROM episodes e JOIN contents c ON c.id = e.content_id AND c.publication_status = 'published'
         JOIN content_revisions r ON r.id = c.published_revision_id
         LEFT JOIN media_versions v ON v.id = r.media_version_id
         JOIN series s ON s.id = e.series_id AND s.visibility = 'visible'
         WHERE e.id = ?1`,
      )
      .bind(m[1])
      .first<{ id: string; episode_no: number; display_title: string | null; content_id: string; title: string | null; synopsis: string | null; published_at: number | null; duration_ms: number | null; slug: string; series_title: string }>();
    if (!e) return { ...base, status: 404, title: `页面不存在 - ${SITE_NAME}` };
    const url = `${origin}/watch/${e.id}`;
    const epName = e.display_title || e.title || "";
    const title = `${e.series_title} 第${e.episode_no}集${epName && epName !== e.series_title ? " " + clip(epName, 30) : ""} - ${SITE_NAME}`;
    const d = clip(e.synopsis || `${e.series_title} 第${e.episode_no}集，在${SITE_NAME}在线观看。`, 150);
    const seriesUrl = `${origin}/series/${encodeURIComponent(e.slug)}`;
    return {
      ...base,
      indexable: true,
      title,
      description: d,
      canonical: url,
      image: poster(e.content_id),
      ogType: "video.episode",
      links: [{ href: `/series/${encodeURIComponent(e.slug)}`, text: `${e.series_title} 全部剧集` }],
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "TVEpisode",
        name: epName || `第${e.episode_no}集`,
        episodeNumber: e.episode_no,
        description: d,
        url,
        image: poster(e.content_id),
        ...(e.published_at ? { datePublished: new Date(e.published_at).toISOString() } : {}),
        ...(e.duration_ms ? { timeRequired: `PT${Math.max(1, Math.round(e.duration_ms / 1000))}S` } : {}),
        partOfSeries: { "@type": "TVSeries", name: e.series_title, url: seriesUrl },
        inLanguage: "zh-CN",
      },
    };
  }

  return base;
}

const htmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** 把页面标签写进 SPA 的 index.html（HTMLRewriter 流式改写，不缓冲整页） */
export function rewriteHtml(res: Response, meta: PageMeta): Response {
  const robots = meta.indexable ? "index, follow, max-image-preview:large" : "noindex, nofollow";
  const tags: string[] = [`<meta name="description" content="${htmlEsc(meta.description)}" />`];
  if (meta.canonical) tags.push(`<link rel="canonical" href="${htmlEsc(meta.canonical)}" />`);
  if (meta.indexable) {
    tags.push(
      `<meta property="og:site_name" content="${htmlEsc(SITE_NAME)}" />`,
      `<meta property="og:type" content="${htmlEsc(meta.ogType)}" />`,
      `<meta property="og:title" content="${htmlEsc(meta.title)}" />`,
      `<meta property="og:description" content="${htmlEsc(meta.description)}" />`,
      `<meta property="og:locale" content="zh_CN" />`,
    );
    if (meta.canonical) tags.push(`<meta property="og:url" content="${htmlEsc(meta.canonical)}" />`);
    if (meta.image) tags.push(`<meta property="og:image" content="${htmlEsc(meta.image)}" />`, `<meta name="twitter:card" content="summary_large_image" />`);
  }
  if (meta.verification?.google) tags.push(`<meta name="google-site-verification" content="${htmlEsc(meta.verification.google)}" />`);
  if (meta.verification?.bing) tags.push(`<meta name="msvalidate.01" content="${htmlEsc(meta.verification.bing)}" />`);
  const a = meta.analytics;
  if (a && (a.ga4 || a.tongji || a.clarity || a.adsense)) tags.push(`<meta name="wkkw-analytics" content="${htmlEsc(JSON.stringify(a))}" />`);
  if (meta.verification?.baidu) tags.push(`<meta name="baidu-site-verification" content="${htmlEsc(meta.verification.baidu)}" />`);
  if (meta.jsonLd) tags.push(`<script type="application/ld+json">${JSON.stringify(meta.jsonLd).replace(/</g, "\\u003c")}</script>`);

  const noscript =
    `<h1>${htmlEsc(meta.title)}</h1><p>${htmlEsc(meta.description)}</p>` +
    (meta.links.length ? `<ul>${meta.links.map((l) => `<li><a href="${htmlEsc(l.href)}">${htmlEsc(l.text)}</a></li>`).join("")}</ul>` : "") +
    `<p>请启用 JavaScript 后观看。</p>`;

  const out = new HTMLRewriter()
    .on('meta[name="robots"]', { element: (el) => void el.setAttribute("content", robots) })
    .on("title", { element: (el) => void el.setInnerContent(meta.title) })
    .on("head", { element: (el) => void el.append(tags.join("\n    "), { html: true }) })
    .on("noscript", { element: (el) => void el.setInnerContent(meta.indexable ? noscript : "请启用 JavaScript 后访问。", { html: meta.indexable }) })
    .transform(res);
  const r = new Response(out.body, { status: meta.status, headers: out.headers });
  r.headers.set("X-Robots-Tag", meta.indexable ? "index, follow" : "noindex, nofollow");
  r.headers.delete("Content-Length");
  r.headers.delete("ETag");
  // 页面标签依赖数据库内容：浏览器每次重新验证；不进共享缓存
  r.headers.set("Cache-Control", "no-cache");
  return r;
}
