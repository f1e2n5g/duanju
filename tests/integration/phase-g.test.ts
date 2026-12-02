import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";

// 0006：邀请码 / 邀请链接注册、会员频率限制、后台草稿列表与上传者、官方作品数据
let owner: Client;
let seriesId: string;
let episode: string;
let token: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
  return r;
}

const reg = (c: Client, login: string, invite?: string) => c.post("/api/v1/auth/registrations", { login_name: login, display_name: login, password: PASSWORD, ...(invite !== undefined ? { invite } : {}) });

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerg");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw-g", title: "武凯凯武G" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "g" })).json.data.token;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集" });
  episode = ct.json.data.content_id;
  const rid = ct.json.data.revision_id;
  const r = await processUpload(owner, token, episode);
  await owner.patch(`/api/v1/admin/contents/${episode}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${episode}/submit`, { revision_id: rid }, { "Idempotency-Key": "g-submit-0001" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${episode}/publications`, { revision_id: rid }, { "Idempotency-Key": "g-publish-001" });
});

describe("邀请码注册", () => {
  let code: string;
  it("后台生成邀请码；必须填写正确的码；用完次数后失效", async () => {
    await setSetting("site.registration_mode", "invite_code");
    const g = await owner.post("/api/v1/admin/registration-invites", { kind: "code", max_uses: 2, expires_in_days: 7, note: "测试群" });
    expect(g.status).toBe(201);
    code = g.json.data.items[0].code;
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);

    expect((await reg(new Client(), "noinvite")).status).toBe(422);
    const bad = await reg(new Client(), "badinvite", "AAAA-BBBB-CCCC");
    expect(bad.status).toBe(409);
    expect(bad.json.error.message).toContain("邀请码无效");
    // 大小写、空格不敏感
    expect((await reg(new Client(), "codeuser1", ` ${code.toLowerCase()} `)).status).toBe(201);
    expect((await reg(new Client(), "codeuser2", code)).status).toBe(201);
    const third = await reg(new Client(), "codeuser3", code);
    expect(third.status).toBe(409);
    expect(third.json.error.message).toContain("次数已用完");

    const list = await owner.get("/api/v1/admin/registration-invites");
    const row = list.json.data.find((x: { code: string }) => x.code === code);
    expect(row).toMatchObject({ used_count: 2, remaining: 0, status: "used_up", note: "测试群" });
    const uses = await owner.get(`/api/v1/admin/registration-invites/${row.id}/uses`);
    expect(uses.json.data.map((u: { login_name: string }) => u.login_name).sort()).toEqual(["codeuser1", "codeuser2"]);
    const u = await db().prepare(`SELECT registered_via FROM users WHERE login_name = 'codeuser1'`).first<{ registered_via: string }>();
    expect(u!.registered_via).toBe("invite_code");
  });

  it("普通会员不能生成邀请", async () => {
    const m = new Client();
    await m.login("codeuser1", PASSWORD);
    expect((await m.post("/api/v1/admin/registration-invites", { kind: "code", max_uses: 5 })).status).toBe(403);
  });
});

describe("邀请链接注册", () => {
  it("链接有次数限制；可预检；作废后不能用；邀请码在链接模式下无效", async () => {
    await setSetting("site.registration_mode", "invite_link");
    const g = await owner.post("/api/v1/admin/registration-invites", { kind: "link", max_uses: 1, count: 2 });
    expect(g.status).toBe(201);
    const [a, b] = g.json.data.items as Array<{ id: string; code: string; url: string }>;
    expect(a!.url).toBe(`http://localhost/register?invite=${encodeURIComponent(a!.code)}`);
    const tok = new URL(a!.url).searchParams.get("invite")!;

    const pre = await new Client().get(`/api/v1/auth/registration-invites/check?invite=${encodeURIComponent(tok)}`);
    expect(pre.json.data).toMatchObject({ valid: true, kind: "link", remaining: 1 });
    expect((await reg(new Client(), "linkuser1", tok)).status).toBe(201);
    const after = await new Client().get(`/api/v1/auth/registration-invites/check?invite=${encodeURIComponent(tok)}`);
    expect(after.status).toBe(409);
    expect((await reg(new Client(), "linkuser2", tok)).status).toBe(409);

    expect((await owner.post(`/api/v1/admin/registration-invites/${b!.id}/revoke`)).status).toBe(200);
    expect((await reg(new Client(), "linkuser3", b!.code)).status).toBe(409);

    // 邀请码类型在链接模式下不能用
    const c = await owner.post("/api/v1/admin/registration-invites", { kind: "code", max_uses: 5 });
    expect((await reg(new Client(), "linkuser4", c.json.data.items[0].code)).status).toBe(409);
  });

  it("其他模式下邀请注册接口关闭", async () => {
    await setSetting("site.registration_mode", "invite_only");
    expect((await reg(new Client(), "closed1", "whatever-1234")).status).toBe(422);
    expect((await new Client().get("/api/v1/auth/registration-invites/check?invite=abc")).status).toBe(422);
  });
});

describe("频率限制（后台可调，工作人员不受限）", () => {
  let member: Client;
  beforeAll(async () => {
    member = new Client();
    await member.login("codeuser2", PASSWORD);
  });

  it("评论每小时上限按设置生效，提示具体原因", async () => {
    await setSetting("limits.comment_interval_seconds", 0);
    await setSetting("limits.comment_per_hour", 2);
    const post = (c: Client, t: string) => c.post(`/api/v1/contents/${episode}/comments`, { body_text: t });
    expect((await post(member, "一")).status).toBe(201);
    expect((await post(member, "二")).status).toBe(201);
    const third = await post(member, "三");
    expect(third.status).toBe(429);
    expect(third.json.error.message).toContain("每小时上限");
    // 工作人员不受限
    for (const t of ["甲", "乙", "丙"]) expect((await post(owner, t)).status).toBe(201);
    advance(3600_000);
    await member.login("codeuser2", PASSWORD);
    await owner.login("ownerg", PASSWORD);
    expect((await post(member, "四")).status).toBe(201);
  });

  it("评论间隔", async () => {
    await setSetting("limits.comment_interval_seconds", 30);
    await setSetting("limits.comment_per_hour", 100);
    const post = (t: string) => member.post(`/api/v1/contents/${episode}/comments`, { body_text: t });
    advance(31_000);
    expect((await post("五")).status).toBe(201);
    const fast = await post("六");
    expect(fast.status).toBe(429);
    expect(fast.json.error.message).toContain("间隔 30 秒");
    advance(31_000);
    expect((await post("七")).status).toBe(201);
  });

  it("新注册账号需等待", async () => {
    await setSetting("limits.new_account_wait_minutes", 10);
    await setSetting("site.registration_mode", "open");
    const fresh = new Client();
    expect((await reg(fresh, "freshuser")).status).toBe(201);
    const r = await fresh.post(`/api/v1/contents/${episode}/comments`, { body_text: "刚注册" });
    expect(r.status).toBe(429);
    expect(r.json.details?.reason ?? r.json.error.details.reason).toBe("new_account_wait");
    advance(11 * 60_000);
    expect((await fresh.post(`/api/v1/contents/${episode}/comments`, { body_text: "等够了" })).status).toBe(201);
    await setSetting("limits.new_account_wait_minutes", 0);
  });
});

describe("后台：投稿草稿列表与上传者", () => {
  it("草稿出现在后台“草稿”与“全部”；每日投稿上限按设置", async () => {
    await setSetting("submissions.min_checkin_streak", 0);
    await setSetting("submissions.min_completed_episodes", 0);
    await setSetting("submissions.min_watch_minutes", 0);
    await setSetting("limits.submission_per_day", 1);
    const m = new Client();
    await m.login("codeuser1", PASSWORD);
    const s1 = await m.post("/api/v1/submissions", { title: "草稿一", source_series_id: seriesId });
    expect(s1.status).toBe(201);
    const s2 = await m.post("/api/v1/submissions", { title: "草稿二", source_series_id: seriesId });
    expect(s2.status).toBe(429);
    expect(s2.json.error.message).toContain("最多新建 1 件");

    const drafts = await owner.get("/api/v1/admin/submissions?status=draft");
    const d = drafts.json.data.find((x: { content_id: string }) => x.content_id === s1.json.data.content_id);
    expect(d).toMatchObject({ title: "草稿一", login_name: "codeuser1", review_status: "draft", upload_count: 0, user_status: "active" });
    const all = await owner.get("/api/v1/admin/submissions?status=all");
    expect(all.json.data.some((x: { content_id: string }) => x.content_id === s1.json.data.content_id)).toBe(true);
    expect((await owner.get("/api/v1/admin/submissions?status=bogus")).status).toBe(422);
  });

  it("媒体处理任务显示上传者与来源，可按来源筛选", async () => {
    const jobs = await owner.get("/api/v1/admin/media/jobs");
    expect(jobs.json.data[0]).toMatchObject({ uploader_login: "ownerg", origin: "official", uploader_is_staff: 1 });
    const fan = await owner.get("/api/v1/admin/media/jobs?origin=fan");
    expect(fan.json.data.every((j: { origin: string }) => j.origin === "fan")).toBe(true);
  });
});

describe("官方作品数据", () => {
  it("观看、观看时长、看完按作品与单集汇总；趋势按天补齐", async () => {
    const viewer = new Client();
    await viewer.login("linkuser1", PASSWORD);
    const s = await viewer.post("/api/v1/playback/sessions", { content_id: episode, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    const sid = s.json.data.playback_session_id;
    await viewer.put(`/api/v1/me/progress/${episode}`, { playback_session_id: sid, sequence: 1, position_ms: 0 });
    advance(5_000);
    await viewer.put(`/api/v1/me/progress/${episode}`, { playback_session_id: sid, sequence: 2, position_ms: 5_800 });

    const r = await owner.get("/api/v1/admin/analytics/official?days=7");
    expect(r.status).toBe(200);
    expect(r.json.data.trend).toHaveLength(7);
    const item = r.json.data.items.find((i: { content_id: string }) => i.content_id === episode);
    expect(item.views).toBeGreaterThanOrEqual(1);
    expect(item.views_range).toBeGreaterThanOrEqual(1);
    expect(item.watch_seconds).toBeGreaterThanOrEqual(5);
    expect(item.completions).toBe(1);
    expect(item.starters).toBe(1);
    expect(item.comments).toBe(0); // 先审后发：评论尚未通过审核，不计入
    const series = r.json.data.series.find((x: { series_id: string }) => x.series_id === seriesId);
    expect(series).toMatchObject({ episodes: 1, series_title: "武凯凯武G" });
    const today = r.json.data.trend[6];
    expect(today.watch_seconds).toBeGreaterThanOrEqual(5);
    expect(today.completions).toBe(1);

    expect((await owner.get("/api/v1/admin/analytics/official?days=5")).status).toBe(422);
    expect((await viewer.get("/api/v1/admin/analytics/official")).status).toBe(403);
  });
});

it("站长调整等级后每日十件，限量徽章不可超发，可收回", async () => {
  const id=await db().prepare("SELECT id FROM users WHERE login_name='codeuser1'").first<string>("id");
  const other=await db().prepare("SELECT id FROM users WHERE login_name='codeuser2'").first<string>("id");
  const path=`/api/v1/admin/users/${id}/achievements`;
  const m=new Client();await m.login("codeuser1",PASSWORD);
  expect((await m.post(path,{action:"level",level:4})).status).not.toBe(200);
  await owner.reauth(PASSWORD);
  expect((await owner.post(path,{action:"level",level:4})).status).toBe(200);
  expect((await m.get("/api/v1/submissions/eligibility")).json.data.limits.daily_count).toBe(10);
  const count=await db().prepare("SELECT COUNT(*) AS n FROM contents WHERE kind='fan_work' AND created_by=? AND created_at>=(SELECT MAX(created_at) FROM contents WHERE created_by=? AND kind='fan_work')-86400000").bind(id,id).first<number>("n");
  for(let i=count??0;i<10;i++) expect((await m.post("/api/v1/submissions",{title:"额度测试",source_series_id:seriesId})).status).toBe(201);
  expect((await m.post("/api/v1/submissions",{title:"超额",source_series_id:seriesId})).status).toBe(429);
  expect((await owner.post(path,{action:"create",name:"纪念",image:"data:image/png;base64,iVBORw0KGgo=",cap:1})).status).toBe(200);
  const badge=(await owner.get(path)).json.data.badges[0].id;
  expect((await owner.post(path,{action:"grant",badge})).status).toBe(200);
  expect((await owner.post(`/api/v1/admin/users/${other}/achievements`,{action:"grant",badge})).status).toBe(409);
  expect((await owner.post(path,{action:"revoke",badge})).status).toBe(200);
  expect((await owner.post(path,{action:"level",level:20})).status).toBe(200);
  expect((await m.get("/api/v1/submissions/eligibility")).json.data.limits.daily_count).toBe(20);
  expect((await owner.post(path,{action:"level",level:21})).status).not.toBe(200);
  expect((await owner.post(path,{action:"level",level:0})).status).toBe(200);
});

it("徽章管理可独立创建和编辑，会员无权访问", async () => {
  const member = new Client();
  await member.login("codeuser1", PASSWORD);
  expect((await member.get("/api/v1/admin/badges")).status).toBe(403);
  await owner.reauth(PASSWORD);
  const badge = {name:"限量纪念章",cap:3,image:"data:image/png;base64,iVBORw0KGgo="};
  const created = await owner.post("/api/v1/admin/badges",badge);
  expect(created.status).toBe(200);
  const id = created.json.data.id;
  expect((await owner.post("/api/v1/admin/badges",{...badge,id,name:"春日纪念章",cap:2})).status).toBe(200);
  const list = await owner.get("/api/v1/admin/badges");
  expect(list.json.data.find((b:{id:string})=>b.id===id)).toMatchObject({name:"春日纪念章",issued:0,cap:2});
});

it("站主可按工作人员查看实际完成的审核", async () => {
  const staff = await owner.get("/api/v1/admin/staff");
  expect(staff.status).toBe(200);
  const mine = staff.json.data.find((row: {is_self:boolean}) => row.is_self);
  expect(mine.approvals.tasks["content.review"]).toBe(1);
  expect(mine.approvals.total).toBeGreaterThanOrEqual(1);
});
