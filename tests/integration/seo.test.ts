import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";
import { loadSeo, pageMeta, rewriteHtml } from "../../src/worker/services/seo";
import type { Env } from "../../src/worker/env";

const E = env as unknown as Env;
let owner: Client;
let episodeId: string;

async function setSetting(key: string, value: unknown) {
  const list = (await owner.get("/api/v1/admin/settings")).json.data as { key: string; version: number }[];
  const v = list.find((s) => s.key === key)!.version;
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: v, reason: "seo test" });
}
const get = (path: string) => owner.req("GET", path);

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerseo");
  await owner.reauth(PASSWORD);
  // 一部可见作品（有 1 集已发布），一部隐藏作品
  const sid = (await owner.post("/api/v1/admin/series", { slug: "wkkw-seo", title: "收录<测试>" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${sid}`);
  await owner.patch(`/api/v1/admin/series/${sid}`, { visibility: "visible", synopsis: "简介 & \"引号\"", expected_version: s.json.data.series.version });
  await owner.post("/api/v1/admin/series", { slug: "wkkw-hidden", title: "隐藏作品" });
  const token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "seo" })).json.data.token;
  const ct = await owner.post("/api/v1/admin/contents", { series_id: sid, kind: "official_episode", episode_no: 1, title: "第1集" });
  const contentId = ct.json.data.content_id;
  const rid = ct.json.data.revision_id;
  const r = await processUpload(owner, token, contentId);
  await owner.patch(`/api/v1/admin/contents/${contentId}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${contentId}/submit`, { revision_id: rid }, { "Idempotency-Key": "seo-submit-000001" });
  await owner.reauth(PASSWORD);
  expect((await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 })).status).toBe(200);
  expect((await owner.post(`/api/v1/admin/contents/${contentId}/publications`, { revision_id: rid }, { "Idempotency-Key": "seo-publish-00001" })).status).toBe(201);
  episodeId = (await db().prepare(`SELECT id FROM episodes WHERE content_id = ?1`).bind(contentId).first<{ id: string }>())!.id;
});

describe("SEO 收录", () => {
  it("公开观看关闭时：robots 全站禁止、sitemap 404、页面 noindex", async () => {
    await setSetting("site.public_access", false);
    const robots = await get("/robots.txt");
    expect(robots.json).toBe("User-agent: *\nDisallow: /\n");
    expect((await get("/sitemap.xml")).status).toBe(404);
    const meta = await pageMeta(E, "/", await loadSeo(E));
    expect(meta.indexable).toBe(false);
  });

  it("开启后：robots 放行公开页、挡私人路径、附 sitemap；sitemap 只列可见作品", async () => {
    expect((await setSetting("site.public_access", true)).status).toBe(200);
    const robots = String((await get("/robots.txt")).json);
    expect(robots).toContain("Sitemap: http://localhost/sitemap.xml");
    expect(robots).toContain("Disallow: /admin");
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Allow: /api/v1/series/");
    expect(robots).not.toContain("GPTBot"); // 预设 AI 全部放行
    const sm = await get("/sitemap.xml");
    expect(sm.status).toBe(200);
    const xml = String(sm.json);
    expect(xml).toContain("<loc>http://localhost/series/wkkw-seo</loc>");
    expect(xml).toContain(`<loc>http://localhost/watch/${episodeId}</loc>`);
    expect(xml).not.toContain("wkkw-hidden");
  });

  it("AI 爬虫策略：只放搜索 / 全部挡", async () => {
    await setSetting("seo.ai_crawlers", "allow_search_only");
    let robots = String((await get("/robots.txt")).json);
    expect(robots).toContain("User-agent: GPTBot");
    expect(robots).not.toContain("OAI-SearchBot");
    await setSetting("seo.ai_crawlers", "block_all");
    robots = String((await get("/robots.txt")).json);
    expect(robots).toContain("User-agent: OAI-SearchBot");
    await setSetting("seo.ai_crawlers", "allow_all");
  });

  it("验证码：可贴整段 meta，只存 content；拒绝注入", async () => {
    const ok = await setSetting("seo.google_verification", '<meta name="google-site-verification" content="AbC_123-xyz.456" />');
    expect(ok.status).toBe(200);
    expect(ok.json.data.value).toBe("AbC_123-xyz.456");
    expect((await setSetting("seo.baidu_verification", 'codeva-x" onload="alert(1)')).status).toBe(422);
  });

  it("页面标签：标题、描述、canonical、验证码写入并转义；未知作品 404 noindex；后台 noindex", async () => {
    const seo = await loadSeo(E);
    const html = `<!doctype html><html><head><meta name="robots" content="noindex, nofollow" /><title>x</title></head><body><div id="root"></div><noscript>js</noscript></body></html>`;
    const page = (m: Awaited<ReturnType<typeof pageMeta>>) => rewriteHtml(new Response(html, { headers: { "Content-Type": "text/html" } }), m);

    const home = page(await pageMeta(E, "/", seo));
    const homeHtml = await home.text();
    expect(home.headers.get("X-Robots-Tag")).toBe("index, follow");
    expect(homeHtml).toContain('content="index, follow, max-image-preview:large"');
    expect(homeHtml).toContain('<meta name="google-site-verification" content="AbC_123-xyz.456" />');
    expect(homeHtml).toContain('href="/series/wkkw-seo"');
    expect(homeHtml).toContain("收录&lt;测试&gt;");

    const series = await page(await pageMeta(E, "/series/wkkw-seo", seo)).text();
    expect(series).toContain("<title>收录&lt;测试&gt; - 武凯凯武主群</title>");
    expect(series).toContain('<link rel="canonical" href="http://localhost/series/wkkw-seo" />');
    expect(series).toContain("简介 &amp; &quot;引号&quot;");
    expect(series).not.toContain("<测试>");
    expect(series).toContain(`href="/watch/${episodeId}"`);
    expect(series).not.toContain("google-site-verification");

    const watch = await page(await pageMeta(E, `/watch/${episodeId}`, seo)).text();
    expect(watch).toContain("第1集");
    expect(watch).toContain('"@type":"TVEpisode"');
    expect(watch).toContain("\\u003c测试>"); // JSON-LD 里的 < 被转义

    const missing = page(await pageMeta(E, "/series/wkkw-hidden", seo));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const admin = page(await pageMeta(E, "/admin/settings", seo));
    expect(admin.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await admin.text()).not.toContain("og:title");
  });

  it("总开关关闭后立即全站不收录", async () => {
    await setSetting("seo.indexing_enabled", false);
    expect(String((await get("/robots.txt")).json)).toBe("User-agent: *\nDisallow: /\n");
    expect((await pageMeta(E, "/", await loadSeo(E))).indexable).toBe(false);
  });
});

describe("统计与广告", () => {
  it("ID 按格式校验；设置后页面带统计配置、ads.txt 可读", async () => {
    expect((await setSetting("analytics.ga4_id", "https://evil.example/x.js")).status).toBe(422);
    expect((await setSetting("ads.adsense_client", "ca-pub-12\"><script>")).status).toBe(422);
    expect((await get("/ads.txt")).status).toBe(404);
    expect((await setSetting("analytics.ga4_id", "G-ABC123XYZ")).status).toBe(200);
    expect((await setSetting("analytics.baidu_tongji_id", "0123456789abcdef0123456789abcdef")).status).toBe(200);
    expect((await setSetting("analytics.clarity_id", "abc123def")).status).toBe(200);
    expect((await setSetting("ads.adsense_client", "ca-pub-1234567890123456")).status).toBe(200);
    expect((await setSetting("seo.bing_verification", '<meta name="msvalidate.01" content="ABCDEF1234567890" />')).status).toBe(200);
    await setSetting("site.public_access", true);
    await setSetting("seo.indexing_enabled", true);
    const seo = await loadSeo(E);
    expect(seo.analytics).toEqual({ ga4: "G-ABC123XYZ", tongji: "0123456789abcdef0123456789abcdef", clarity: "abc123def", adsense: "ca-pub-1234567890123456" });
    const html = await rewriteHtml(new Response("<html><head><title>x</title></head><body></body></html>", { headers: { "Content-Type": "text/html" } }), { ...(await pageMeta(E, "/", seo)), analytics: seo.analytics }).text();
    expect(html).toContain('name="wkkw-analytics"');
    expect(html).toContain("G-ABC123XYZ");
    expect(html).toContain('<meta name="msvalidate.01" content="ABCDEF1234567890" />');
    expect(String((await get("/ads.txt")).json)).toBe("google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n");
  });
});