import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";

// 0008：后台开关“评论 / 投稿二创需先完成邮箱验证”
let owner: Client;
let seriesId: string;
let episode: string;
let member: Client;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  expect(s).toBeTruthy();
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
  return r;
}

const verifyEmail = (login: string) =>
  db().prepare(`UPDATE users SET email = ?2, email_verified_at = ?3 WHERE login_name = ?1`).bind(login, `${login}@example.com`, Date.now()).run();

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owneri");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw-i", title: "武凯凯武I" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  const token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "i" })).json.data.token;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集" });
  episode = ct.json.data.content_id;
  const rid = ct.json.data.revision_id;
  const r = await processUpload(owner, token, episode);
  await owner.patch(`/api/v1/admin/contents/${episode}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${episode}/submit`, { revision_id: rid }, { "Idempotency-Key": "i-submit-0001" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${episode}/publications`, { revision_id: rid }, { "Idempotency-Key": "i-publish-001" });

  await setSetting("site.registration_mode", "open");
  await setSetting("community.comment_review_mode", "post_moderation");
  member = new Client();
  expect((await member.post("/api/v1/auth/registrations", { login_name: "nomail1", display_name: "nomail1", password: PASSWORD })).status).toBe(201);
  await member.login("nomail1", PASSWORD);
});

describe("评论需先完成邮箱验证", () => {
  it("默认关闭：未验证邮箱也能评论", async () => {
    const boot = await new Client().get("/api/v1/site/bootstrap");
    expect(boot.json.data.features.comment_email_required).toBe("off");
    expect((await member.post(`/api/v1/contents/${episode}/comments`, { body_text: "默认可以评论" })).status).toBe(201);
  });

  it("开启后：未验证会员被拒并返回专用错误码；工作人员不受限；验证后可评论", async () => {
    await setSetting("community.comment_require_email", true);
    const boot = await new Client().get("/api/v1/site/bootstrap");
    expect(boot.json.data.features.comment_email_required).toBe("on");
    advance(20_000);
    const r = await member.post(`/api/v1/contents/${episode}/comments`, { body_text: "没验证" });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(r.json.error.message).toContain("账号设置");
    expect(r.json.error.details).toMatchObject({ action: "comment", settings_path: "/settings/account#email" });

    expect((await owner.post(`/api/v1/contents/${episode}/comments`, { body_text: "官方留言" })).status).toBe(201);

    await verifyEmail("nomail1");
    expect((await member.post(`/api/v1/contents/${episode}/comments`, { body_text: "验证后评论" })).status).toBe(201);
    await setSetting("community.comment_require_email", false);
  });
});

describe("投稿二创需先完成邮箱验证", () => {
  it("开启后：投稿资格显示未验证；新建投稿与上传都被拒；验证后可以投稿", async () => {
    await setSetting("submissions.enabled", true);
    for (const k of ["submissions.min_checkin_streak", "submissions.min_completed_episodes", "submissions.min_watch_minutes"]) await setSetting(k, 0);
    const m = new Client();
    expect((await m.post("/api/v1/auth/registrations", { login_name: "nomail2", display_name: "nomail2", password: PASSWORD })).status).toBe(201);
    await m.login("nomail2", PASSWORD);

    const before = await m.get("/api/v1/submissions/eligibility");
    expect(before.json.data).toMatchObject({ email_required: false, email_verified: true });

    await setSetting("submissions.require_email", true);
    expect((await new Client().get("/api/v1/site/bootstrap")).json.data.features.submission_email_required).toBe("on");
    const el = await m.get("/api/v1/submissions/eligibility");
    expect(el.json.data).toMatchObject({ email_required: true, email_verified: false, eligible: false });

    const denied = await m.post("/api/v1/submissions", { title: "我的二创", source_series_id: seriesId });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");

    // 关闭开关时建的草稿：开关打开后也不能上传影片
    await setSetting("submissions.require_email", false);
    const draft = await m.post("/api/v1/submissions", { title: "先建的草稿", source_series_id: seriesId });
    expect(draft.json.error ?? null).toBeNull();
    expect(draft.status).toBe(201);
    await setSetting("submissions.require_email", true);
    const up = await m.post("/api/v1/uploads", { purpose: "official_video", content_id: draft.json.data.content_id, file_name: "a.mp4", declared_mime: "video/mp4", size_bytes: 1024 });
    expect(up.status).toBe(403);
    expect(up.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");

    // 工作人员不受限
    expect((await owner.get("/api/v1/submissions/eligibility")).json.data).toMatchObject({ email_required: false, eligible: true });

    await verifyEmail("nomail2");
    expect((await m.get("/api/v1/submissions/eligibility")).json.data).toMatchObject({ email_required: true, email_verified: true, eligible: true });
    expect((await m.post("/api/v1/submissions", { title: "验证后投稿", source_series_id: seriesId })).status).toBe(201);
  });
});

describe("同时进行中的上传数可在后台调整（0012）", () => {
  it("会员超过上限被拒并提示实际数字；调高后可上传；工作人员不受限", async () => {
    await setSetting("submissions.require_email", false);
    const m = new Client();
    expect((await m.post("/api/v1/auth/registrations", { login_name: "upl3", display_name: "upl3", password: PASSWORD })).status).toBe(201);
    await m.login("upl3", PASSWORD);
    const a = (await m.post("/api/v1/submissions", { title: "作品A", source_series_id: seriesId })).json.data.content_id;
    const b = (await m.post("/api/v1/submissions", { title: "作品B", source_series_id: seriesId })).json.data.content_id;
    const up = (content_id: string, c = m) => c.post("/api/v1/uploads", { purpose: "official_video", content_id, file_name: "a.mp4", declared_mime: "video/mp4", size_bytes: 1024 });

    await setSetting("limits.max_active_uploads", 1);
    expect((await up(a)).status).toBe(201);
    const denied = await up(b);
    expect(denied.status).toBe(429);
    expect(denied.json.error.details).toMatchObject({ reason: "too_many_active_uploads", max: 1 });
    expect(denied.json.error.message).toContain("同时最多 1 个");

    await setSetting("limits.max_active_uploads", 3);
    expect((await up(b)).status).toBe(201);

    // 工作人员：上限为 1 时仍可同时上传多个官方影片
    await setSetting("limits.max_active_uploads", 1);
    const ep2 = (await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 2, title: "第二集" })).json.data.content_id;
    const ep3 = (await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 3, title: "第三集" })).json.data.content_id;
    expect((await up(ep2, owner)).status).toBe(201);
    expect((await up(ep3, owner)).status).toBe(201);
    await setSetting("limits.max_active_uploads", 2);
  });
});
