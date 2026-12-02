import { Hono } from "hono";
import type { AppBindings, Env } from "./env";
import { AppError, errorResponse, mapDbError } from "./lib/http";
import { newId } from "./lib/ids";
import { sessionMiddleware } from "./auth/session";
import { siteRoutes } from "./routes/site";
import { tipRoutes } from "./routes/tip";
import { authRoutes } from "./routes/auth";
import { meRoutes } from "./routes/me";
import { adminStaffRoutes } from "./routes/admin-staff";
import { adminCoreRoutes } from "./routes/admin-core";
import { runScheduled } from "./jobs/scheduled";
import { adminContentRoutes } from "./routes/admin-content";
import { adminMediaRoutes } from "./routes/admin-media";
import { uploadRoutes } from "./routes/uploads";
import { internalMediaRoutes } from "./routes/internal-media";
import { proxyInternalRoutes } from "./routes/proxy-internal";
import { guangzhouInternalRoutes, guangzhouAdminRoutes } from "./routes/guangzhou-stats";
import { ipBlockAdminRoutes, ipBlockInternalRoutes } from "./routes/ip-blocks";
import { adminPreviewRoutes, mediaRoutes, playbackRoutes, progressRoutes } from "./routes/playback";
import { catalogRoutes } from "./routes/catalog";
import { weeklyRoutes, adminWeeklyRoutes } from "./routes/weekly";
import { adminSettingsRoutes } from "./routes/admin-settings";
import { adminUserRoutes } from "./routes/admin-users";
import { adminCommunityRoutes, communityRoutes } from "./routes/community";
import { adminPostRoutes, postRoutes } from "./routes/posts";
import { postMediaRoutes } from "./routes/post-media";
import { pointsRoutes } from "./routes/points";
import { adminSubmissionRoutes, submissionRoutes } from "./routes/submissions";
import { adminFanViolationRoutes, fanViolationRoutes } from "./routes/fan-violations";
import { collabRoutes } from "./routes/collab";
import { adminInviteRoutes } from "./routes/admin-invites";
import { adminAnalyticsRoutes } from "./routes/admin-analytics";
import { rewardRoutes } from "./routes/rewards";
import { cardRoutes, adminCardRoutes } from "./routes/cards";
import { quizRoutes, adminQuizRoutes } from "./routes/quiz";
import { danmakuRoutes, adminDanmakuRoutes } from "./routes/danmaku";
import { adminRewardRoutes } from "./routes/admin-rewards";
import { internalRewardRoutes } from "./routes/internal-rewards";
import { meOAuthRoutes, oauthRoutes } from "./routes/oauth";
import { adminProfileRoutes, profileRoutes } from "./routes/profiles";
import { adminLiveRoutes, liveRoutes } from "./routes/live";
import { avatarRoutes } from "./routes/avatars";
import { adminNovelRoutes, novelRoutes } from "./routes/novels";
import { novelAudioRoutes } from "./routes/novel-audio";
import { adminAiContinueRoutes, aiContinueRoutes } from "./routes/ai-continue";
import { siteMediaRoutes } from "./routes/site-media";
import { adminSupportRoutes, supportRoutes } from "./routes/support";
import { adminPollRoutes, pollRoutes } from "./routes/polls";
import { adminChatRoutes, chatRoutes } from "./routes/chat";
import { chatSocialRoutes } from "./routes/chat-social";
import { adminPodcastRoutes, podcastRoutes } from "./routes/podcasts";
import { adminReleaseRoutes } from "./routes/admin-releases";
import { pushRoutes } from "./routes/push";
import { loadSeo, pageMeta, rewriteHtml, robotsTxt, sitemapXml } from "./services/seo";
import { CSRF_HEADER, isSameOriginWrite } from "../shared/csrf";

const app = new Hono<AppBindings>();

const isDeployed = (env: Env) => env.APP_ENV === "staging" || env.APP_ENV === "production";

// 安全评估 F-01：明文 HTTP 一律 308 跳转到 HTTPS（308 保留方法与请求体，登录 POST 不会以明文完成）
app.use("*", async (c, next) => {
  if (isDeployed(c.env)) {
    const url = new URL(c.req.url);
    if (url.protocol === "http:") {
      url.protocol = "https:";
      return new Response(null, { status: 308, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
    }
  }
  await next();
});

// 安全评估 F-03：扫描器常探测的敏感路径（/.env、/.git/*、源码映射、备份、后端脚本等）返回真实 404，
// 不再由 SPA 兜底返回首页（真实文件本来就不在发布目录里，这里只是消除“软 404”）。
const PROBE_PATH = /(^|\/)\.(?!well-known\/)[^/]|\.(map|php\d?|aspx?|jsp|cgi|env|ini|conf|bak|old|orig|swp|sql|sqlite|db|zip|rar|7z|tar|gz|tgz|log|ya?ml|toml|lock|sh|ps1|py|rb)$|^\/(wp-|xmlrpc|phpmyadmin|cgi-bin|server-status|actuator)/i;
app.use("*", async (c, next) => {
  if (PROBE_PATH.test(c.req.path)) {
    return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex" } });
  }
  await next();
});

// 旧的 workers.dev 地址永久跳转到正式域名（保持路径与查询参数）
app.use("*", async (c, next) => {
  if (isDeployed(c.env)) {
    const url = new URL(c.req.url);
    const canon = new URL(c.env.PUBLIC_SITE_ORIGIN);
    // 媒体处理工具的内部接口不跳转（机器对机器调用，POST 跳转会丢失请求体）
    if (url.hostname !== canon.hostname && url.hostname.endsWith(".workers.dev") && !url.pathname.startsWith("/api/v1/internal/")) {
      return c.redirect(`${canon.origin}${url.pathname}${url.search}`, 301);
    }
  }
  await next();
});

// 请求 ID 与安全响应头
app.use("*", async (c, next) => {
  c.set("requestId", newId("req"));
  c.set("actor", null);
  await next();
  c.header("X-Request-Id", c.get("requestId"));
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Frame-Options", "DENY");
  c.header("Cross-Origin-Opener-Policy", "same-origin");
  // F-01：浏览器记住本站只走 HTTPS（一年）；只作用于本域名及其子域，不影响 example.com 主域
  if (isDeployed(c.env) && c.env.PUBLIC_SITE_ORIGIN.startsWith("https://")) {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  // 页面由 SEO 改写决定收录与否（rewriteHtml 已写入）；其余响应（接口、媒体、错误）一律不收录
  if (!c.res.headers.has("X-Robots-Tag")) c.header("X-Robots-Tag", "noindex, nofollow");
  // 页面的 CSP 由 public/_headers 提供；Worker 自己生成的响应（接口 JSON、媒体、封面、错误）不需要执行任何脚本，
  // 统一给最严格策略：即使被直接打开或被误当作 HTML 解析，也不能执行脚本、不能被嵌入。
  if (!c.res.headers.has("Content-Security-Policy")) {
    c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox");
  }
});

// 已移除的旧 night 功能：相关路径一律 404
app.use("*", async (c,next)=>{
  if(/^\/(api\/v1\/(night|adult-chat)(?:\/|$)|community\/night(?:\/|$)|night-session$|night-login$)/i.test(c.req.path))return c.notFound();
  await next();
});

// CSRF：写请求要求同源（见 isSameOriginWrite）且为 JSON
const CSRF_EXEMPT = [/^\/api\/v1\/payments\/[a-z_]+\/webhook$/, /^\/api\/v1\/internal\//];
app.use("/api/*", async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS" && !CSRF_EXEMPT.some((r) => r.test(c.req.path))) {
    if (!isSameOriginWrite(c.req.raw.headers, c.env.PUBLIC_SITE_ORIGIN)) {
      // 记录被拒请求的来源头（不含 Cookie / 正文），用于排查 App 内置浏览器兼容问题
      console.warn("csrf_rejected", JSON.stringify({ path: c.req.path, origin: c.req.header("Origin") ?? null, site: c.req.header("Sec-Fetch-Site") ?? null, referer: c.req.header("Referer")?.slice(0, 120) ?? null, xreq: c.req.header(CSRF_HEADER) ?? null, ua: c.req.header("User-Agent")?.slice(0, 200) ?? null }));
      return errorResponse(c, new AppError("CSRF_REJECTED"));
    }
    const len = Number(c.req.header("Content-Length") ?? "0");
    const ct = c.req.header("Content-Type") ?? "";
    const binaryOk =
      m === "PUT" &&
      ct === "application/octet-stream" &&
      (/^\/api\/v1\/uploads\/[a-z0-9_]+\/parts\/\d+$/.test(c.req.path) ||
        /^\/api\/v1\/admin\/rewards\/rw_[a-z0-9]+\/(pack|cover|previews)$/.test(c.req.path) ||
        /^\/api\/v1\/(me|admin)\/novels\/nv_[a-z0-9]+\/cover$/.test(c.req.path) ||
        /^\/api\/v1\/admin\/cards\/[a-z0-9]{1,10}-[a-z0-9]{2,8}\/(art|teaser)$/.test(c.req.path) ||
        /^\/api\/v1\/chat\/conversations\/cv_[a-z0-9]+\/media$/.test(c.req.path) ||
        c.req.path === "/api/v1/community/media" || c.req.path === "/api/v1/site-media" ||
        c.req.path === "/api/v1/me/avatar/image" || c.req.path === "/api/v1/admin/tip/qr");
    // 播客发表：音频＋封面用 multipart 一次送出
    const multipartOk = m === "POST" && (c.req.path === "/api/v1/podcasts" || c.req.path === "/api/v1/admin/podcasts") && ct.startsWith("multipart/form-data");
    const hasBody = len > 0 || c.req.header("Transfer-Encoding") !== undefined;
    if (!binaryOk && !multipartOk && hasBody && !ct.startsWith("application/json")) {
      return errorResponse(c, new AppError("UNSUPPORTED_MEDIA_TYPE"));
    }
  }
  await next();
});

app.use("/api/*", sessionMiddleware);

const api = new Hono<AppBindings>();
api.use("*", async (c, next) => {
  const actor = c.get("actor");
  if (actor?.staff?.roles.length && actor.staff.roles.every(r => r.roleKey === "intake_reviewer")) {
    const path = c.req.path;
    if (path.startsWith("/api/v1/admin/")) {
      const queue = c.req.method === "GET" && path === "/api/v1/admin/submissions";
      const review = c.req.method === "POST" && /^\/api\/v1\/admin\/revisions\/[^/]+\/(reviews|preview-sessions)$/.test(path);
      const fanReports = c.req.query("kind") === "fan_work" && (
        (c.req.method === "GET" && path === "/api/v1/admin/reports") ||
        (c.req.method === "POST" && /^\/api\/v1\/admin\/reports\/[^/]+\/resolve$/.test(path))
      );
      const suspend = c.req.method === "POST" && /^\/api\/v1\/admin\/contents\/[^/]+\/suspensions$/.test(path);
      // 二创违规记录与申诉（只限二创，由路由内再核对作品类型与权限）
      const violations = (c.req.method === "POST" && /^\/api\/v1\/admin\/(fanworks\/[^/]+\/violations|fan-appeals\/[^/]+)$/.test(path)) || (c.req.method === "GET" && path === "/api/v1/admin/fan-violations");
      if (!queue && !review && !fanReports && !suspend && !violations) throw new AppError("PERMISSION_DENIED");
    } else if (!/^\/api\/v1\/(auth(\/|$)|me\/?$|playback\/sessions\/[^/]+\/refresh$)/.test(path)) {
      // Member-facing content routes otherwise grant staff moderation exemptions.
      if (!path.startsWith("/api/v1/me/") || /^\/api\/v1\/me\/(novels|avatar|submissions)(\/|$)/.test(path)) {
        c.set("actor", { ...actor, staff: null });
      }
    }
  }
  await next();
});
api.route("/site", siteRoutes);
api.route("/", tipRoutes);
api.route("/auth/oauth", oauthRoutes);
api.route("/auth", authRoutes);
api.route("/", avatarRoutes);
api.route("/me", meRoutes);
api.route("/me", meOAuthRoutes);
api.route("/admin", adminStaffRoutes);
api.route("/admin", adminCoreRoutes);
api.route("/admin", adminUserRoutes);
api.route("/admin", adminContentRoutes);
api.route("/admin", adminMediaRoutes);
api.route("/admin", adminPreviewRoutes);
api.route("/uploads", uploadRoutes);
api.route("/internal/media/jobs", internalMediaRoutes);
api.route("/internal/rewards", internalRewardRoutes);
api.route("/internal/proxy", proxyInternalRoutes);
api.route("/internal/guangzhou", guangzhouInternalRoutes);
api.route("/admin", guangzhouAdminRoutes);
api.route("/internal/guangzhou", ipBlockInternalRoutes);
api.route("/admin", ipBlockAdminRoutes);
api.route("/playback", playbackRoutes);
api.route("/me", progressRoutes);
api.route("/", catalogRoutes);
api.route("/", weeklyRoutes);
api.route("/admin", adminWeeklyRoutes);
api.route("/admin", adminPodcastRoutes);
api.route("/admin", adminReleaseRoutes);
api.route("/admin", adminSettingsRoutes);
api.route("/admin", adminCommunityRoutes);
api.route("/", communityRoutes);
api.route("/", postRoutes);
api.route("/", postMediaRoutes);
api.route("/admin", adminPostRoutes);
api.route("/", pointsRoutes);
api.route("/", submissionRoutes);
api.route("/admin", adminSubmissionRoutes);
api.route("/", fanViolationRoutes);
api.route("/", collabRoutes);
api.route("/admin", adminFanViolationRoutes);
api.route("/admin", adminInviteRoutes);
api.route("/admin", adminAnalyticsRoutes);
api.route("/", rewardRoutes);
api.route("/", cardRoutes);
api.route("/admin", adminCardRoutes);
api.route("/", quizRoutes);
api.route("/admin", adminQuizRoutes);
api.route("/", danmakuRoutes);
api.route("/admin", adminDanmakuRoutes);
api.route("/admin", adminRewardRoutes);
api.route("/", profileRoutes);
api.route("/admin", adminProfileRoutes);
api.route("/", liveRoutes);
api.route("/admin", adminLiveRoutes);
api.route("/", novelAudioRoutes);
api.route("/", novelRoutes);
api.route("/admin", adminNovelRoutes);
api.route("/", aiContinueRoutes);
api.route("/admin", adminAiContinueRoutes);
api.route("/", siteMediaRoutes);
api.route("/", supportRoutes);
api.route("/admin", adminSupportRoutes);
api.route("/", pollRoutes);
api.route("/admin", adminPollRoutes);
api.route("/", chatRoutes);
api.route("/", chatSocialRoutes);
api.route("/", podcastRoutes);
api.route("/", pushRoutes);
api.route("/admin", adminChatRoutes);
app.route("/api/v1", api);
app.route("/media", mediaRoutes);

app.all("/api/*", (c) => errorResponse(c, new AppError("RESOURCE_NOT_FOUND")));
app.all("/media/*", (c) => errorResponse(c, new AppError("RESOURCE_NOT_FOUND")));
app.all("/uploads/*", (c) => errorResponse(c, new AppError("RESOURCE_NOT_FOUND")));

// 搜索引擎：robots.txt 与 sitemap.xml 按后台「搜索引擎（SEO）」设置动态生成
app.get("/robots.txt", async (c) => {
  const seo = await loadSeo(c.env);
  return new Response(robotsTxt(c.env, seo), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Robots-Tag": "noindex" } });
});
app.get("/sitemap.xml", async (c) => {
  const seo = await loadSeo(c.env);
  if (!seo.indexable) return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
  const headers = { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=900", "X-Robots-Tag": "noindex" };
  // 边缘缓存 15 分钟：被反复请求也不会每次查库
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`${new URL(c.req.url).origin}/__edge/sitemap.xml`);
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return new Response(hit.body, { headers: { ...headers, "X-Edge-Cache": "HIT" } });
  const xml = await sitemapXml(c.env);
  if (cache) {
    const put = cache.put(key, new Response(xml, { headers: { "Content-Type": headers["Content-Type"], "Cache-Control": "public, max-age=900" } })).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(put);
    } catch {
      await put;
    }
  }
  return new Response(xml, { headers });
});

// AdSense 授权卖方声明（未设置发布商 ID 时 404）
app.get("/ads.txt", async (c) => {
  const { adsense } = (await loadSeo(c.env)).analytics;
  if (!adsense) return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  return new Response(`google.com, ${adsense.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0\n`, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" } });
});

// 其他路径交给静态资源（SPA）
app.all("*", async (c) => {
  if (!c.env.ASSETS) return c.text("Not found", 404);
  // 页面路径（无扩展名）不带条件请求头去取：否则资源层回 304，浏览器/爬虫会沿用改写前的旧页面
  const isPage = !/\.[a-z0-9]{1,8}$/i.test(c.req.path);
  let req = c.req.raw;
  if (isPage && (req.headers.has("If-None-Match") || req.headers.has("If-Modified-Since"))) {
    const h = new Headers(req.headers);
    h.delete("If-None-Match");
    h.delete("If-Modified-Since");
    req = new Request(req, { headers: h });
  }
  let res = await c.env.ASSETS.fetch(req);
  // 资源层不做 SPA 回退（not_found_handling: none）：找不到的 /assets/*.js 等直接 404，
  // 不再把首页 HTML 当成脚本返回（旧页面引用已删除的旧版脚本时，浏览器会因 MIME 不符整页空白）。
  // 只有页面路径（无扩展名）回退到 index.html。
  if (res.status === 404 && isPage && (c.req.method === "GET" || c.req.method === "HEAD")) {
    res = await c.env.ASSETS.fetch(new Request(new URL("/", c.req.url), { method: c.req.method, headers: req.headers }));
  }
  // 页面（SPA 的 index.html）：按路径写入标题、描述、收录标签
  if (c.req.method === "GET" && res.ok && (res.headers.get("Content-Type") ?? "").startsWith("text/html")) {
    const seo = await loadSeo(c.env);
    res = rewriteHtml(res, { ...(await pageMeta(c.env, c.req.path, seo)), analytics: seo.analytics });
  }
  // 构建产物文件名带内容哈希：允许浏览器长期缓存，回访时不再逐个跨境验证
  if (res.ok && /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.(js|css|woff2?|svg|png|jpg|webp)$/.test(c.req.path)) {
    const r = new Response(res.body, res);
    r.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return r;
  }
  return res;
});

app.onError((err, c) => {
  if (err instanceof AppError) return errorResponse(c, err);
  const mapped = mapDbError(err);
  if (mapped) return errorResponse(c, mapped);
  // 内部错误只记录请求 ID 与错误名，不向客户端暴露 SQL 或堆栈
  console.error(JSON.stringify({ level: "error", request_id: c.get("requestId"), path: c.req.path, error: err.name, message: err.message.slice(0, 300) }));
  return errorResponse(c, new AppError("INTERNAL_ERROR"));
});

export { ChatRoom } from "./chat-room";

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;

