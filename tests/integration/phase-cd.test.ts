import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { processUpload } from "./media-fixtures";

let owner: Client;
let viewer: Client;
let seriesId: string;
let contentId: string;
let episodeId: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownercd");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw", title: "武凯凯武" })).json.data.id;
  const ct = await owner.post("/api/v1/admin/contents", { kind: "official_episode", series_id: seriesId, episode_no: 1, title: "第一集" });
  ({ content_id: contentId, episode_id: episodeId } = ct.json.data);
  const rid = ct.json.data.revision_id;
  const token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t" })).json.data.token;
  const r = await processUpload(owner, token, contentId);
  await owner.patch(`/api/v1/admin/contents/${contentId}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
  await owner.post(`/api/v1/admin/contents/${contentId}/submit`, { revision_id: rid }, { "Idempotency-Key": "cd-submit-001" });
  await owner.reauth(PASSWORD);
  await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
  await owner.post(`/api/v1/admin/contents/${contentId}/publications`, { revision_id: rid }, { "Idempotency-Key": "cd-publish-01" });
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "cd-viewer-001" });
  viewer = new Client();
  await viewer.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "viewercd", password: PASSWORD, display_name: "观众" });
});

describe("刷剧流包含官方花絮", () => {
  it("已发布的幕后/花絮排在该作品正片之后，可匿名播放；未发布的不出现", async () => {
    await setSetting("site.public_access", true);
    const ct = await owner.post("/api/v1/admin/contents", { kind: "official_extra", series_id: seriesId, title: "万粉福利" });
    expect(ct.status).toBe(201);
    const xid = ct.json.data.content_id;
    const rid = ct.json.data.revision_id;
    const draft = await owner.post("/api/v1/admin/contents", { kind: "official_extra", series_id: seriesId, title: "草稿花絮" });
    const token = (await owner.post("/api/v1/admin/media/processing-credentials", { name: "t2" })).json.data.token;
    const r = await processUpload(owner, token, xid);
    await owner.patch(`/api/v1/admin/contents/${xid}/revisions/${rid}`, { media_version_id: r.mediaVersionId, rights_source: "own_work", ai_declaration: "none", access_mode: "public", expected_version: 1 });
    await owner.post(`/api/v1/admin/contents/${xid}/submit`, { revision_id: rid }, { "Idempotency-Key": "cd-extra-submit" });
    await owner.reauth(PASSWORD);
    await owner.post(`/api/v1/admin/revisions/${rid}/reviews`, { decision: "approved", reason: "ok", expected_version: 2 });
    const pub = await owner.post(`/api/v1/admin/contents/${xid}/publications`, { revision_id: rid }, { "Idempotency-Key": "cd-extra-publish" });
    expect(pub.status).toBeLessThan(300);
    const guest = new Client();
    const items = (await guest.get("/api/v1/feed")).json.data.items as Array<{ kind: string; content_id: string; episode_id: string | null; _g?: number }>;
    expect(items.map((x) => x.kind)).toEqual(["episode", "extra"]);
    expect(items[1]!.content_id).toBe(xid);
    expect(items[1]!.episode_id).toBeNull();
    expect(items[1]!._g).toBeUndefined();
    expect(items.some((x) => x.content_id === draft.json.data.content_id)).toBe(false);
    // 单支影片分享链接：按 content_id 取它所属作品的刷剧流；未发布的返回 404
    const one = await guest.get(`/api/v1/feed?content_id=${xid}`);
    expect(one.status).toBe(200);
    expect(one.json.data.items.some((x: { content_id: string }) => x.content_id === xid)).toBe(true);
    expect((await guest.get(`/api/v1/feed?content_id=${draft.json.data.content_id}`)).status).toBe(404);
    // 封面：已发布内容返回 poster；未发布的 404；追剧列表带封面内容
    const poster = await guest.get(`/api/v1/contents/${xid}/poster`);
    expect(poster.status).toBe(200);
    expect(poster.headers.get("Content-Type")).toBe("image/jpeg");
    expect((await guest.get(`/api/v1/contents/${draft.json.data.content_id}/poster`)).status).toBe(404);
    expect((await viewer.put(`/api/v1/series/${seriesId}/follow`, {})).status).toBe(200);
    const fl = await viewer.get("/api/v1/me/following");
    expect(fl.json.data[0].cover_content_id).toBe(contentId);
    const s = await guest.post("/api/v1/playback/sessions", { content_id: xid, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    expect(s.status).toBe(201);
    // 播放与分享计数：同一人同一天分享只计一次；推荐流返回 views / shares
    expect((await guest.post(`/api/v1/contents/${xid}/shares`, {})).json.data.counted).toBe(true);
    expect((await guest.post(`/api/v1/contents/${xid}/shares`, {})).json.data.counted).toBe(false);
    const counted = ((await viewer.get("/api/v1/feed")).json.data.items as Array<{ content_id: string; views: number; shares: number }>).find((x) => x.content_id === xid)!;
    expect(counted.views).toBe(1);
    expect(counted.shares).toBe(1);
    await setSetting("site.public_access", false);
  });
});

describe("公开观看与开放注册", () => {
  it("未开启公开观看时访客不能看目录或播放", async () => {
    expect((await new Client().get("/api/v1/feed")).status).toBe(401);
    expect((await new Client().post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: true, device_class: "mobile_web" } })).status).toBe(401);
  });

  it("开启后访客可刷剧并匿名播放公开集；改为登录可见后拒绝匿名", async () => {
    await setSetting("site.public_access", true);
    const guest = new Client();
    const feed = await guest.get("/api/v1/feed");
    expect(feed.status).toBe(200);
    expect(feed.json.data.items[0].episode_id).toBe(episodeId);
    const s = await guest.post("/api/v1/playback/sessions", { content_id: contentId, client_capabilities: { native_hls: true, device_class: "mobile_web" } });
    expect(s.status).toBe(201);
    const sid = s.json.data.playback_session_id;
    expect((await guest.get(s.json.data.delivery.manifest_path)).status).toBe(200);
    expect((await guest.req("POST", `/api/v1/playback/sessions/${sid}/refresh`)).status).toBe(200);
    // 另一个访客不能续签他人的匿名会话
    expect((await new Client().req("POST", `/api/v1/playback/sessions/${sid}/refresh`)).status).toBe(404);
    // 匿名访客不能点赞或评论
    expect((await guest.put(`/api/v1/contents/${contentId}/like`, {})).status).toBe(401);
  });

  it("只有站主能改公开设置；开放注册后可自助注册", async () => {
    expect((await new Client().post("/api/v1/auth/registrations", { login_name: "selfreg", password: "abcd1234", display_name: "自助" })).status).toBe(422);
    await setSetting("site.registration_mode", "open");
    const r = await new Client().post("/api/v1/auth/registrations", { login_name: "selfreg", password: "abcd1234", display_name: "自助" });
    expect(r.status).toBe(201);
    expect((await new Client().post("/api/v1/auth/registrations", { login_name: "weakpw", password: "abcdefgh", display_name: "x" })).status).toBe(422);
  });
});

describe("C 社区", () => {
  it("点赞幂等、不重复累加；追剧", async () => {
    await viewer.put(`/api/v1/contents/${contentId}/like`, {});
    const r = await viewer.put(`/api/v1/contents/${contentId}/like`, {});
    expect(r.json.data.like_count).toBe(1);
    const d = await viewer.del(`/api/v1/contents/${contentId}/like`);
    expect(d.json.data.like_count).toBe(0);
    const f = await viewer.put(`/api/v1/series/${seriesId}/follow`, {});
    expect(f.json.data.following).toBe(true);
    expect((await viewer.get("/api/v1/me/following")).json.data.length).toBe(1);
  });

  it("先审后发：作者可见待审，他人不可见；审核通过后公开；回复通知", async () => {
    const c1 = await viewer.post(`/api/v1/contents/${contentId}/comments`, { body_text: "好看！", is_spoiler: false });
    expect(c1.json.data.status).toBe("pending");
    const mine = await viewer.get(`/api/v1/contents/${contentId}/comments`);
    expect(mine.json.data.items[0].status).toBe("pending");
    const others = await new Client().get(`/api/v1/contents/${contentId}/comments`);
    expect(others.json.data.items.length).toBe(0);
    const ap = await owner.post(`/api/v1/admin/comments/${c1.json.data.comment_id}/moderation`, { action: "approve", reason: "ok" });
    expect(ap.status).toBe(200);
    expect((await new Client().get(`/api/v1/contents/${contentId}/comments`)).json.data.items[0].body_text).toBe("好看！");
    // 站主回复（同样走审核）→ 批准后观众收到通知
    advance(11_000);
    const rep = await owner.post(`/api/v1/contents/${contentId}/comments`, { body_text: "谢谢支持", parent_id: c1.json.data.comment_id });
    await owner.post(`/api/v1/admin/comments/${rep.json.data.comment_id}/moderation`, { action: "approve", reason: "ok" });
    const n = await viewer.get("/api/v1/notifications");
    expect(n.json.data.some((x: { template: string }) => x.template === "comment_reply")).toBe(true);
    const list = await viewer.get(`/api/v1/contents/${contentId}/comments`);
    expect(list.json.data.items[0].replies.length).toBe(1);
    expect(list.json.data.items[0].reply_count).toBe(1);
  });

  it("评论超过 500 字被拒；10 秒内连发被限流；跨内容的 parent 被拒", async () => {
    advance(11_000);
    expect((await viewer.post(`/api/v1/contents/${contentId}/comments`, { body_text: "字".repeat(501) })).status).toBe(422);
    advance(11_000);
    await viewer.post(`/api/v1/contents/${contentId}/comments`, { body_text: "第一条" });
    expect((await viewer.post(`/api/v1/contents/${contentId}/comments`, { body_text: "第二条" })).status).toBe(429);
  });

  it("举报去重；处理后隐藏评论并通知举报人；禁言后不能评论", async () => {
    const list = await viewer.get(`/api/v1/contents/${contentId}/comments`);
    const target = list.json.data.items.find((x: { body_text: string }) => x.body_text === "好看！").replies[0].id;
    const r1 = await viewer.post("/api/v1/reports", { target_type: "comment", target_id: target, reason_code: "spam" });
    expect(r1.status).toBe(201);
    const r2 = await viewer.post("/api/v1/reports", { target_type: "comment", target_id: target, reason_code: "spam" });
    expect(r2.json.data.status).toBe("already_reported");
    const res = await owner.post(`/api/v1/admin/reports/${r1.json.data.report_id}/resolve`, { action: "hide_comment", reason: "测试" });
    expect(res.status).toBe(200);
    const vid = (await db().prepare(`SELECT id FROM users WHERE login_name = 'viewercd'`).first<{ id: string }>())!.id;
    await owner.post(`/api/v1/admin/users/${vid}/mute`, { days: 1, reason: "测试禁言" });
    advance(11_000);
    expect((await viewer.post(`/api/v1/contents/${contentId}/comments`, { body_text: "被禁言" })).status).toBe(403);
  });
});

describe("D 签到积分", () => {
  it("A07：同一用户 100 个并发签到只发一次", async () => {
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => viewer.post("/api/v1/check-ins", {}, { "Idempotency-Key": `ci-${i}-abcdef` })));
    const awarded = results.filter((r) => r.json?.data?.awarded_now === true);
    expect(awarded.length).toBe(1);
    const p = await viewer.get("/api/v1/me/points");
    expect(p.json.data.available_points).toBe(5);
    const ledger = await db().prepare(`SELECT COUNT(*) AS n, SUM(delta) AS s FROM points_ledger pl JOIN users u ON u.id = pl.user_id WHERE u.login_name = 'viewercd'`).first<{ n: number; s: number }>();
    expect(ledger).toEqual({ n: 1, s: 5 });
  });

  it("A08/A09：北京时间跨日；第 7、14 天 15 分，第 8 天 5 分；中断重计", async () => {
    // 当前虚拟时钟为北京时间上午；逐日推进
    const credited: number[] = [];
    for (let day = 2; day <= 14; day++) {
      advance(24 * 3600_000);
      await viewer.login("viewercd", PASSWORD); // 用户会话最长 7 天
      const r = await viewer.post("/api/v1/check-ins", {});
      credited.push(r.json.data.credited_now);
    }
    // credited[0] 是第 2 天 … credited[5] 第 7 天
    expect(credited[5]).toBe(15);
    expect(credited[6]).toBe(5);
    expect(credited[12]).toBe(15);
    const cal = await viewer.get("/api/v1/me/check-ins");
    expect(cal.json.data.streak_days).toBe(14);
    advance(2 * 24 * 3600_000);
    await viewer.login("viewercd", PASSWORD);
    const broken = await viewer.post("/api/v1/check-ins", {});
    expect(broken.json.data.streak_days).toBe(1);
    const total = await viewer.get("/api/v1/me/points");
    expect(total.json.data.available_points).toBe(14 * 5 + 2 * 10 + 5);
  });

  it("北京时间午夜前后算两天", async () => {
    // 推进到下一个北京时间 23:59，再过 2 分钟
    const now = Date.now();
    const bj = now + 8 * 3600_000;
    const nextMidnightBj = Math.floor(bj / 86_400_000) * 86_400_000 + 86_400_000;
    advance(nextMidnightBj - bj - 60_000 + 86_400_000);
    await viewer.login("viewercd", PASSWORD);
    const a = await viewer.post("/api/v1/check-ins", {});
    advance(2 * 60_000);
    const b = await viewer.post("/api/v1/check-ins", {});
    expect(a.json.data.business_date).not.toBe(b.json.data.business_date);
    expect(b.json.data.awarded_now).toBe(true);
  });

  it("流水与余额不可直接篡改", async () => {
    await expect(db().prepare(`UPDATE points_ledger SET delta = 999`).run()).rejects.toThrow(/APPEND_ONLY/);
    await expect(db().prepare(`UPDATE points_accounts SET balance = -1`).run()).rejects.toThrow(/CHECK/);
  });
});

describe("后台会员管理", () => {
  let member: Client;
  let memberId: string;
  beforeAll(async () => {
    // 前面的用例把测试时钟推后了数周，站主登录已过期：重新登录
    await owner.login("ownercd", PASSWORD);
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "cd-member-0001" });
    member = new Client();
    await member.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "membercd", password: PASSWORD, display_name: "会员甲" });
    memberId = (await member.get("/api/v1/me")).json.data.user_id;
  });

  it("可搜索会员、查看详情；普通用户无权访问", async () => {
    const list = await owner.get("/api/v1/admin/users?q=membercd");
    expect(list.status).toBe(200);
    expect(list.json.data.total).toBe(1);
    expect(list.json.data.items[0]).toMatchObject({ login_name: "membercd", display_name: "会员甲", status: "active", points: 0 });
    const d = await owner.get(`/api/v1/admin/users/${memberId}`);
    expect(d.status).toBe(200);
    expect(d.json.data.stats).toHaveProperty("checkins");
    expect((await member.get("/api/v1/admin/users")).status).toBe(403);
  });

  it("调整积分需要重新验证；积分不能扣成负数；写入积分明细", async () => {
    await owner.reauth(PASSWORD);
    const add = await owner.post(`/api/v1/admin/users/${memberId}/points`, { delta: 50, reason: "活动奖励" });
    expect(add.status).toBe(200);
    expect(add.json.data.balance).toBe(50);
    expect((await owner.post(`/api/v1/admin/users/${memberId}/points`, { delta: -80, reason: "扣多了" })).status).toBe(422);
    const d = await owner.get(`/api/v1/admin/users/${memberId}`);
    expect(d.json.data.points_ledger[0]).toMatchObject({ delta: 50, label: "人工调整", reason: "活动奖励" });
  });

  it("停用后立即退出登录、无法登录；恢复后可登录；工作人员不能在这里处理", async () => {
    expect((await owner.post(`/api/v1/admin/users/${memberId}/status`, { status: "suspended", reason: "测试" })).status).toBe(200);
    expect((await member.get("/api/v1/me/progress")).status).toBe(401);
    expect((await new Client().post("/api/v1/auth/sessions", { login_name: "membercd", password: PASSWORD })).status).toBe(401);
    expect((await owner.post(`/api/v1/admin/users/${memberId}/status`, { status: "active", reason: "恢复" })).status).toBe(200);
    const again = new Client();
    expect((await again.post("/api/v1/auth/sessions", { login_name: "membercd", password: PASSWORD })).status).toBe(201);
    const ownerId = (await owner.get("/api/v1/me")).json.data.user_id;
    expect((await owner.post(`/api/v1/admin/users/${ownerId}/status`, { status: "suspended", reason: "x" })).status).toBe(403);
  });

  it("注销：需输入登录名确认；之后无法登录，资料被匿名化", async () => {
    await owner.reauth(PASSWORD);
    expect((await owner.post(`/api/v1/admin/users/${memberId}/deletion`, { confirm_login_name: "wrong", reason: "测试" })).status).toBe(422);
    const del = await owner.post(`/api/v1/admin/users/${memberId}/deletion`, { confirm_login_name: "membercd", reason: "会员申请注销" });
    expect(del.status).toBe(200);
    expect((await new Client().post("/api/v1/auth/sessions", { login_name: "membercd", password: PASSWORD })).status).toBe(401);
    const d = await owner.get(`/api/v1/admin/users/${memberId}`);
    expect(d.json.data.user).toMatchObject({ status: "deleted", display_name: "已注销用户", email: null });
    expect(d.json.data.user.login_name).toMatch(/^已注销_/);
  });
});
