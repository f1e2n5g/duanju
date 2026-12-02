import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, inviteStaff, makeOwner, startClock } from "./helpers";

// 0010：工作人员管理（会员提升、移除、附加权限）+ 社区帖子
let owner: Client;
let seriesId: string;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  expect(s).toBeTruthy();
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

async function register(login: string) {
  const c = new Client();
  expect((await c.post("/api/v1/auth/registrations", { login_name: login, display_name: login, password: PASSWORD })).status).toBe(201);
  await c.login(login, PASSWORD);
  return c;
}
const userId = async (login: string) => (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerj");
  seriesId = (await owner.post("/api/v1/admin/series", { slug: "wkkw-j", title: "武凯凯武J" })).json.data.id;
  const s = await owner.get(`/api/v1/admin/series/${seriesId}`);
  await owner.patch(`/api/v1/admin/series/${seriesId}`, { visibility: "visible", expected_version: s.json.data.series.version });
  await setSetting("site.registration_mode", "open");
});

describe("把已注册会员提升为工作人员", () => {
  it("站主搜索会员并提升；对方被登出，重新登录后有后台权限并收到通知", async () => {
    const emp = await register("empj1");
    const cand = await owner.get("/api/v1/admin/staff/candidates?q=empj");
    expect(cand.status).toBe(200);
    const hit = cand.json.data.find((x: { login_name: string }) => x.login_name === "empj1");
    expect(hit).toMatchObject({ promotable: true });

    // 未重新验证密码：拒绝
    advance(6 * 60_000);
    const noReauth = await owner.post("/api/v1/admin/staff/promotions", { user_id: hit.user_id, role: { role_key: "community_moderator", scope_mode: "all", series_ids: [] }, reason: "新进社区管理员" });
    expect(noReauth.status).toBe(401);

    await owner.reauth(PASSWORD);
    const r = await owner.post("/api/v1/admin/staff/promotions", { user_id: hit.user_id, role: { role_key: "community_moderator", scope_mode: "all", series_ids: [] }, reason: "新进社区管理员" });
    expect(r.status).toBe(201);
    // 旧会话失效
    expect((await emp.get("/api/v1/me")).status).toBe(401);
    await emp.login("empj1", PASSWORD);
    const me = await emp.get("/api/v1/me");
    expect(me.json.data.staff.roles.map((x: { role_key: string }) => x.role_key)).toEqual(["community_moderator"]);
    expect((await emp.get("/api/v1/admin/comments?status=pending")).status).toBe(200);
    const n = await emp.get("/api/v1/notifications");
    expect(n.json.data.some((x: { title: string }) => x.title === "你已成为工作人员")).toBe(true);

    // 再次提升同一人：提示已是工作人员
    await owner.reauth(PASSWORD);
    const again = await owner.post("/api/v1/admin/staff/promotions", { user_id: hit.user_id, role: { role_key: "support", scope_mode: "all", series_ids: [] }, reason: "重复" });
    expect(again.status).toBe(409);
    const cand2 = await owner.get("/api/v1/admin/staff/candidates?q=empj1");
    expect(cand2.json.data[0]).toMatchObject({ promotable: false, blocked_reason: "已是工作人员" });
  });

  it("超管不能把会员提升为站主 / 超管；不能提升自己", async () => {
    const sa = await inviteStaff(owner, { role_key: "superadmin", scope_mode: "all" }, "saj1");
    await register("empj2");
    const uid = await userId("empj2");
    await sa.reauth(PASSWORD);
    const r = await sa.post("/api/v1/admin/staff/promotions", { user_id: uid, role: { role_key: "superadmin", scope_mode: "all", series_ids: [] }, reason: "越权" });
    expect(r.status).toBe(403);
    const ok = await sa.post("/api/v1/admin/staff/promotions", { user_id: uid, role: { role_key: "content_editor", scope_mode: "series", series_ids: [seriesId] }, reason: "小编" });
    expect(ok.status).toBe(201);
    const self = await owner.post("/api/v1/admin/staff/promotions", { user_id: await userId("ownerj"), role: { role_key: "support", scope_mode: "all", series_ids: [] }, reason: "自己" });
    expect(self.status).toBe(403);
  });

  it("移除工作人员：撤销角色、转为普通会员，之后可以再次提升", async () => {
    const list = await owner.get("/api/v1/admin/staff");
    const m = list.json.data.find((x: { login_name: string }) => x.login_name === "empj2");
    expect(m.roles[0].role_key).toBe("content_editor");
    await owner.reauth(PASSWORD);
    const r = await owner.post(`/api/v1/admin/staff/${m.membership_id}/removal`, { expected_version: m.version, reason: "离职" });
    expect(r.status).toBe(200);
    const after = await owner.get("/api/v1/admin/staff");
    expect(after.json.data.some((x: { login_name: string }) => x.login_name === "empj2")).toBe(false);
    const withRemoved = await owner.get("/api/v1/admin/staff?include_removed=1");
    expect(withRemoved.json.data.find((x: { login_name: string }) => x.login_name === "empj2")).toMatchObject({ status: "removed", roles: [] });
    const c = new Client();
    await c.login("empj2", PASSWORD);
    expect((await c.get("/api/v1/me")).json.data.staff).toBeNull();

    await owner.reauth(PASSWORD);
    const again = await owner.post("/api/v1/admin/staff/promotions", { user_id: await userId("empj2"), role: { role_key: "support", scope_mode: "all", series_ids: [] }, reason: "回任客服" });
    expect(again.status).toBe(201);
    const last = await owner.get("/api/v1/admin/staff");
    expect(last.json.data.find((x: { login_name: string }) => x.login_name === "empj2")).toMatchObject({ status: "active", roles: [{ role_key: "support" }] });
  });

  it("附加权限：只能附加角色允许的项目；授予后生效、收回后失效", async () => {
    const list = await owner.get("/api/v1/admin/staff");
    const m = list.json.data.find((x: { login_name: string }) => x.login_name === "empj1");
    await owner.reauth(PASSWORD);
    // 社区管理员不能附加“发布上线”
    const bad = await owner.post(`/api/v1/admin/staff/${m.membership_id}/grants`, { permission_key: "content.publish", reason: "测试" });
    expect(bad.status).toBe(422);
    const g = await owner.post(`/api/v1/admin/staff/${m.membership_id}/grants`, { permission_key: "submission.review", reason: "协助二创审核", valid_days: 30 });
    expect(g.status).toBe(201);
    const emp = new Client();
    await emp.login("empj1", PASSWORD);
    expect((await emp.get("/api/v1/me")).json.data.staff.permissions["submission.review"]).toBeTruthy();
    const listed = await owner.get("/api/v1/admin/staff");
    expect(listed.json.data.find((x: { login_name: string }) => x.login_name === "empj1").grants[0]).toMatchObject({ permission_key: "submission.review" });
    await owner.reauth(PASSWORD);
    const rv = await owner.post(`/api/v1/admin/staff/${m.membership_id}/grants/${g.json.data.grant_id}/revoke`, { reason: "结束协助" });
    expect(rv.status).toBe(200);
    expect((await emp.get("/api/v1/me")).json.data.staff.permissions["submission.review"]).toBeUndefined();
  });
});

describe("社区帖子", () => {
  let member: Client;
  let postId: string;

  it("官方动态：工作人员发布后立即出现在官方动态", async () => {
    const r = await owner.post("/api/v1/admin/community/posts", { title: "第 2 集周五上线", body_text: "预告：<script>alert(1)</script> 原样保存为文字", series_id: seriesId });
    expect(r.status).toBe(201);
    const list = await new Client().get("/api/v1/community/posts?tab=official");
    // 未开放公开观看时，访客需要登录
    expect([200, 401]).toContain(list.status);
    const ol = await owner.get("/api/v1/community/posts?tab=official");
    expect(ol.json.data.items[0]).toMatchObject({ title: "第 2 集周五上线", kind: "official", author: { is_official: true } });
    expect(ol.json.data.items[0].body_text).toContain("<script>");
  });

  it("会员发帖默认先审；审核前仅自己可见；通过后公开并通知作者", async () => {
    member = await register("postj1");
    const r = await member.post("/api/v1/community/posts", { title: "大家最喜欢哪一集", body_text: "我先说，第一集！" });
    expect(r.status).toBe(201);
    expect(r.json.data.state).toBe("pending");
    postId = r.json.data.post_id;
    const other = await register("postj2");
    const identity = await db().prepare("SELECT default_identity_id FROM users WHERE login_name = ?").bind("postj1").first<string>("default_identity_id");
    const profilePath = `/api/v1/people/${identity}`;
    expect((await other.get(profilePath)).json.data).toMatchObject({ post_count: 0, posts: [] });
    expect((await other.get(`/api/v1/community/posts/${postId}`)).status).toBe(404);
    expect((await member.get(`/api/v1/community/posts/${postId}`)).json.data.state).toBe("pending");
    expect((await other.get("/api/v1/community/posts?tab=discussion")).json.data.items).toHaveLength(0);

    const q = await owner.get("/api/v1/admin/community/posts?status=pending");
    expect(q.json.data.map((p: { id: string }) => p.id)).toContain(postId);
    const ap = await owner.post(`/api/v1/admin/community/posts/${postId}/moderation`, { action: "approve", reason: "审核通过" });
    expect(ap.status).toBe(200);
    const list = await other.get("/api/v1/community/posts?tab=discussion");
    expect(list.json.data.items.map((p: { id: string }) => p.id)).toContain(postId);
    expect((await new Client().get(profilePath)).status).toBe(401);
    expect((await other.get(profilePath)).json.data).toMatchObject({
      post_count: 1,
      posts: [{ id: postId, title: "大家最喜欢哪一集", published_at: expect.any(String) }],
    });
    const n = await member.get("/api/v1/notifications");
    expect(n.json.data.some((x: { link_path: string }) => x.link_path === `/community/p/${postId}`)).toBe(true);
  });

  it("帖子可以评论、点赞；回复通知链接指向帖子页", async () => {
    await setSetting("community.comment_review_mode", "post_moderation");
    const other = new Client();
    await other.login("postj2", PASSWORD);
    expect((await other.put(`/api/v1/contents/${postId}/like`, undefined)).json.data.like_count).toBe(1);
    const c1 = await member.post(`/api/v1/contents/${postId}/comments`, { body_text: "楼主自己顶" });
    expect(c1.status).toBe(201);
    advance(15_000);
    const c2 = await other.post(`/api/v1/contents/${postId}/comments`, { body_text: "同意", parent_id: c1.json.data.comment_id });
    expect(c2.status).toBe(201);
    const n = await member.get("/api/v1/notifications");
    expect(n.json.data.find((x: { template: string }) => x.template === "comment_reply").link_path).toBe(`/community/p/${postId}`);
    const d = await other.get(`/api/v1/community/posts/${postId}`);
    expect(d.json.data).toMatchObject({ like_count: 1, comment_count: 2 });
  });

  it("举报帖子后可在后台隐藏；隐藏后前台看不到", async () => {
    const other = new Client();
    await other.login("postj2", PASSWORD);
    const rp = await other.post("/api/v1/reports", { target_type: "content", target_id: postId, reason_code: "spam", detail_text: "" });
    expect(rp.status).toBe(201);
    const report = { target_type: "content", target_id: postId, reason_code: "spam" };
    expect((await other.post("/api/v1/reports", report)).json.data.status).toBe("already_reported");
    for (const name of ["reporterj3", "reporterj4"]) {
      const reporter = await register(name);
      expect((await reporter.post("/api/v1/reports", report)).status).toBe(201);
    }
    const list = await owner.get("/api/v1/admin/reports?status=open");
    const item = list.json.data.find((x: { content_id: string }) => x.content_id === postId);
    expect(item).toMatchObject({ report_count: 3, content_kind: "post", content_title: "大家最喜欢哪一集" });
    const res = await owner.post(`/api/v1/admin/reports/${item.id}/resolve`, { action: "hide_post", reason: "测试隐藏" });
    expect(res.status).toBe(200);
    expect((await other.get(`/api/v1/community/posts/${postId}`)).status).toBe(404);
    expect((await owner.get("/api/v1/admin/community/posts?status=hidden")).json.data.map((p: { id: string }) => p.id)).toContain(postId);
    const identity = await db().prepare("SELECT default_identity_id FROM users WHERE login_name = ?").bind("postj1").first<string>("default_identity_id");
    expect((await other.get(`/api/v1/people/${identity}`)).json.data).toMatchObject({ post_count: 0, posts: [] });
    const restore = await owner.post(`/api/v1/admin/community/posts/${postId}/moderation`, { action: "restore", reason: "误判" });
    expect(restore.status).toBe(200);
    expect((await other.get(`/api/v1/community/posts/${postId}`)).status).toBe(200);
  });

  it("每日发帖上限、两篇间隔、发帖需先验证邮箱、关闭讨论区", async () => {
    const m = await register("postj3");
    expect((await m.post("/api/v1/community/posts", { title: "第一篇", body_text: "内容" })).status).toBe(201);
    const fast = await m.post("/api/v1/community/posts", { title: "第二篇", body_text: "内容" });
    expect(fast.status).toBe(429);
    advance(61_000);
    expect((await m.post("/api/v1/community/posts", { title: "第二篇", body_text: "内容" })).status).toBe(201);
    advance(61_000);
    expect((await m.post("/api/v1/community/posts", { title: "第三篇", body_text: "内容" })).status).toBe(201);
    advance(61_000);
    const over = await m.post("/api/v1/community/posts", { title: "第四篇", body_text: "内容" });
    expect(over.status).toBe(429);
    expect(over.json.error.details.reason).toBe("daily_post_limit");

    await setSetting("community.post_require_email", true);
    const m2 = await register("postj4");
    const r = await m2.post("/api/v1/community/posts", { title: "没验证", body_text: "内容" });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    await setSetting("community.post_require_email", false);

    await setSetting("community.posts_enabled", false);
    advance(61_000);
    const closed = await m2.post("/api/v1/community/posts", { title: "关闭了", body_text: "内容" });
    expect(closed.status).toBe(422);
    const boot = await new Client().get("/api/v1/site/bootstrap");
    expect(boot.json.data.features.posts).toBe("disabled");
    await setSetting("community.posts_enabled", true);
  });

  it("作者撤回帖子；工作人员发讨论帖直接公开", async () => {
    const m = await register("postj5");
    const p = (await m.post("/api/v1/community/posts", { title: "要撤回的", body_text: "内容" })).json.data.post_id;
    expect((await m.del(`/api/v1/community/posts/${p}`)).status).toBe(200);
    expect((await owner.get("/api/v1/admin/community/posts?status=pending")).json.data.map((x: { id: string }) => x.id)).not.toContain(p);

    // 工作人员发讨论帖直接公开（不进审核队列）
    const mod = new Client();
    await mod.login("empj1", PASSWORD);
    const own = await mod.post("/api/v1/community/posts", { title: "管理员发帖", body_text: "内容" });
    expect(own.json.data.state).toBe("published");
  });
});
