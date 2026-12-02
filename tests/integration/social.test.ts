import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, ORIGIN, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";
import { parseDouyinUrl } from "../../src/shared/douyin";

// 0019：抖音主页绑定（人工认证）与第三方登录（Google / Discord 用假应用 + fetch 替身）
let owner: Client;

async function setSetting(key: string, value: unknown) {
  const list = (await owner.get("/api/v1/admin/settings")).json.data as { key: string; version: number }[];
  const v = list.find((s) => s.key === key)!.version;
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: v, reason: "社交测试" });
}

async function newViewer(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `soc-${login}-000001` });
  const v = new Client();
  const r = await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  expect(r.status).toBe(201);
  return v;
}

// ── 第三方接口替身 ──
const realFetch = globalThis.fetch;
let fakeProfile: Record<string, unknown> = {};
let tokenStatus = 200;
const seenTokenBodies: string[] = [];
function installFakeProviders() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://oauth2.googleapis.com/token" || url === "https://discord.com/api/oauth2/token" || url === "https://api.line.me/oauth2/v2.1/token") {
      seenTokenBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify(tokenStatus === 200 ? { access_token: "fake-access", token_type: "Bearer" } : { error: "invalid_grant" }), { status: tokenStatus, headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo" || url === "https://discord.com/api/users/@me" || url === "https://api.line.me/v2/profile") {
      return new Response(JSON.stringify(fakeProfile), { headers: { "Content-Type": "application/json" } });
    }
    return realFetch(input as RequestInfo, init);
  });
}
afterEach(() => {
  tokenStatus = 200;
});

/** 开始授权 → 模拟第三方跳回回调（不跟随跳转），返回跳转目标 */
async function oauthRoundTrip(c: Client, provider: string, purpose: "login" | "link", extra: Record<string, unknown> = {}, opts: { tamperCookie?: boolean; replay?: boolean; cancel?: boolean } = {}) {
  const s = await c.post(`/api/v1/auth/oauth/${provider}/start`, { purpose, ...extra });
  if (s.status !== 200) return { start: s, location: null as string | null };
  const authUrl = new URL(s.json.data.authorize_url);
  const state = authUrl.searchParams.get("state")!;
  const cookie = opts.tamperCookie ? c.cookie.replace(/wkkw_oauth=[^;]+/, "wkkw_oauth=wrong") : c.cookie;
  const q = opts.cancel ? `state=${state}&error=access_denied` : `state=${state}&code=fake-code`;
  const doCb = () => SELF.fetch(`${ORIGIN}/api/v1/auth/oauth/${provider}/callback?${q}`, { headers: { Cookie: cookie }, redirect: "manual" });
  let res = await doCb();
  if (opts.replay) res = await doCb();
  for (const set of res.headers.getSetCookie()) {
    const m = set.match(/^([^=]+)=([^;]*)/);
    if (m) m[2] ? c.jar.set(m[1]!, m[2]) : c.jar.delete(m[1]!);
  }
  return { start: s, authUrl, status: res.status, location: res.headers.get("Location") };
}

// 内存假邮件服务：取出验证码
const outbox: Array<{ to: string; subject: string }> = [];
const lastCode = (to: string) => [...outbox].reverse().find((x) => x.to === to)!.subject.match(/(\d{6})/)![1]!;

beforeAll(async () => {
  startClock();
  const e = env as unknown as Record<string, unknown>;
  e.EMAIL_FROM = "noreply@example.com";
  e.EMAIL = { send: async (m: { to: string; subject: string }) => (outbox.push(m), { messageId: `msg-${outbox.length}` }) };
  owner = await makeOwner("ownersoc");
  installFakeProviders();
});

describe("抖音链接解析", () => {
  it("从分享文字里取出抖音官方链接，去掉追踪参数", () => {
    expect(parseDouyinUrl("长按复制此条消息，打开抖音搜索，查看TA的更多作品。 https://v.douyin.com/iAbC12x/ 3@5.com :8pm", "profile")).toBe("https://v.douyin.com/iAbC12x/");
    expect(parseDouyinUrl("https://www.douyin.com/user/MS4wLjABAAAA_xyz-123?from_tab_name=main", "profile")).toBe("https://www.douyin.com/user/MS4wLjABAAAA_xyz-123");
    expect(parseDouyinUrl("https://www.douyin.com/video/7312345678901234567", "video")).toBe("https://www.douyin.com/video/7312345678901234567");
  });
  it("拒绝其他网域、假冒网域与不合法路径", () => {
    expect(parseDouyinUrl("https://evil.com/user/abc", "profile")).toBeNull();
    expect(parseDouyinUrl("https://douyin.com.evil.com/user/abcdef", "profile")).toBeNull();
    expect(parseDouyinUrl("https://www.douyin.com/video/7312345678901234567", "profile")).toBeNull();
    expect(parseDouyinUrl("javascript:alert(1)//v.douyin.com/abc", "profile")).toBeNull();
    expect(parseDouyinUrl("https://www.douyin.com/user/abc\"onmouseover=1", "profile")).toBeNull();
  });
});

describe("抖音主页绑定与认证", () => {
  let fan: Client;
  let identityId: string;
  beforeAll(async () => {
    fan = await newViewer("socfan1");
  });

  it("绑定：保存链接、给验证码；其他网域被拒绝", async () => {
    expect((await fan.put("/api/v1/me/social-links/douyin", { url: "https://evil.com/x" })).status).toBe(422);
    const r = await fan.put("/api/v1/me/social-links/douyin", { url: "复制链接 https://v.douyin.com/iAbC12x/ 打开抖音", handle: "wkkw<b>粉丝</b>" });
    expect(r.status).toBe(200);
    expect(r.json.data.douyin.url).toBe("https://v.douyin.com/iAbC12x/");
    expect(r.json.data.douyin.handle).toBe("wkkwb粉丝/b");
    expect(r.json.data.douyin.status).toBe("unverified");
    expect(r.json.data.douyin.verify_code).toMatch(/^WKKW-[A-Z2-9]{6}$/);
    identityId = (await fan.get("/api/v1/me/social-links")).json.data.identity_id;
  });

  it("个人页：未认证时显示链接但不带认证标记；不存在的人 404", async () => {
    const p = await fan.get(`/api/v1/people/${identityId}`);
    expect(p.status).toBe(200);
    expect(p.json.data.douyin).toEqual({ url: "https://v.douyin.com/iAbC12x/", handle: "wkkwb粉丝/b", verified: false });
    expect(p.json.data).not.toHaveProperty("owner_user_id");
    expect((await fan.get(`/api/v1/people/pid_doesnotexist00000`)).status).toBe(404);
  });

  it("申请认证 → 工作人员通过 → 个人页显示已认证，会员收到通知", async () => {
    expect((await fan.post("/api/v1/me/social-links/douyin/verification-requests")).status).toBe(200);
    // 会员不能调用审核接口
    expect((await fan.get("/api/v1/admin/social-links")).status).toBe(403);
    const list = await owner.get("/api/v1/admin/social-links?status=pending");
    expect(list.status).toBe(200);
    const item = list.json.data.find((x: { login_name: string }) => x.login_name === "socfan1");
    expect(item.verify_code).toMatch(/^WKKW-/);
    expect((await owner.post(`/api/v1/admin/social-links/${item.id}/review`, { decision: "verified" })).status).toBe(200);
    expect((await fan.get(`/api/v1/people/${identityId}`)).json.data.douyin.verified).toBe(true);
    const n = await fan.get("/api/v1/notifications");
    expect(n.json.data.some((x: { title: string }) => x.title === "抖音主页认证已通过")).toBe(true);
  });

  it("换链接后认证失效、换新验证码；只改抖音号不影响认证", async () => {
    const before = (await fan.get("/api/v1/me/social-links")).json.data.douyin;
    const same = await fan.put("/api/v1/me/social-links/douyin", { url: "https://v.douyin.com/iAbC12x/", handle: "新抖音号" });
    expect(same.json.data.douyin.status).toBe("verified");
    const changed = await fan.put("/api/v1/me/social-links/douyin", { url: "https://www.douyin.com/user/MS4wLjABAAAAother" });
    expect(changed.json.data.douyin.status).toBe("unverified");
    expect(changed.json.data.douyin.verify_code).not.toBe(before.verify_code);
  });

  it("小红书主页：简介验证码认证，与抖音互不影响，后台可追溯审核人", async () => {
    expect((await fan.put("/api/v1/me/social-links/xiaohongshu", { url: "https://v.douyin.com/iAbC12x/" })).status).toBe(422);
    expect((await fan.put("/api/v1/me/social-links/weibo", { url: "https://weibo.com/x" })).status).toBe(404);
    const r = await fan.put("/api/v1/me/social-links/xiaohongshu", { url: "【小红书】快来看看 http://xhslink.com/m/AbC123x 复制本条信息", handle: "小红书号" });
    expect(r.status).toBe(200);
    expect(r.json.data.xiaohongshu).toMatchObject({ platform: "xiaohongshu", url: "https://xhslink.com/m/AbC123x", status: "unverified" });
    expect((await fan.put("/api/v1/me/social-links/xiaohongshu", { url: "https://www.xiaohongshu.com/user/profile/5f1a2b3c4d5e6f7a8b9c0d1e?xsec=1", handle: "小红书号" })).json.data.xiaohongshu.url)
      .toBe("https://www.xiaohongshu.com/user/profile/5f1a2b3c4d5e6f7a8b9c0d1e");
    const mine = (await fan.get("/api/v1/me/social-links")).json.data;
    expect(mine.douyin.platform).toBe("douyin");
    expect((await fan.post("/api/v1/me/social-links/xiaohongshu/verification-requests")).status).toBe(200);
    const item = (await owner.get("/api/v1/admin/social-links?status=pending")).json.data.find((x: { login_name: string; platform: string }) => x.login_name === "socfan1" && x.platform === "xiaohongshu");
    expect(item.verify_code).toBe(mine.xiaohongshu.verify_code);
    expect((await owner.post(`/api/v1/admin/social-links/${item.id}/review`, { decision: "verified" })).status).toBe(200);
    const done = (await owner.get("/api/v1/admin/social-links?status=verified")).json.data.find((x: { id: string }) => x.id === item.id);
    expect(done.reviewer).toBeTruthy();
    const person = (await fan.get(`/api/v1/people/${identityId}`)).json.data;
    expect(person.xiaohongshu).toEqual({ url: "https://www.xiaohongshu.com/user/profile/5f1a2b3c4d5e6f7a8b9c0d1e", handle: "小红书号", verified: true });
    expect(person.douyin.verified).toBe(false);
    expect((await fan.get("/api/v1/notifications")).json.data.some((x: { title: string }) => x.title === "小红书主页认证已通过")).toBe(true);
  });

  it("后台关闭抖音绑定：不能新绑，个人页不显示", async () => {
    expect((await setSetting("profile.douyin_enabled", false)).status).toBe(200);
    expect((await fan.put("/api/v1/me/social-links/douyin", { url: "https://v.douyin.com/zzzz11/" })).status).not.toBe(200);
    expect((await fan.get(`/api/v1/people/${identityId}`)).json.data.douyin).toBeNull();
    expect((await setSetting("profile.douyin_enabled", true)).status).toBe(200);
  });

  it("二创草稿可附抖音影片链接（只收抖音影片网址）", async () => {
    for (const k of ["submissions.min_checkin_streak", "submissions.min_completed_episodes", "submissions.min_watch_minutes"]) expect((await setSetting(k, 0)).status).toBe(200);
    const sid = (await owner.post("/api/v1/admin/series", { slug: "wkkw-soc", title: "社交测试剧" })).json.data.id;
    const ss = await owner.get(`/api/v1/admin/series/${sid}`);
    await owner.patch(`/api/v1/admin/series/${sid}`, { visibility: "visible", expected_version: ss.json.data.series.version });
    const s = await fan.post("/api/v1/submissions", { title: "我的剪辑", source_series_id: sid });
    expect(s.status).toBe(201);
    const id = s.json.data.content_id ?? s.json.data.id;
    const detail = await fan.get(`/api/v1/submissions/${id}`);
    const rev = detail.json.data.revisions[0];
    expect((await fan.patch(`/api/v1/submissions/${id}/revisions/${rev.id}`, { external_url: "https://evil.com/video/1", expected_version: rev.edit_version })).status).toBe(422);
    const ok = await fan.patch(`/api/v1/submissions/${id}/revisions/${rev.id}`, { external_url: "看看 https://v.douyin.com/vid123/ ", expected_version: rev.edit_version });
    expect(ok.status).toBe(200);
    expect((await fan.get(`/api/v1/submissions/${id}`)).json.data.revisions[0].external_url).toBe("https://v.douyin.com/vid123/");
  });
});

describe("第三方登录", () => {
  it("未配置密钥的平台不出现，已配置的出现在 bootstrap", async () => {
    const b = await new Client().get("/api/v1/site/bootstrap");
    const ps = b.json.data.login_providers.map((p: { provider: string }) => p.provider);
    expect(ps).toEqual(["google", "line", "discord"]);
    // X（0023）与 Facebook（0024）登录已移除：不再是可用的平台，设置项也不存在
    for (const p of ["x", "facebook"]) expect((await new Client().post(`/api/v1/auth/oauth/${p}/start`, { purpose: "login" })).status).toBe(404);
    const keys = (await owner.get("/api/v1/admin/settings")).json.data.map((s: { key: string }) => s.key);
    expect(keys).not.toContain("auth.login_x");
    expect(keys).not.toContain("auth.login_facebook");
  });

  it("授权网址带 state、PKCE 与固定回调网址；state 与浏览器 Cookie 绑定", async () => {
    const c = new Client();
    const s = await c.post("/api/v1/auth/oauth/google/start", { purpose: "login", return_to: "//evil.com/x" });
    expect(s.status).toBe(200);
    const u = new URL(s.json.data.authorize_url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("client_id")).toBe("test-google-client");
    expect(u.searchParams.get("redirect_uri")).toBe("http://localhost/api/v1/auth/oauth/google/callback");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("state")!.length).toBeGreaterThan(20);
    expect(c.lastSetCookies.some((x) => x.startsWith("wkkw_oauth=") && /HttpOnly/i.test(x) && /SameSite=Lax/i.test(x))).toBe(true);
    // 不是从本站开始的回调（Cookie 不符）一律拒绝
    const bad = await oauthRoundTrip(new Client(), "google", "login", {}, { tamperCookie: true });
    expect(bad.location).toContain("oauth_error=state_mismatch");
  });

  it("邀请制下：未绑定的第三方账号不能注册", async () => {
    fakeProfile = { sub: "g-100", name: "谷歌用户", email: "g100@example.com", email_verified: true };
    const r = await oauthRoundTrip(new Client(), "google", "login");
    expect(r.location).toBe("http://localhost/login?oauth_error=not_linked&provider=google");
  });

  it("邀请码注册模式：第三方账号可直接注册（不需要邀请码）；关闭开关后不行", async () => {
    expect((await setSetting("site.registration_mode", "invite_code")).status).toBe(200);
    expect((await new Client().get("/api/v1/site/bootstrap")).json.data.oauth_signup).toBe(true);
    expect((await setSetting("auth.oauth_signup", false)).status).toBe(200);
    fakeProfile = { sub: "g-invite-off", name: "关", email: "off@example.com", email_verified: true };
    expect((await oauthRoundTrip(new Client(), "google", "login")).location).toContain("oauth_error=not_linked");
    expect((await setSetting("auth.oauth_signup", true)).status).toBe(200);
    fakeProfile = { sub: "g-invite", name: "邀请码模式用户", email: "invite-mode@example.com", email_verified: true };
    const c = new Client();
    expect((await oauthRoundTrip(c, "google", "login")).location).toBe("http://localhost/settings/account?oauth_welcome=google");
    expect((await c.get("/api/v1/me")).json.data.identity.display_name).toBe("邀请码模式用户");
  });

  it("开放注册：第三方账号直接注册新会员（无密码、已验证邮箱带入），可补设密码", async () => {
    expect((await setSetting("site.registration_mode", "open")).status).toBe(200);
    const c = new Client();
    fakeProfile = { sub: "g-100", name: "  谷歌<用户>  ", email: "G100@Example.com", email_verified: true };
    const r = await oauthRoundTrip(c, "google", "login");
    expect(r.status).toBe(302);
    expect(r.location).toBe("http://localhost/settings/account?oauth_welcome=google");
    // 令牌交换带了 PKCE verifier 与客户端密钥
    expect(seenTokenBodies.at(-1)).toContain("code_verifier=");
    expect(seenTokenBodies.at(-1)).toContain("client_secret=test-google-secret");
    const me = await c.get("/api/v1/me");
    expect(me.status).toBe(200);
    expect(me.json.data.login_name).toMatch(/^g_[a-z0-9]{10}$/);
    expect(me.json.data.identity.display_name).toBe("谷歌用户");
    expect(me.json.data.email).toBe("g100@example.com");
    expect(me.json.data.has_password).toBe(false);
    // 没有密码：密码登录永远失败
    expect((await new Client().post("/api/v1/auth/sessions", { login_name: me.json.data.login_name, password: "!oauth" })).status).toBe(401);
    // 唯一登录方式不能解绑
    expect((await c.post("/api/v1/me/oauth-accounts/google/unlink", {})).status).toBe(409);
    // 补设密码后可用密码登录；不能再次“补设”
    expect((await c.post("/api/v1/me/password", { new_password: "newpass123" })).status).toBe(200);
    expect((await c.post("/api/v1/me/password", { new_password: "other12345" })).status).toBe(409);
    expect((await new Client().post("/api/v1/auth/sessions", { login_name: me.json.data.login_name, password: "newpass123" })).status).toBe(201);
    // 再次用同一个 Google 账号登录：进入同一会员
    const again = new Client();
    const r2 = await oauthRoundTrip(again, "google", "login", { return_to: "/me" });
    expect(r2.location).toBe("http://localhost/me");
    expect((await again.get("/api/v1/me")).json.data.user_id).toBe(me.json.data.user_id);
  });

  it("state 只能用一次；用户取消授权；第三方接口出错", async () => {
    fakeProfile = { sub: "g-100", name: "x" };
    expect((await oauthRoundTrip(new Client(), "google", "login", {}, { replay: true })).location).toContain("oauth_error=state_");
    expect((await oauthRoundTrip(new Client(), "google", "login", {}, { cancel: true })).location).toContain("oauth_error=cancelled");
    tokenStatus = 400;
    expect((await oauthRoundTrip(new Client(), "google", "login")).location).toContain("oauth_error=provider_error");
  });

  it("平台已验证邮箱与现有会员相同：直接并入该会员；工作人员同样并入并进后台", async () => {
    const m = await newViewer("socmerge");
    await db().prepare(`UPDATE users SET email = 'merge@example.com', email_verified_at = 1 WHERE login_name = 'socmerge'`).run();
    fakeProfile = { sub: "g-merge", name: "合并", email: "Merge@Example.com", email_verified: true };
    const c = new Client();
    expect((await oauthRoundTrip(c, "google", "login", { return_to: "/me" })).location).toBe("http://localhost/me?oauth_merged=google");
    expect((await c.get("/api/v1/me")).json.data.login_name).toBe("socmerge");
    expect((await m.get("/api/v1/me/oauth-accounts")).json.data.linked.map((x: { provider: string }) => x.provider)).toEqual(["google"]);
    // 同一个 Google 账号再登录：仍是同一会员
    const again = new Client();
    await oauthRoundTrip(again, "google", "login");
    expect((await again.get("/api/v1/me")).json.data.login_name).toBe("socmerge");
    // 同邮箱会员已绑定另一个 Google 账号：拒绝
    fakeProfile = { sub: "g-merge-2", name: "另一个", email: "merge@example.com", email_verified: true };
    expect((await oauthRoundTrip(new Client(), "google", "login")).location).toContain("oauth_error=provider_conflict");
    // 工作人员（站主）：同邮箱并入，登录后进后台，会话是工作人员会话
    await db().prepare(`UPDATE users SET email = 'staff@example.com', email_verified_at = 1 WHERE login_name = 'ownersoc'`).run();
    fakeProfile = { sub: "g-staff", name: "站主 Google", email: "staff@example.com", email_verified: true };
    const sc = new Client();
    expect((await oauthRoundTrip(sc, "google", "login", { return_to: "/me" })).location).toBe("http://localhost/admin?oauth_merged=google");
    const sme = (await sc.get("/api/v1/me")).json.data;
    expect(sme.login_name).toBe("ownersoc");
    expect(sme.staff.admin_ready).toBe(true);
    expect((await sc.get("/api/v1/admin/dashboard")).status).toBe(200);
    const ses = await db().prepare(`SELECT s.is_staff_session, s.expires_at - s.created_at AS ttl FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.login_name = 'ownersoc' ORDER BY s.created_at DESC LIMIT 1`).first<{ is_staff_session: number; ttl: number }>();
    expect(ses!.is_staff_session).toBe(1);
    expect(ses!.ttl).toBeLessThanOrEqual(12 * 3600_000);
  });

  it("LINE（平台不给邮箱）：先验证邮箱；新邮箱注册新会员，已有邮箱并入原会员", async () => {
    fakeProfile = { userId: "U-line-1", displayName: "LINE 用户" };
    const c = new Client();
    const r = await oauthRoundTrip(c, "line", "login");
    expect(r.location).toBe("http://localhost/oauth/complete");
    // 没有登录，只拿到待验证状态
    expect((await c.get("/api/v1/me")).status).toBe(401);
    const p = await c.get("/api/v1/auth/oauth/pending");
    expect(p.json.data).toMatchObject({ provider: "line", display_name: "LINE 用户", signup_allowed: true });
    // 没有待验证 Cookie 的人拿不到
    expect((await new Client().get("/api/v1/auth/oauth/pending")).status).toBe(409);
    expect((await c.post("/api/v1/auth/oauth/pending/email-codes", { email: "line1@example.com" })).status).toBe(200);
    expect((await c.post("/api/v1/auth/oauth/pending/complete", { email: "line1@example.com", code: "000000" })).status).toBe(422);
    const done = await c.post("/api/v1/auth/oauth/pending/complete", { email: "line1@example.com", code: lastCode("line1@example.com") });
    expect(done.status).toBe(200);
    expect(done.json.data).toEqual({ next: "/settings/account?oauth_welcome=line", merged: false });
    const me = (await c.get("/api/v1/me")).json.data;
    expect(me.email).toBe("line1@example.com");
    expect(me.login_name).toMatch(/^line_/);
    // 一次性：不能重复使用
    expect((await c.get("/api/v1/auth/oauth/pending")).status).toBe(409);

    // 另一个 LINE 账号，填已有会员的邮箱 → 并入
    const m = await newViewer("soclinemerge");
    await db().prepare(`UPDATE users SET email = 'lm@example.com', email_verified_at = 1 WHERE login_name = 'soclinemerge'`).run();
    fakeProfile = { userId: "U-line-2", displayName: "另一个 LINE" };
    const c2 = new Client();
    await oauthRoundTrip(c2, "line", "login", { return_to: "/me" });
    advance(61_000);
    await c2.post("/api/v1/auth/oauth/pending/email-codes", { email: "lm@example.com" });
    const d2 = await c2.post("/api/v1/auth/oauth/pending/complete", { email: "lm@example.com", code: lastCode("lm@example.com") });
    expect(d2.json.data).toEqual({ next: "/me?oauth_merged=line", merged: true });
    expect((await c2.get("/api/v1/me")).json.data.login_name).toBe("soclinemerge");
    expect((await m.get("/api/v1/me/oauth-accounts")).json.data.linked.map((x: { provider: string }) => x.provider)).toEqual(["line"]);
    // 已绑定过的 LINE 账号再登录：直接进入，不用再验证邮箱
    const c3 = new Client();
    expect((await oauthRoundTrip(c3, "line", "login")).location).toBe("http://localhost/me");
    expect((await c3.get("/api/v1/me")).json.data.login_name).toBe("soclinemerge");
  });

  it("已登录会员绑定 Discord（需当前密码），之后可用 Discord 登录；同一第三方账号不能绑两个会员", async () => {
    const m = await newViewer("socfan2");
    fakeProfile = { id: "d-1", username: "dc_user", global_name: "DC 用户", email: "d1@example.com", verified: true };
    expect((await m.post("/api/v1/auth/oauth/discord/start", { purpose: "link" })).status).toBe(422);
    expect((await m.post("/api/v1/auth/oauth/discord/start", { purpose: "link", password: "wrongpass1" })).status).toBe(422);
    const r = await oauthRoundTrip(m, "discord", "link", { password: PASSWORD, return_to: "/settings/account#oauth" });
    expect(r.location).toBe("http://localhost/settings/account?oauth_linked=discord#oauth");
    const list = await m.get("/api/v1/me/oauth-accounts");
    expect(list.json.data.linked.map((x: { provider: string }) => x.provider)).toEqual(["discord"]);
    expect(list.json.data.has_password).toBe(true);
    // 绑定时不会把 Discord 的邮箱写进账号
    expect((await m.get("/api/v1/me")).json.data.email).toBeNull();
    const d = new Client();
    expect((await oauthRoundTrip(d, "discord", "login")).location).toBe("http://localhost/me");
    expect((await d.get("/api/v1/me")).json.data.login_name).toBe("socfan2");
    // 另一个会员尝试绑定同一个 Discord 账号
    const other = await newViewer("socfan3");
    expect((await oauthRoundTrip(other, "discord", "link", { password: PASSWORD })).location).toContain("oauth_error=linked_to_other");
    // 有密码的会员解绑需要密码
    expect((await m.post("/api/v1/me/oauth-accounts/discord/unlink", {})).status).toBe(422);
    expect((await m.post("/api/v1/me/oauth-accounts/discord/unlink", { password: PASSWORD })).status).toBe(200);
  });

  it("工作人员账号：可以绑定并用第三方登录；开启二次验证时进后台仍要输入验证码", async () => {
    expect((await owner.get("/api/v1/me/oauth-accounts")).json.data.can_link).toBe(true);
    // 绑定仍要当前密码
    expect((await owner.post("/api/v1/auth/oauth/discord/start", { purpose: "link" })).status).toBe(422);
    fakeProfile = { id: "d-staff", username: "staff" };
    expect((await oauthRoundTrip(owner, "discord", "link", { password: PASSWORD, return_to: "/settings/account#oauth" })).location).toBe("http://localhost/settings/account?oauth_linked=discord#oauth");
    const c = new Client();
    expect((await oauthRoundTrip(c, "discord", "login")).location).toBe("http://localhost/admin");
    expect((await c.get("/api/v1/me")).json.data.login_name).toBe("ownersoc");
    expect((await c.get("/api/v1/admin/dashboard")).status).toBe(200);

    // 开启「站主与超管必须二次验证」
    expect((await setSetting("security.admin_mfa_required", true)).status).toBe(200);
    try {
      const m = new Client();
      m.totpSecret = owner.totpSecret;
      expect((await oauthRoundTrip(m, "discord", "login")).location).toBe("http://localhost/admin");
      const blocked = await m.get("/api/v1/admin/dashboard");
      expect(blocked.status).toBe(401);
      expect(blocked.json.error.code).toBe("MFA_REQUIRED");
      expect((await m.get("/api/v1/me")).json.data.staff.permissions).toEqual({});
      const ch = await m.post("/api/v1/auth/mfa/challenges", {});
      expect(ch.status).toBe(201);
      expect((await m.post("/api/v1/auth/mfa/verify", { challenge_id: ch.json.data.challenge_id, code: m.code() })).status).toBe(200);
      expect((await m.get("/api/v1/admin/dashboard")).status).toBe(200);
    } finally {
      expect((await setSetting("security.admin_mfa_required", false)).status).toBe(200);
    }
  });

  it("后台关闭某个平台后不能再开始登录", async () => {
    expect((await setSetting("auth.login_google", false)).status).toBe(200);
    expect((await new Client().post("/api/v1/auth/oauth/google/start", { purpose: "login" })).status).toBe(503);
    expect((await new Client().get("/api/v1/site/bootstrap")).json.data.login_providers.map((p: { provider: string }) => p.provider)).toEqual(["line", "discord"]);
  });
});
