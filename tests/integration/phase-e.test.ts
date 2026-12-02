import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { inviteStaff, Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { fakeHls, processUpload, svc } from "./media-fixtures";
import { runScheduled } from "../../src/worker/jobs/scheduled";
import { nextDefaultEnd, periodOf, runWeekly } from "../../src/worker/services/weekly";
import { businessDate } from "../../src/worker/lib/time";
import { normalizeInvite } from "../../src/worker/services/invites";

describe("日期与邀请码格式", () => {
  it("每周必看：默认期在下一个周五 18:00 结算；统计含开始日与结算日", () => {
    expect(new Date(nextDefaultEnd(Date.parse("2026-11-27T17:59:00+08:00"))).toISOString()).toBe("2026-11-27T10:00:00.000Z");
    expect(new Date(nextDefaultEnd(Date.parse("2026-11-27T18:00:00+08:00"))).toISOString()).toBe("2026-12-04T10:00:00.000Z");
    expect(new Date(nextDefaultEnd(Date.parse("2026-11-29T09:00:00+08:00"))).toISOString()).toBe("2026-12-04T10:00:00.000Z");
    expect(periodOf(Date.parse("2026-11-20T18:00:00+08:00"), Date.parse("2026-11-27T18:00:00+08:00"))).toEqual({ periodStart: "2026-11-20", periodEnd: "2026-11-27" });
    expect(periodOf(Date.parse("2026-11-20T00:00:00+08:00"), Date.parse("2026-11-27T00:00:00+08:00"))).toEqual({ periodStart: "2026-11-20", periodEnd: "2026-11-26" });
  });
  it("官方邀请码：忽略大小写、空格、全角与各种分隔符", () => {
    for (const raw of ["YHJF-C2BR-NRTE", "yhjf c2br nrte", "YHJFC2BRNRTE", " yhjf－c2br—nrte ", "ＹＨＪＦ-Ｃ２ＢＲ-ＮＲＴＥ"]) expect(normalizeInvite("code", raw)).toBe("YHJF-C2BR-NRTE");
    expect(normalizeInvite("link", " AbC_- ")).toBe("AbC_-");
  });
});

let owner: Client;
let fan: Client;
let seriesId: string;
let token: string;
let fanContent: string;
let fanRevision: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  return r;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownere");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw", title: "武凯凯武" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t" })).json.data.token;
  // 一集公开正片，供观众“看完”
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集" });
  const r = await processUpload(owner, token, ct.json.data.content_id);
  const rid = ct.json.data.revision_id;
  await owner.patch(`/api/v1/admin/contents/${ct.json.data.content_id}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/submit`, { revision_id: rid }, { "Idempotency-Key": "e-submit-0001" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/publications`, { revision_id: rid }, { "Idempotency-Key": "e-publish-001" });
  (globalThis as any).episodeContent = ct.json.data.content_id;
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "e-fan-000001" });
  fan = new Client();
  await fan.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "fan1", password: PASSWORD, display_name: "粉丝一号" });
});

describe("投稿门槛", () => {
  it("未达门槛不能投稿；显示进度", async () => {
    const el = await fan.get("/api/v1/submissions/eligibility");
    expect(el.json.data.eligible).toBe(false);
    expect(el.json.data.requirements.map((r: { key: string }) => r.key)).toEqual(["checkin_streak", "completed_episodes", "watch_minutes"]);
    const r = await fan.post("/api/v1/submissions", { title: "我的剪辑", source_series_id: seriesId });
    expect(r.status).toBe(403);
  });

  it("观看时长按服务器时间计，不能伪造；看完计入集数；达标后可投稿", async () => {
    await setSetting("submissions.min_checkin_streak", 1);
    await setSetting("submissions.min_completed_episodes", 1);
    await setSetting("submissions.min_watch_minutes", 0);
    const cid = (globalThis as any).episodeContent as string;
    const s = await fan.post("/api/v1/playback/sessions", { content_id: cid, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    const sid = s.json.data.playback_session_id;
    await fan.put(`/api/v1/me/progress/${cid}`, { playback_session_id: sid, sequence: 1, position_ms: 100 });
    // 立即报告大跨度进度：时长按实际经过时间封顶
    await fan.put(`/api/v1/me/progress/${cid}`, { playback_session_id: sid, sequence: 2, position_ms: 6000 });
    const st = await db().prepare(`SELECT watch_seconds, completed_count FROM watch_stats ws JOIN users u ON u.id = ws.user_id WHERE u.login_name = 'fan1'`).first<{ watch_seconds: number; completed_count: number }>();
    expect(st!.watch_seconds).toBeLessThanOrEqual(2);
    expect(st!.completed_count).toBe(1);
    await fan.post("/api/v1/check-ins", {});
    const el = await fan.get("/api/v1/submissions/eligibility");
    expect(el.json.data.eligible).toBe(true);
  });
});

describe("粉丝二创投稿 → 审核 → 发现", () => {
  it("投稿、上传（粉丝只能传自己的稿）、送审", async () => {
    const r = await fan.post("/api/v1/submissions", { title: "雨夜混剪", body_text: "献给两位主角", source_series_id: seriesId });
    expect(r.status).toBe(201);
    ({ content_id: fanContent, revision_id: fanRevision } = r.json.data);
    // 他人不能给这份投稿上传
    const other = new Client();
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "e-other-0001" });
    await other.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "other1", password: PASSWORD, display_name: "路人" });
    expect((await other.post("/api/v1/uploads", { purpose: "official_video", content_id: fanContent, file_name: "x.mp4", declared_mime: "video/mp4", size_bytes: 100 })).status).toBe(403);
    expect((await fan.post("/api/v1/uploads", { purpose: "official_video", content_id: fanContent, file_name: "x.mp4", declared_mime: "video/mp4", size_bytes: 600 * 1024 * 1024 })).status).toBe(413);
    expect((await fan.post(`/api/v1/submissions/${fanContent}/submit`, { revision_id: fanRevision })).status).toBe(422);
    await fan.patch(`/api/v1/submissions/${fanContent}/revisions/${fanRevision}`, { ai_declaration: "none", accept_terms: true, source_episodes: [1], warning_tags: [], expected_version: 1 });
    const p = await processUpload(fan, token, fanContent, fakeHls(), async (asset_id) => {
      const sub = await fan.post(`/api/v1/submissions/${fanContent}/submit`, { revision_id: fanRevision, asset_id });
      expect(sub.status).toBe(200);
    }, { width: 720, height: 1280 });
    expect(p.complete.status).toBe(200);
  });

  it("审核通过自动发布到“发现”，作者收到通知；不出现在正片刷剧流", async () => {
    const reviewer = await inviteStaff(owner, { role_key: "intake_reviewer", scope_mode: "all" }, "fanreviewer");
    const q = await reviewer.get("/api/v1/admin/submissions");
    const preview = await reviewer.post(`/api/v1/admin/revisions/${fanRevision}/preview-sessions`, {});
    expect(preview.status).toBe(201);
    expect((await reviewer.post(`/api/v1/playback/sessions/${preview.json.data.playback_session_id}/refresh`, {})).status).toBe(200);
    expect(q.json.data[0].content_id).toBe(fanContent);
    const r = await reviewer.post(`/api/v1/admin/revisions/${fanRevision}/reviews`, { decision: "approved", reason: "很棒", expected_version: 3 });
    expect(r.json.data.published).toBe(true);
    const d = await new Client().get("/api/v1/discover").catch(() => null);
    expect(d!.status).toBe(401); // 未开启公开观看
    const disc = await fan.get("/api/v1/discover");
    expect(disc.json.data.items[0].content_id).toBe(fanContent);
    expect(disc.json.data.items[0].author).toBe("粉丝一号");
    const feed = await fan.get("/api/v1/feed");
    expect(feed.json.data.items.every((i: { kind: string }) => i.kind === "episode")).toBe(true);
    const n = await fan.get("/api/v1/notifications");
    expect(n.json.data.some((x: { title: string }) => x.title.includes("已通过审核"))).toBe(true);
    // 0014：二创上架奖励积分（每件一次）
    const led = await db().prepare(`SELECT COUNT(*) AS n, SUM(delta) AS s FROM points_ledger WHERE event_type = 'fanwork_reward' AND source_key = ?1`).bind(`fanwork:${fanContent}`).first<{ n: number; s: number }>();
    expect(led).toEqual({ n: 1, s: 20 });
    expect(n.json.data.some((x: { title: string }) => x.title.includes("二创上架奖励"))).toBe(true);
  });
});

describe("数据统计与 KPI", () => {
  it("观看每人每天只计一次；分享计数；从二创追剧计入", async () => {
    const play = () => fan.post("/api/v1/playback/sessions", { content_id: fanContent, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    await play();
    await play();
    let st = await db().prepare(`SELECT views FROM content_stats WHERE content_id = ?1`).bind(fanContent).first<{ views: number }>();
    expect(st!.views).toBe(1);
    advance(24 * 3600_000);
    await fan.login("fan1", PASSWORD);
    await owner.login("ownere", PASSWORD); // 后台会话最长 12 小时
    await play();
    st = await db().prepare(`SELECT views FROM content_stats WHERE content_id = ?1`).bind(fanContent).first<{ views: number }>();
    expect(st!.views).toBe(2);
    await fan.post(`/api/v1/contents/${fanContent}/shares`, {});
    await fan.post(`/api/v1/contents/${fanContent}/shares`, {});
    await fan.put(`/api/v1/contents/${fanContent}/like`, {});
    await fan.put(`/api/v1/series/${seriesId}/follow`, { source_content_id: fanContent });
    const k = await owner.get("/api/v1/admin/fanworks/kpi");
    const item = k.json.data.items[0];
    expect([item.views, item.likes, item.shares, item.follows]).toEqual([2, 1, 1, 1]);
    expect(item.score).toBe(2 * 1 + 1 * 3 + 1 * 8 + 1 * 10);
  });

  it("达到档位自动加积分，只奖励一次", async () => {
    await setSetting("kpi.tiers", [{ score: 10, points: 30 }, { score: 1000, points: 100 }]);
    const before = (await fan.get("/api/v1/me/points")).json.data.available_points;
    await runScheduled(env as any, Date.now());
    await runScheduled(env as any, Date.now());
    const after = (await fan.get("/api/v1/me/points")).json.data.available_points;
    expect(after - before).toBe(30);
    const ledger = await fan.get("/api/v1/me/points/ledger");
    expect(ledger.json.data[0].event_type).toBe("kpi_reward");
  });

  it("KPI 档位必须递增；权重键固定", async () => {
    expect((await setSetting("kpi.tiers", [{ score: 100, points: 1 }, { score: 50, points: 1 }])).status).toBe(422);
    expect((await setSetting("kpi.weights", { views: 1 })).status).toBe(422);
  });

  it("推上首页精选", async () => {
    const r = await owner.post(`/api/v1/admin/contents/${fanContent}/feature`, { featured: true, reason: "优秀二创" });
    expect(r.status).toBe(200);
    const f = await fan.get("/api/v1/discover?featured=1");
    expect(f.json.data.items[0].content_id).toBe(fanContent);
  });
});

describe("每周必看", () => {
  const H = 3600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  type Issue = { id: string; issue_no: number; status: string; theme_title: string; start_at: string; end_at: string; entry_count: number; item_count: number };
  const adminIssues = async () => (await owner.get("/api/v1/admin/weekly")).json.data.issues as Issue[];
  const mark = (viewer: string, day: string) =>
    db().prepare(`INSERT OR IGNORE INTO content_event_marks (content_id, event, viewer_key, business_date) VALUES (?1, 'view', ?2, ?3)`).bind(fanContent, viewer, day).run();
  let themed: string;

  it("后台安排主题期；投稿可报名、更换；会员不能进后台", async () => {
    const now = Date.now();
    // 之前的定时任务已自动补了一期默认期（下一个周五 18:00）
    const before = await adminIssues();
    expect(before).toEqual([expect.objectContaining({ status: "planned", theme_title: "", issue_no: 1, end_at: iso(nextDefaultEnd(now)) })]);
    expect((await owner.post("/api/v1/admin/weekly", { theme_title: "雨夜名场面", theme_desc: "剪出你心中最燃的一幕", theme_only: true, start_at: iso(now - 24 * H), end_at: iso(now - H) })).status).toBe(422);
    expect((await owner.post("/api/v1/admin/weekly", { theme_title: "", theme_only: true, start_at: iso(now - 24 * H), end_at: iso(now + 48 * H) })).status).toBe(422);
    const r = await owner.post("/api/v1/admin/weekly", { theme_title: "雨夜名场面", theme_desc: "剪出你心中最燃的一幕", theme_only: true, start_at: iso(now - 24 * H), end_at: iso(now + 48 * H) });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    themed = r.json.data.id;
    expect((await adminIssues()).filter((i) => i.status === "planned").map((i) => [i.issue_no, i.theme_title])).toEqual([[1, ""], [2, "雨夜名场面"]]);
    expect((await fan.get("/api/v1/admin/weekly")).status).toBe(403);

    const themes = await fan.get("/api/v1/weekly/themes");
    expect(themes.json.data.items).toEqual([expect.objectContaining({ id: themed, issue_no: 2, theme_title: "雨夜名场面", theme_only: true })]);
    expect((await fan.put(`/api/v1/submissions/${fanContent}/weekly`, { weekly_issue_id: "wk_doesnotexist000" })).status).toBe(422);
    // 只收本期开始后的新投稿：先把作品设成本期开始前投的 → 拒绝；再设成本期内投的 → 可报名
    await db().prepare(`UPDATE contents SET created_at = ?2 WHERE id = ?1`).bind(fanContent, now - 30 * H).run();
    const old = await fan.put(`/api/v1/submissions/${fanContent}/weekly`, { weekly_issue_id: themed });
    expect(old.status).toBe(422);
    expect(JSON.stringify(old.json)).toContain("新作品");
    await db().prepare(`UPDATE contents SET created_at = ?2 WHERE id = ?1`).bind(fanContent, now - H).run();
    expect((await fan.put(`/api/v1/submissions/${fanContent}/weekly`, { weekly_issue_id: themed })).status).toBe(200);
    expect((await fan.get(`/api/v1/submissions/${fanContent}/weekly`)).json.data.current).toMatchObject({ id: themed, theme_title: "雨夜名场面", status: "planned" });
    // 别人不能替作者报名
    const other = new Client();
    await other.login("other1", PASSWORD);
    expect((await other.put(`/api/v1/submissions/${fanContent}/weekly`, { weekly_issue_id: null })).status).toBe(404);
    const pub = await fan.get("/api/v1/weekly");
    expect(pub.json.data.upcoming.map((u: Issue) => [u.issue_no, u.theme_title, u.entry_count])).toEqual([[1, "", 0], [2, "雨夜名场面", 1]]);
  });

  it("默认期到点自动结算公布、发积分；作者本人观看不计；重复执行不重复发放", async () => {
    const fanId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'fan1'`).first<{ id: string }>())!.id;
    const def = (await adminIssues()).find((i) => i.issue_no === 1)!;
    const today = businessDate(Date.now());
    for (const v of ["u:v1", "u:v2", "a:anon1"]) await mark(v, today);
    await mark(`u:${fanId}`, today); // 作者自己看：不计
    const end = Date.parse(def.end_at);
    expect(await runWeekly(env as any, end - 60_000)).toEqual({ weekly_settled: 0, weekly_rewarded: 0 });
    expect(await runWeekly(env as any, end + 60_000)).toEqual({ weekly_settled: 1, weekly_rewarded: 1 });
    expect(await runWeekly(env as any, end + 6 * 60_000)).toEqual({ weekly_settled: 0, weekly_rewarded: 0 });
    const led = await db().prepare(`SELECT COUNT(*) AS n, SUM(delta) AS s FROM points_ledger WHERE source_key = ?1`).bind(`weekly:${def.id}:${fanContent}`).first<{ n: number; s: number }>();
    expect(led).toEqual({ n: 1, s: 200 });
    const notes = (await fan.get("/api/v1/notifications")).json.data as Array<{ title: string; link_path: string }>;
    expect(notes).toContainEqual(expect.objectContaining({ title: "上榜「每周必看」第 1 期 +200 积分", link_path: `/weekly/${def.id}` }));
    const latest = await fan.get("/api/v1/weekly/latest");
    expect(latest.json.data.issue).toMatchObject({ id: def.id, issue_no: 1, status: "published", item_count: 1 });
    expect(latest.json.data.items).toEqual([expect.objectContaining({ content_id: fanContent, rank: 1, views: 3, points: 200, author_name: "粉丝一号", available: true })]);
    expect((await fan.get("/api/v1/site/bootstrap")).json.data.weekly).toEqual({ enabled: true, latest_id: def.id, latest_issue_no: 1 });
    // 已公布不能再改；主题期仍是第 2 期
    expect((await owner.patch(`/api/v1/admin/weekly/${def.id}`, { theme_title: "x", start_at: iso(Date.now()), end_at: iso(Date.now() + 99 * H) })).status).toBe(409);
    expect((await adminIssues()).find((i) => i.id === themed)?.issue_no).toBe(2);
  });

  it("主题期：只统计报名作品；结算前可移出；结算后不能再换主题", async () => {
    const t = (await adminIssues()).find((i) => i.id === themed)!;
    const prev = await owner.get(`/api/v1/admin/weekly/${themed}`);
    expect(prev.json.data.items).toEqual([expect.objectContaining({ content_id: fanContent, rank: 1, views: 3, points: 200 })]);
    expect(prev.json.data.entries).toEqual([expect.objectContaining({ content_id: fanContent })]);
    expect((await owner.post(`/api/v1/admin/weekly/${themed}/exclusions`, { content_id: fanContent, reason: "疑似刷量" })).status).toBe(200);
    expect((await owner.get(`/api/v1/admin/weekly/${themed}`)).json.data.items).toEqual([]);
    expect((await owner.del(`/api/v1/admin/weekly/${themed}/exclusions/${fanContent}`)).status).toBe(200);
    // 再安排一期只统计报名作品、但没有作品报名的主题期
    const empty = await owner.post("/api/v1/admin/weekly", { theme_title: "无人报名", theme_only: true, start_at: t.start_at, end_at: iso(Date.parse(t.end_at) + H) });
    expect(empty.status).toBe(201);
    const end = Date.parse(t.end_at);
    expect((await runWeekly(env as any, end + 2 * H)).weekly_settled).toBe(2);
    const th = await fan.get(`/api/v1/weekly/${themed}`);
    expect(th.json.data).toMatchObject({ issue: { issue_no: 2, theme_title: "雨夜名场面", theme_only: true }, items: [expect.objectContaining({ content_id: fanContent, rank: 1, points: 200 })] });
    expect((await fan.get(`/api/v1/weekly/${empty.json.data.id}`)).json.data).toMatchObject({ issue: { issue_no: 3 }, items: [] });
    expect((await fan.put(`/api/v1/submissions/${fanContent}/weekly`, { weekly_issue_id: null })).status).toBe(409);
    // 结算完又自动补了下一期默认期
    expect((await adminIssues()).filter((i) => i.status === "planned")).toEqual([expect.objectContaining({ issue_no: 4, theme_title: "" })]);
  });
});

describe("防下载与邮件", () => {
  it("跨站请求媒体被拒；加密密钥 no-store", async () => {
    const files = fakeHls();
    files["enc.key"] = { buf: new Uint8Array(16).fill(7), type: "key", mime: "application/octet-stream" };
    files["360p/index.m3u8"]!.buf = new TextEncoder().encode(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="../enc.key",IV=0x00000000000000000000000000000001\n#EXTINF:4.0,\nseg_00000.ts\n#EXTINF:2.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n`);
    const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 2, title: "第二集" });
    const p = await processUpload(owner, token, ct.json.data.content_id, files);
    expect(p.complete.status).toBe(200);
    const s = await owner.post(`/api/v1/admin/media-versions/${p.mediaVersionId}/preview-sessions`);
    const base = s.json.data.delivery.manifest_path.replace("master.m3u8", "");
    const key = await owner.get(`${base}enc.key`);
    expect(key.status).toBe(200);
    expect(key.headers.get("Cache-Control")).toBe("no-store");
    expect(key.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect((await owner.req("GET", `${base}enc.key`, undefined, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    void svc;
  });

  it("邮件服务未接入：发送验证码返回未配置；不能切换为邮箱验证注册", async () => {
    const r = await new Client().post("/api/v1/auth/email-codes", { email: "a@example.com", purpose: "register" });
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe("SERVICE_NOT_CONFIGURED");
    const s = await setSetting("site.registration_mode", "email_verified");
    expect(s.json.error.code).toBe("DEPENDENCY_NOT_READY");
  });

  it("可用邮箱登录（已绑定邮箱的账号）", async () => {
    await db().prepare(`UPDATE users SET email = 'fan1@example.com' WHERE login_name = 'fan1'`).run();
    const c = new Client();
    const r = await c.post("/api/v1/auth/sessions", { login_name: "FAN1@example.com", password: PASSWORD });
    expect(r.status).toBe(201);
  });
});

it("二创举报一次就入队，人工隐藏后退出发现页", async () => {
  const viewer = new Client();
  await viewer.login("other1", PASSWORD);
  const report = await viewer.post("/api/v1/reports", { target_type: "content", target_id: fanContent, reason_code: "infringement" });
  expect(report.status).toBe(201);
  const moderator = new Client();
  await moderator.login("fanreviewer", PASSWORD);
  const official = (globalThis as any).episodeContent;
  const otherReport = await viewer.post("/api/v1/reports", { target_type: "content", target_id: official, reason_code: "spam" });
  expect(otherReport.status).toBe(201);
  const invalid = await moderator.post(`/api/v1/admin/reports/${otherReport.json.data.report_id}/resolve?kind=fan_work`, { action: "dismiss", reason: "测试隔离" });
  expect(invalid.status).toBe(403);
  expect((await moderator.post(`/api/v1/admin/contents/${official}/suspensions`, { reason: "测试隔离", expected_version: 1 })).status).toBe(403);
  const queue = await moderator.get("/api/v1/admin/reports?kind=fan_work");
  expect(queue.json.data.every((r: {content_kind: string}) => r.content_kind === "fan_work")).toBe(true);
  expect(queue.json.data).toContainEqual(expect.objectContaining({ id: report.json.data.report_id, content_kind: "fan_work", report_count: 1 }));
  const decision = await moderator.post(`/api/v1/admin/reports/${report.json.data.report_id}/resolve?kind=fan_work`, { action: "hide_fan_work", reason: "核实侵权" });
  expect(decision.status).toBe(200);
  expect((await viewer.get("/api/v1/discover")).json.data.items).not.toContainEqual(expect.objectContaining({ content_id: fanContent }));
});

it("已通过列表可直接下架二创，无需举报记录", async () => {
  // Restore the preceding fixture to exercise the separate manual takedown path.
  await db().prepare("UPDATE contents SET publication_status='published' WHERE id=?1").bind(fanContent).run();
  const reviewer = new Client();
  await reviewer.login("fanreviewer", PASSWORD);
  const list = await reviewer.get("/api/v1/admin/submissions?status=approved");
  const item = list.json.data.find((r: {content_id: string}) => r.content_id === fanContent);
  expect(item).toMatchObject({ review_status: "approved", publication_status: "published", published_revision_id: fanRevision });
  expect((await reviewer.post(`/api/v1/admin/contents/${fanContent}/suspensions`, { reason: "人工复核下架", expected_version: item.content_version })).status).toBe(200);
  const all = await reviewer.get("/api/v1/admin/submissions?status=all");
  expect(all.json.data).toContainEqual(expect.objectContaining({ content_id: fanContent, publication_status: "suspended" }));
});

it("工作人员送出时绑定上传文件，关闭页面后完成切片并自动就绪", async () => {
  const created = await owner.post("/api/v1/admin/contents", { kind:"official_episode", series_id:seriesId, episode_no:77,title:"后台处理" });
  const {content_id,revision_id} = created.json.data;
  await owner.patch(`/api/v1/admin/contents/${content_id}/revisions/${revision_id}`, {rights_source:"own_work", ai_declaration:"none",expected_version:1});
  const processed = await processUpload(owner,token,content_id, fakeHls(), async (asset_id) => {
    const sent = await owner.post(`/api/v1/admin/contents/${content_id}/submit`, {revision_id,asset_id},{"Idempotency-Key":"pending-upload-test1"});
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    expect(await db().prepare("SELECT pending_asset_id FROM content_revisions WHERE id=?").bind(revision_id).first("pending_asset_id")).toBe(asset_id);
  });
  expect(await db().prepare("SELECT media_version_id, pending_asset_id, review_status FROM content_revisions WHERE id=?").bind(revision_id).first()).toEqual({
    media_version_id:processed.mediaVersionId, pending_asset_id:null, review_status:"submitted"
  });
});

