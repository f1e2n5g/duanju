import { beforeAll, describe, expect, it } from "vitest";
import { inviteStaff, Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { fakeHls, processUpload } from "./media-fixtures";
import { splitPoints } from "../../src/worker/services/collab";

/** 联合投稿：邀请 → 接受 → 送审 → 积分平分；违规两人都记；拒绝后不能送审 */
let owner: Client;
let alice: Client;
let bob: Client;
let reviewer: Client;
let seriesId: string;
let token: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

async function member(login: string, name: string, key: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": key });
  const c = new Client();
  await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: name });
  return c;
}

async function draft(title: string) {
  const r = await alice.post("/api/v1/submissions", { title, source_series_id: seriesId });
  expect(r.status).toBe(201);
  const { content_id, revision_id } = r.json.data as { content_id: string; revision_id: string };
  await alice.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { ai_declaration: "none", accept_terms: true, source_episodes: [1], warning_tags: [], expected_version: 1 });
  return { content_id, revision_id };
}

async function points(login: string, key: string) {
  return db().prepare(`SELECT l.delta FROM points_ledger l JOIN users u ON u.id = l.user_id WHERE u.login_name = ?1 AND l.source_key = ?2`).bind(login, key).first<{ delta: number }>();
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerco");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "co", title: "联合测试剧" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t" })).json.data.token;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第1集" });
  const up = await processUpload(owner, token, ct.json.data.content_id);
  const rid = ct.json.data.revision_id;
  await owner.patch(`/api/v1/admin/contents/${ct.json.data.content_id}/revisions/${rid}`, { media_version_id: up.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/submit`, { revision_id: rid }, { "Idempotency-Key": "co-submit-ep-1" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/publications`, { revision_id: rid }, { "Idempotency-Key": "co-publish-ep-1" });
  for (const k of ["submissions.min_checkin_streak", "submissions.min_completed_episodes", "submissions.min_watch_minutes"]) await setSetting(k, 0);
  for (const k of ["limits.submission_per_day", "limits.submission_lv2"]) await setSetting(k, 10);
  await setSetting("kpi.tiers", [{ score: 1, points: 5 }]);
  alice = await member("alice", "爱丽丝", "co-alice-0001");
  bob = await member("bob", "小鲍", "co-bob-00001");
  reviewer = await inviteStaff(owner, { role_key: "intake_reviewer", scope_mode: "all" }, "coreviewer");
}, 60_000);

describe("积分平分", () => {
  it("奇数多的 1 分归主投稿人", () => {
    expect(splitPoints(20, true)).toEqual({ main: 10, co: 10 });
    expect(splitPoints(5, true)).toEqual({ main: 3, co: 2 });
    expect(splitPoints(1, true)).toEqual({ main: 1, co: 0 });
    expect(splitPoints(7, false)).toEqual({ main: 7, co: 0 });
  });
});

describe("联合投稿流程", () => {
  let work: { content_id: string; revision_id: string };
  it("邀请：不能邀请自己或不存在的人；对方接受前不能送审", async () => {
    work = await draft("两人合剪");
    expect((await alice.put(`/api/v1/submissions/${work.content_id}/collaborator`, { name: "alice" })).status).toBe(422);
    expect((await alice.put(`/api/v1/submissions/${work.content_id}/collaborator`, { name: "nobody-here" })).status).toBe(422);
    // 别人不能替作品邀请
    expect((await bob.put(`/api/v1/submissions/${work.content_id}/collaborator`, { name: "alice" })).status).toBe(404);
    const inv = await alice.put(`/api/v1/submissions/${work.content_id}/collaborator`, { name: "小鲍" });
    expect(inv.status).toBe(200);
    expect(inv.json.data.collaborator.status).toBe("pending");
    const n = await bob.get("/api/v1/notifications");
    expect(n.json.data.some((x: { title: string }) => x.title.includes("邀请你联合投稿"))).toBe(true);
    const sub = await alice.post(`/api/v1/submissions/${work.content_id}/submit`, { revision_id: work.revision_id });
    expect(sub.status).toBe(422);
    expect(JSON.stringify(sub.json)).toContain("合作者还没有接受");
  });

  it("接受后送审、通过：两人共同署名，上架奖励与热度奖励平分", async () => {
    const list = await bob.get("/api/v1/me/collab-invites");
    expect(list.json.data[0]).toMatchObject({ content_id: work.content_id, status: "pending", inviter: "爱丽丝" });
    expect((await bob.post(`/api/v1/me/collab-invites/${work.content_id}`, { accept: true })).status).toBe(200);
    expect((await bob.post(`/api/v1/me/collab-invites/${work.content_id}`, { accept: false })).status).toBeGreaterThanOrEqual(400);
    await processUpload(alice, token, work.content_id, fakeHls(), async (asset_id) => {
      expect((await alice.post(`/api/v1/submissions/${work.content_id}/submit`, { revision_id: work.revision_id, asset_id })).status).toBe(200);
    }, { width: 720, height: 1280 });
    const q = await reviewer.get("/api/v1/admin/submissions?status=submitted");
    const row = q.json.data.find((x: { content_id: string }) => x.content_id === work.content_id);
    expect(row.co_author).toBe("小鲍");
    const ap = await reviewer.post(`/api/v1/admin/revisions/${work.revision_id}/reviews`, { decision: "approved", reason: "ok", expected_version: row.edit_version });
    expect(ap.json.data.published).toBe(true);
    expect((await points("alice", `fanwork:${work.content_id}`))?.delta).toBe(10);
    expect((await points("bob", `fanwork:${work.content_id}:co`))?.delta).toBe(10);
    const disc = await bob.get(`/api/v1/discover?id=${work.content_id}`);
    expect(disc.json.data.items[0]).toMatchObject({ author: "爱丽丝", co_author: "小鲍" });
    // 发布后不能再更换合作者
    expect((await alice.del(`/api/v1/submissions/${work.content_id}/collaborator`)).status).toBe(409);
    // 热度奖励：1 分档 5 积分 → 3 / 2
    await bob.post("/api/v1/playback/sessions", { content_id: work.content_id, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    await owner.reauth(PASSWORD);
    expect((await owner.post("/api/v1/admin/fanworks/kpi/run", {})).status).toBe(200);
    expect((await points("alice", `kpi:${work.content_id}:0`))?.delta).toBe(3);
    expect((await points("bob", `kpi:${work.content_id}:0:co`))?.delta).toBe(2);
  });

  it("违规：两位作者各记一次", async () => {
    const v = await reviewer.post(`/api/v1/admin/fanworks/${work.content_id}/violations`, { category: "footage", reason: "正片超过 15 秒" });
    expect(v.status).toBe(201);
    expect(v.json.data.collaborator_penalty.penalty).toBe("warning");
    expect((await alice.get("/api/v1/me/fan-violations")).json.data).toHaveLength(1);
    expect((await bob.get("/api/v1/me/fan-violations")).json.data).toHaveLength(1);
  });

  it("拒绝后不能送审；移除合作者后可以", async () => {
    const w = await draft("被拒的合作");
    await alice.put(`/api/v1/submissions/${w.content_id}/collaborator`, { name: "bob" });
    await bob.post(`/api/v1/me/collab-invites/${w.content_id}`, { accept: false });
    const sub = await alice.post(`/api/v1/submissions/${w.content_id}/submit`, { revision_id: w.revision_id });
    expect(JSON.stringify(sub.json)).toContain("拒绝了联合投稿邀请");
    expect((await alice.del(`/api/v1/submissions/${w.content_id}/collaborator`)).status).toBe(200);
    const again = await alice.post(`/api/v1/submissions/${w.content_id}/submit`, { revision_id: w.revision_id });
    expect(JSON.stringify(again.json)).not.toContain("合作者");
  });
});
