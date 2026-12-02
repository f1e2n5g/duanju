import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";

/** 贴吧 @提及通知 + 互动积分（2026-11-23） */
let owner: Client;
let alice: Client;
let bob: Client;
let aliceId: string;
let bobId: string;

async function member(login: string, name: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `inv-${login}-0001` });
  const t = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: t, login_name: login, password: PASSWORD, display_name: name });
  expect(r.status).toBe(201);
  const u = await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>();
  return { c, id: u!.id };
}
const ledger = (uid: string) => db().prepare(`SELECT delta, source_key FROM points_ledger WHERE user_id = ?1 AND event_type = 'activity_reward' AND source_key LIKE 'tieba:%' ORDER BY created_at`).bind(uid).all<{ delta: number; source_key: string }>();
const notes = (uid: string) => db().prepare(`SELECT title, event_key, link_path FROM notifications WHERE user_id = ?1 ORDER BY created_at`).bind(uid).all<{ title: string; event_key: string; link_path: string }>();

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_eng");
  await db().prepare(`UPDATE site_settings SET value_json = '"post_moderation"' WHERE key IN ('community.comment_review_mode','community.post_review_mode')`).run();
  ({ c: alice, id: aliceId } = await member("alice_e", "小爱"));
  ({ c: bob, id: bobId } = await member("bob_e", "阿博 同学"));
});

describe("@提及与贴吧积分", () => {
  let postId: string;

  it("昵称候选：前缀匹配，不含自己", async () => {
    const r = await alice.get(`/api/v1/mentions/suggest?q=${encodeURIComponent("阿博")}`);
    expect(r.status).toBe(200);
    expect(r.json.data.map((x: { display_name: string }) => x.display_name)).toEqual(["阿博 同学"]);
    const self = await alice.get(`/api/v1/mentions/suggest?q=${encodeURIComponent("小爱")}`);
    expect(self.json.data).toEqual([]);
  });

  it("发帖 @ 含空格的昵称：对方收到通知，作者获得发帖积分", async () => {
    const r = await alice.post("/api/v1/community/posts", { title: "第一集好好看", body_text: "@阿博 同学 快来看！@不存在的人 也来", series_id: null, media_ids: [] });
    expect(r.status).toBe(201);
    expect(r.json.data.state).toBe("published");
    postId = r.json.data.post_id;
    const n = (await notes(bobId)).results.find((x) => x.event_key === `mention:${postId}`);
    expect(n?.title).toBe("小爱 在帖子里 @ 了你");
    expect(n?.link_path).toBe(`/community/p/${postId}`);
    expect((await ledger(aliceId)).results).toEqual([{ delta: 5, source_key: `tieba:post:${postId}` }]);
  });

  it("回帖 @ 作者：作者收到通知；回帖人获得回帖积分；太短的回复不给分", async () => {
    const r = await bob.post(`/api/v1/contents/${postId}/comments`, { body_text: "谢谢 @小爱 分享，剧情太好哭了", is_spoiler: false, parent_id: null });
    expect(r.status).toBe(201);
    const cid = r.json.data.comment_id;
    expect((await notes(aliceId)).results.some((x) => x.event_key === `mention:${cid}` && x.title === "阿博 同学 在评论里 @ 了你")).toBe(true);
    advance(15_000);
    const short = await bob.post(`/api/v1/contents/${postId}/comments`, { body_text: "顶", is_spoiler: false, parent_id: null });
    expect(short.status).toBe(201);
    expect((await notes(aliceId)).results).toContainEqual({ title: "阿博 同学 评论了你的投稿", event_key: `submission-comment:${short.json.data.comment_id}`, link_path: `/community/p/${postId}` });
    expect((await ledger(bobId)).results).toEqual([{ delta: 1, source_key: `tieba:reply:${cid}` }]);
  });

  it("被点赞给分：同一人取消再点赞不重复；自己点赞不给分", async () => {
    expect((await bob.put(`/api/v1/contents/${postId}/like`, {})).status).toBe(200);
    await bob.del(`/api/v1/contents/${postId}/like`);
    await bob.put(`/api/v1/contents/${postId}/like`, {});
    await alice.put(`/api/v1/contents/${postId}/like`, {});
    const liked = (await ledger(aliceId)).results.filter((x) => x.source_key.startsWith("tieba:liked:"));
    expect((await notes(aliceId)).results.filter((n) => n.event_key.startsWith("submission-like:"))).toEqual([{ title: "阿博 同学 给你的投稿点了红心", event_key: `submission-like:${postId}:${bobId}`, link_path: `/community/p/${postId}` }]);
    expect(liked).toEqual([{ delta: 1, source_key: `tieba:liked:${postId}:${bobId}` }]);
  });

  it("每日上限：被点赞积分不超过当天上限", async () => {
    await db().prepare(`UPDATE site_settings SET value_json = '1' WHERE key = 'points.like_received_daily_cap'`).run();
    const r = await alice.post(`/api/v1/contents/${postId}/comments`, { body_text: "大家一起来讨论第一集吧", is_spoiler: false, parent_id: null });
    await bob.put(`/api/v1/comments/${r.json.data.comment_id}/like`, {});
    const liked = (await ledger(aliceId)).results.filter((x) => x.source_key.startsWith("tieba:liked:"));
    expect(liked.length).toBe(1);
  });

  it("未读数与全部已读", async () => {
    const before = await bob.get("/api/v1/notifications/unread-count");
    expect(before.json.data.count).toBeGreaterThan(0);
    await bob.post("/api/v1/notifications/read-all", {});
    expect((await bob.get("/api/v1/notifications/unread-count")).json.data.count).toBe(0);
  });

  it("先审模式：帖子通过审核后才发 @ 通知与发帖积分", async () => {
    await db().prepare(`UPDATE site_settings SET value_json = '"pre_moderation"' WHERE key = 'community.post_review_mode'`).run();
    advance(120_000);
    const r = await alice.post("/api/v1/community/posts", { title: "待审帖子", body_text: "@阿博 同学 看这里", series_id: null, media_ids: [] });
    const pid = r.json.data.post_id;
    expect(r.json.data.state).toBe("pending");
    expect((await notes(bobId)).results.some((x) => x.event_key === `mention:${pid}`)).toBe(false);
    await owner.reauth(PASSWORD);
    const m = await owner.post(`/api/v1/admin/community/posts/${pid}/moderation`, { action: "approve", reason: "ok" });
    expect(m.status).toBe(200);
    expect((await notes(bobId)).results.some((x) => x.event_key === `mention:${pid}`)).toBe(true);
    expect((await ledger(aliceId)).results.some((x) => x.source_key === `tieba:post:${pid}`)).toBe(true);
  });
});

describe("贴吧与二创删除管理", () => {
  it("后台彻底删除帖子：帖子、回复、@记录一起删除；普通删除记录不可直接删 KPI", async () => {
    advance(120_000);
    await db().prepare(`UPDATE site_settings SET value_json = '"post_moderation"' WHERE key = 'community.post_review_mode'`).run();
    const r = await alice.post("/api/v1/community/posts", { title: "要被删的帖子", body_text: "@阿博 同学 看", series_id: null, media_ids: [] });
    const pid = r.json.data.post_id;
    advance(15_000);
    await bob.post(`/api/v1/contents/${pid}/comments`, { body_text: "收到收到 @小爱 谢谢分享", is_spoiler: false, parent_id: null });
    await owner.reauth(PASSWORD);
    const p = await owner.post(`/api/v1/admin/community/posts/${pid}/purge`, { reason: "测试删除" });
    expect(p.status).toBe(200);
    expect(await db().prepare(`SELECT id FROM contents WHERE id = ?1`).bind(pid).first()).toBeNull();
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM comments WHERE content_id = ?1`).bind(pid).first<{ n: number }>())!.n).toBe(0);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM mentions WHERE source_id = ?1`).bind(pid).first<{ n: number }>())!.n).toBe(0);
    // 会员不能调用后台删除
    expect((await bob.post(`/api/v1/admin/community/posts/${pid}/purge`, { reason: "x" })).status).toBe(403);
  });

  it("会员删除自己的二创（前台与我的投稿移除）；后台可连同 KPI 奖励记录彻底删除", async () => {
    await owner.reauth(PASSWORD);
    const sid = (await owner.post("/api/v1/admin/series", { slug: "eng-s", title: "测试剧" })).json.data.id;
    const s = await owner.get(`/api/v1/admin/series/${sid}`);
    await owner.patch(`/api/v1/admin/series/${sid}`, { visibility: "visible", expected_version: s.json.data.series.version });
    await db().prepare(`UPDATE site_settings SET value_json = '0' WHERE key IN ('submissions.min_checkin_streak','submissions.min_completed_episodes','submissions.min_watch_minutes')`).run();
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'submissions.enabled'`).run();
    const sub = await alice.post("/api/v1/submissions", { title: "我的二创", body_text: "", source_series_id: sid });
    expect(sub.status).toBe(201);
    const cid = sub.json.data.content_id;
    expect((await bob.del(`/api/v1/submissions/${cid}`)).status).toBe(404); // 不能删别人的
    expect((await alice.del(`/api/v1/submissions/${cid}`)).status).toBe(200);
    expect((await alice.get("/api/v1/me/submissions")).json.data.some((x: { content_id: string }) => x.content_id === cid)).toBe(false);
    await db().prepare(`INSERT INTO kpi_awards (content_id, tier_index, tier_score, score_at_award, points, user_id, awarded_at) VALUES (?1, 0, 10, 12, 5, ?2, ?3)`).bind(cid, aliceId, Date.now()).run();
    await expect(db().prepare(`DELETE FROM kpi_awards WHERE content_id = ?1`).bind(cid).run()).rejects.toThrow(/APPEND_ONLY/);
    await owner.reauth(PASSWORD);
    const p = await owner.post(`/api/v1/admin/fanworks/${cid}/purge`, { reason: "违规内容" });
    expect(p.status).toBe(200);
    expect(await db().prepare(`SELECT id FROM contents WHERE id = ?1`).bind(cid).first()).toBeNull();
    expect(await db().prepare(`SELECT 1 FROM kpi_awards WHERE content_id = ?1`).bind(cid).first()).toBeNull();
  });
});
