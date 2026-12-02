import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";
import { runScheduled } from "../../src/worker/jobs/scheduled";

/** 即时在线人数：页面回报、正在观看人数（公开）、后台全站在线 */
let owner: Client;
let fan: Client;
let seriesId: string;
let cid: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
}
const play = (c: Client) => c.post("/api/v1/playback/sessions", { content_id: cid, client_capabilities: { native_hls: true, device_class: "mobile_web" } });

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerlive");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "live", title: "在线测试剧" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  const token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t" })).json.data.token;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集" });
  cid = ct.json.data.content_id;
  const r = await processUpload(owner, token, cid);
  const rid = ct.json.data.revision_id;
  await owner.patch(`/api/v1/admin/contents/${cid}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${cid}/submit`, { revision_id: rid }, { "Idempotency-Key": "live-submit-01" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${cid}/publications`, { revision_id: rid }, { "Idempotency-Key": "live-publish-1" });
  await setSetting("site.public_access", true);
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "live-fan-00001" });
  fan = new Client();
  await fan.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "livefan", password: PASSWORD, display_name: "在线粉丝" });
});

describe("即时在线人数", () => {
  const browsing = new Client();
  const viewer = new Client();

  it("游客第一次回报只发 Cookie 不记录；之后才算在线", async () => {
    const a = await browsing.post("/api/v1/presence", { page: "community" });
    expect(a.status).toBe(200);
    expect(a.json.data.recorded).toBe(false);
    const b = await browsing.post("/api/v1/presence", { page: "community" });
    expect(b.json.data.recorded).toBe(true);
    // 未知页面类型归为 other，不报错
    expect((await browsing.post("/api/v1/presence", { page: "<script>" })).status).toBe(200);
    const row = await db().prepare(`SELECT page FROM presence WHERE visitor_key LIKE 'a:%'`).first<{ page: string }>();
    expect(row?.page).toBe("other");
    await browsing.post("/api/v1/presence", { page: "community" });
  });

  it("播放会话返回本集 / 本剧正在观看人数，同一人只算一次", async () => {
    const s1 = await play(fan);
    expect(s1.status).toBe(201);
    expect(s1.json.data.live).toEqual({ content: 1, series: 1 });
    const again = await play(fan); // 同一会员再开一个分页
    expect(again.json.data.live).toEqual({ content: 1, series: 1 });
    const s2 = await play(viewer);
    expect(s2.json.data.live).toEqual({ content: 2, series: 2 });
    const ref = await fan.post(`/api/v1/playback/sessions/${s1.json.data.playback_session_id}/refresh`);
    expect(ref.json.data.live).toEqual({ content: 2, series: 2 });
  });

  it("作品页可公开查询正在观看人数", async () => {
    const r = await new Client().get(`/api/v1/live/series/${seriesId}`);
    expect(r.status).toBe(200);
    expect(r.json.data.watching).toBe(2);
    expect(r.json.data.contents[cid]).toBe(2);
    expect((await new Client().get(`/api/v1/live/series/se_nope`)).status).toBe(404);
  });

  it("后台看全站在线：浏览中的游客 + 看剧的人（去重）；非工作人员不能看", async () => {
    const r = await owner.get("/api/v1/admin/live");
    expect(r.status).toBe(200);
    expect(r.json.data.online).toBe(3);
    expect(r.json.data.members).toBe(1);
    expect(r.json.data.guests).toBe(2);
    expect(r.json.data.watching).toBe(2);
    expect(r.json.data.watching_list[0]).toMatchObject({ content_id: cid, n: 2, episode_no: 1, series_title: "在线测试剧" });
    expect(r.json.data.pages).toEqual([{ page: "community", n: 1 }]);
    expect((await fan.get("/api/v1/admin/live")).status).toBe(403);
    expect((await new Client().get("/api/v1/admin/live")).status).toBe(401);
  });

  it("停止续签 60 秒后不再算正在观看；定时任务记录在线样本", async () => {
    advance(70_000);
    await browsing.post("/api/v1/presence", { page: "home" }); // 页面类型变了，立即写入
    const r = await owner.get("/api/v1/admin/live");
    expect(r.json.data.watching).toBe(0);
    expect(r.json.data.online).toBe(1);
    await runScheduled(env as never, Date.now());
    const n = await db().prepare(`SELECT online, watching FROM online_samples ORDER BY sampled_at DESC LIMIT 1`).first<{ online: number; watching: number }>();
    expect(n).toEqual({ online: 1, watching: 0 });
    const after = await owner.get("/api/v1/admin/live");
    expect(after.json.data.today.samples.length).toBeGreaterThanOrEqual(1);
    expect(after.json.data.today.peak_online).toBeGreaterThanOrEqual(1);
    // 回报超过 150 秒就不算在线
    advance(200_000);
    expect((await owner.get("/api/v1/admin/live")).json.data.online).toBe(0);
  });
});
