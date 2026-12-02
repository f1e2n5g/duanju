import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, ORIGIN, PASSWORD, advance, db, inviteStaff, makeOwner, startClock } from "./helpers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let owner: Client;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("sec-owner");
});

describe("安全加固（2026-11-20）", () => {
  it("F-03：敏感探测路径返回真实 404，而不是 SPA 首页", async () => {
    for (const p of ["/.env", "/.git/config", "/index.js.map", "/backup.sql", "/wp-login.php", "/config.yaml"]) {
      const r = await SELF.fetch(`${ORIGIN}${p}`);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("Content-Type")).toContain("text/plain");
      await r.text();
    }
  });

  it("F-02：访客拿不到部署阶段与会员测试状态，工作人员可以", async () => {
    const anon = await new Client().get("/api/v1/site/bootstrap");
    expect(anon.status).toBe(200);
    expect(anon.json.data.environment).toBe("preview");
    expect(anon.json.data.features.membership).toBe("unavailable");
    const staff = await owner.get("/api/v1/site/bootstrap");
    expect(staff.json.data.environment).toBe("test");
    expect(staff.json.data.features.membership).toBe("test_only");
  });

  it("邀请任何工作人员都需要 5 分钟内重新验证密码", async () => {
    advance(6 * MINUTE);
    const role = { role_key: "reviewer", scope_mode: "all", series_ids: [] };
    const denied = await owner.post("/api/v1/admin/staff/invitations", { role }, { "Idempotency-Key": "sec-inv-1" });
    expect(denied.status).toBe(401);
    expect(denied.json.error.code).toBe("REAUTH_REQUIRED");
    expect((await owner.reauth(PASSWORD)).status).toBe(200);
    const okRes = await owner.post("/api/v1/admin/staff/invitations", { role }, { "Idempotency-Key": "sec-inv-2" });
    expect(okRes.status).toBe(201);
  });

  it("工作人员会话空闲超过 30 分钟自动退出", async () => {
    await owner.reauth(PASSWORD);
    const staff = await inviteStaff(owner, { role_key: "reviewer", scope_mode: "all" }, "sec-idle");
    expect((await staff.get("/api/v1/me")).status).toBe(200);
    advance(29 * MINUTE);
    expect((await staff.get("/api/v1/me")).status).toBe(200); // 仍在活动：刷新空闲计时
    advance(31 * MINUTE);
    const r = await staff.get("/api/v1/me");
    expect(r.status).toBe(401);
    const s = await db()
      .prepare(`SELECT s.revoke_reason FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.login_name = 'sec-idle' ORDER BY s.created_at DESC LIMIT 1`)
      .first<{ revoke_reason: string }>();
    expect(s?.revoke_reason).toBe("staff_idle");
  });

  it("工作人员会话最长 12 小时（即使一直在活动）", async () => {
    const c = new Client();
    expect((await c.login("sec-idle", PASSWORD)).status).toBe(201);
    for (let i = 0; i < 25; i++) {
      advance(29 * MINUTE);
      await c.get("/api/v1/me");
    }
    // 已超过 12 小时
    const r = await c.get("/api/v1/me");
    expect(r.status).toBe(401);
  });

  it("普通观众会话不受后台空闲限制", async () => {
    // 站主自己的会话也已因空闲失效：重新登录
    expect((await owner.get("/api/v1/me")).status).toBe(401);
    expect((await owner.login("sec-owner", PASSWORD)).status).toBe(201);
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "sec-acc-1" });
    expect(inv.status).toBe(201);
    const token = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
    const viewer = new Client();
    expect((await viewer.post("/api/v1/auth/invitations/accept", { token, login_name: "sec-viewer", password: PASSWORD, display_name: "观众" })).status).toBe(201);
    advance(2 * HOUR);
    expect((await viewer.get("/api/v1/me")).status).toBe(200);
  });
});
