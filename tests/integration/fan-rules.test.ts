import { beforeAll, describe, expect, it } from "vitest";
import { inviteStaff, Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { fakeHls, processUpload } from "./media-fixtures";

/** 二创投稿规范：集数与警告标签、720p 下限、违规累进处罚、禁止投稿、申诉 */
let owner: Client;
let fan: Client;
let reviewer: Client;
let seriesId: string;
let token: string;
const HD = { width: 720, height: 1280 };
const DAY = 86_400_000;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

const META = { ai_declaration: "none", accept_terms: true, source_episodes: [1, 2], warning_tags: ["ooc"] };

/** 新建并送审一件二创；approve=true 时由审核员通过发布 */
async function fanWork(title: string, opts: { dims?: { width: number; height: number }; approve?: boolean } = {}) {
  const r = await fan.post("/api/v1/submissions", { title, source_series_id: seriesId });
  expect(r.status).toBe(201);
  const { content_id, revision_id } = r.json.data as { content_id: string; revision_id: string };
  const p = await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { ...META, expected_version: 1 });
  expect(p.status).toBe(200);
  await processUpload(fan, token, content_id, fakeHls(), async (asset_id) => {
    expect((await fan.post(`/api/v1/submissions/${content_id}/submit`, { revision_id, asset_id })).status).toBe(200);
  }, opts.dims ?? HD);
  if (opts.approve) {
    const q = await reviewer.get("/api/v1/admin/submissions?status=submitted");
    const row = q.json.data.find((x: { content_id: string }) => x.content_id === content_id);
    expect(row).toBeTruthy();
    const ap = await reviewer.post(`/api/v1/admin/revisions/${revision_id}/reviews`, { decision: "approved", reason: "ok", expected_version: row.edit_version });
    expect(ap.json.data.published).toBe(true);
  }
  return { content_id, revision_id };
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerfr");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "fr", title: "规范测试剧" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t" })).json.data.token;
  for (const n of [1, 2]) {
    const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: n, title: `第${n}集` });
    const up = await processUpload(owner, token, ct.json.data.content_id);
    const rid = ct.json.data.revision_id;
    await owner.patch(`/api/v1/admin/contents/${ct.json.data.content_id}/revisions/${rid}`, { media_version_id: up.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
    await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/submit`, { revision_id: rid }, { "Idempotency-Key": `fr-submit-ep-${n}` });
    await owner.reauth(PASSWORD);
    await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
    await owner.post(`/api/v1/admin/contents/${ct.json.data.content_id}/publications`, { revision_id: rid }, { "Idempotency-Key": `fr-publish-ep-${n}` });
  }
  await setSetting("submissions.min_checkin_streak", 0);
  await setSetting("submissions.min_completed_episodes", 0);
  await setSetting("submissions.min_watch_minutes", 0);
  for (const k of ["limits.submission_per_day", "limits.submission_lv2", "limits.submission_lv3"]) await setSetting(k, 10);
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "fr-fan-000001" });
  fan = new Client();
  await fan.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "fanfr", password: PASSWORD, display_name: "规范测试粉" });
  reviewer = await inviteStaff(owner, { role_key: "intake_reviewer", scope_mode: "all" }, "frreviewer");
}, 60_000); // 准备两集正片 + 多项设置，全套并行跑时 10 秒不够

describe("投稿资料：集数出处、剧透与警告标签", () => {
  it("不能填未上架的集数；未填集数和警告标签不能送审", async () => {
    const r = await fan.post("/api/v1/submissions", { title: "未填资料", source_series_id: seriesId });
    const { content_id, revision_id } = r.json.data;
    const bad = await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { source_episodes: [9], expected_version: 1 });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.json)).toContain("第 9 集");
    const badTag = await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { warning_tags: ["nsfw"], expected_version: 1 });
    expect(badTag.status).toBe(422);
    await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { ai_declaration: "none", accept_terms: true, expected_version: 1 });
    const sub = await fan.post(`/api/v1/submissions/${content_id}/submit`, { revision_id });
    expect(sub.status).toBe(422);
    const text = JSON.stringify(sub.json);
    expect(text).toContain("素材出处");
    expect(text).toContain("警告标签");
    // 只有花絮、没有正片的原作：勾「没有使用正片画面」（空数组）就算填好
    const d = await fan.get(`/api/v1/submissions/${content_id}`);
    expect(d.json.data.revisions[0].source_episodes).toBeNull();
    const none = await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { source_episodes: [], warning_tags: [], expected_version: d.json.data.revisions[0].edit_version });
    expect(none.status).toBe(200);
    expect((await fan.get(`/api/v1/submissions/${content_id}`)).json.data.revisions[0].source_episodes).toEqual([]);
    const again = JSON.stringify((await fan.post(`/api/v1/submissions/${content_id}/submit`, { revision_id })).json);
    expect(again).not.toContain("素材出处");
    expect(again).not.toContain("警告标签");
  });

  it("资料随作品显示在后台审核与前台；送审后不能再改", async () => {
    const { content_id, revision_id } = await fanWork("有标签的作品");
    const q = await reviewer.get("/api/v1/admin/submissions?status=submitted");
    const row = q.json.data.find((x: { content_id: string }) => x.content_id === content_id);
    expect(row.source_episodes).toEqual([1, 2]);
    expect(row.warning_tags).toEqual(["ooc"]);
    expect(row.spoiler_upto).toBeNull();
    // 送审后资料冻结
    const frozen = await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { warning_tags: [], expected_version: row.edit_version });
    expect(frozen.status).toBeGreaterThanOrEqual(400);
    const ap = await reviewer.post(`/api/v1/admin/revisions/${revision_id}/reviews`, { decision: "approved", reason: "ok", expected_version: row.edit_version });
    expect(ap.json.data.published).toBe(true);
    const disc = await fan.get(`/api/v1/discover?id=${content_id}`);
    expect(disc.json.data.items[0].warning_tags).toEqual(["ooc"]);
    expect(disc.json.data.items[0].source_episodes).toEqual([1, 2]);
  });
});

describe("清晰度下限 720p", () => {
  it("低于 720p：后台处理完退回草稿并说明；重新挂上同一支影片也不能送审", async () => {
    const r = await fan.post("/api/v1/submissions", { title: "低清作品", source_series_id: seriesId });
    const { content_id, revision_id } = r.json.data;
    await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { ...META, expected_version: 1 });
    const up = await processUpload(fan, token, content_id, fakeHls(), async (asset_id) => {
      expect((await fan.post(`/api/v1/submissions/${content_id}/submit`, { revision_id, asset_id })).status).toBe(200);
    }, { width: 360, height: 640 });
    const d = await fan.get(`/api/v1/submissions/${content_id}`);
    expect(d.json.data.revisions[0].review_status).toBe("draft");
    expect(d.json.data.revisions[0].processing_error).toContain("720p");
    const ev = d.json.data.revisions[0].edit_version;
    await fan.patch(`/api/v1/submissions/${content_id}/revisions/${revision_id}`, { media_version_id: up.mediaVersionId, expected_version: ev });
    const sub = await fan.post(`/api/v1/submissions/${content_id}/submit`, { revision_id });
    expect(sub.status).toBe(422);
    expect(JSON.stringify(sub.json)).toContain("720p");
  });
});

describe("违规累进、禁止投稿与申诉", () => {
  let first: string;
  let second: string;
  it("第一次违规：下架并警告，作者收到通知；文件保留", async () => {
    first = (await fanWork("第一件违规", { approve: true })).content_id;
    const v = await reviewer.post(`/api/v1/admin/fanworks/${first}/violations`, { category: "footage", reason: "连续使用正片 28 秒" });
    expect(v.status).toBe(201);
    expect(v.json.data).toMatchObject({ penalty: "warning", took_down: true, prior_violations: 0 });
    const ct = await db().prepare(`SELECT publication_status FROM contents WHERE id = ?1`).bind(first).first<{ publication_status: string }>();
    expect(ct!.publication_status).toBe("suspended");
    const files = await db().prepare(`SELECT COUNT(*) AS n FROM media_assets WHERE content_id = ?1`).bind(first).first<{ n: number }>();
    expect(files!.n).toBeGreaterThan(0);
    expect((await fan.get(`/api/v1/discover?id=${first}`)).json.data.items).toHaveLength(0);
    const n = await fan.get("/api/v1/notifications");
    expect(n.json.data.some((x: { title: string }) => x.title.includes("违反投稿规范"))).toBe(true);
    // 警告不影响继续投稿
    expect((await fan.get("/api/v1/submissions/eligibility")).json.data.ban).toBeNull();
  });

  it("第二次违规：禁止投稿 3 天，期间不能新建或送审；期满恢复", async () => {
    second = (await fanWork("第二件违规", { approve: true })).content_id;
    const draft = (await fan.post("/api/v1/submissions", { title: "禁投前的草稿", source_series_id: seriesId })).json.data;
    const v = await reviewer.post(`/api/v1/admin/fanworks/${second}/violations`, { category: "mislabel", reason: "封面直接写出结局" });
    expect(v.json.data.penalty).toBe("suspend");
    const until = Date.parse(v.json.data.ban_until);
    expect(until - Date.now()).toBeGreaterThan(3 * DAY - 60_000);
    const el = await fan.get("/api/v1/submissions/eligibility");
    expect(el.json.data.eligible).toBe(false);
    expect(el.json.data.ban.permanent).toBe(false);
    const blocked = await fan.post("/api/v1/submissions", { title: "禁投中", source_series_id: seriesId });
    expect(blocked.status).toBe(403);
    expect(blocked.json.error.details.reason).toBe("submission_banned");
    expect((await fan.post(`/api/v1/submissions/${draft.content_id}/submit`, { revision_id: draft.revision_id })).status).toBe(403);
    advance(3 * DAY + 60_000);
    await fan.login("fanfr", PASSWORD);
    await reviewer.login("frreviewer", PASSWORD);
    await owner.login("ownerfr", PASSWORD);
    expect((await fan.get("/api/v1/submissions/eligibility")).json.data.ban).toBeNull();
  });

  it("申诉：每条只能一次；记录人不能处理自己记的违规；申诉成立撤销违规并恢复作品", async () => {
    const list = await fan.get("/api/v1/me/fan-violations");
    expect(list.json.data).toHaveLength(2);
    const v2 = list.json.data.find((x: { content_id: string }) => x.content_id === second);
    expect(v2.can_appeal).toBe(true);
    const a = await fan.post(`/api/v1/me/fan-violations/${v2.id}/appeal`, { body_text: "封面没有写结局，只是角色合照" });
    expect(a.status).toBe(201);
    expect((await fan.post(`/api/v1/me/fan-violations/${v2.id}/appeal`, { body_text: "再申诉一次可以吗" })).status).toBeGreaterThanOrEqual(400);
    const pending = await owner.get("/api/v1/admin/fan-violations?view=appeals");
    expect(pending.json.data).toHaveLength(1);
    const appealId = pending.json.data[0].appeal.id;
    expect((await reviewer.post(`/api/v1/admin/fan-appeals/${appealId}`, { decision: "overturned", reply: "自己改判" })).status).toBe(403);
    const ok = await owner.post(`/api/v1/admin/fan-appeals/${appealId}`, { decision: "overturned", reply: "复核后封面无剧透，撤销处理" });
    expect(ok.status).toBe(200);
    expect(ok.json.data.restored).toBe(true);
    expect((await fan.get(`/api/v1/discover?id=${second}`)).json.data.items).toHaveLength(1);
    const after = (await fan.get("/api/v1/me/fan-violations")).json.data.find((x: { id: string }) => x.id === v2.id);
    expect(after.status).toBe("revoked");
    expect(after.appeal.status).toBe("overturned");
    // 被撤销的不计入累进：再违规一次仍按“第二次”处理（禁投 3 天），不是第三次
  });

  it("红线：直接永久禁止投稿，时间过去也不解除", async () => {
    const third = (await fanWork("红线作品", { approve: true })).content_id;
    const v = await reviewer.post(`/api/v1/admin/fanworks/${third}/violations`, { category: "real_person", reason: "AI 换脸演员本人" });
    expect(v.json.data).toMatchObject({ penalty: "permanent", ban_until: null, prior_violations: 1 });
    advance(30 * DAY);
    await fan.login("fanfr", PASSWORD);
    const el = await fan.get("/api/v1/submissions/eligibility");
    expect(el.json.data.ban.permanent).toBe(true);
    expect((await fan.post("/api/v1/submissions", { title: "还能投吗", source_series_id: seriesId })).status).toBe(403);
  });

  it("非二创内容不能记违规；普通会员不能看后台违规列表", async () => {
    expect((await fan.get("/api/v1/admin/fan-violations?view=all")).status).toBe(403);
    const ep = await db().prepare(`SELECT content_id FROM episodes LIMIT 1`).first<{ content_id: string }>();
    await reviewer.login("frreviewer", PASSWORD);
    expect((await reviewer.post(`/api/v1/admin/fanworks/${ep!.content_id}/violations`, { category: "other", reason: "x" })).status).toBe(404);
  });
});
