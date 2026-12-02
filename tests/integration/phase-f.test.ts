import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";

// 邮件绑定：用内存假邮件服务代替 Cloudflare Email Service，取出验证码
const outbox: Array<{ to: string; subject: string; text?: string }> = [];
const lastCode = (to: string) => {
  const m = [...outbox].reverse().find((x) => x.to === to && /\d{6}/.test(x.subject));
  return m!.subject.match(/(\d{6})/)![1]!;
};

let owner: Client;

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  return owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
}

beforeAll(async () => {
  startClock();
  const e = env as unknown as Record<string, unknown>;
  e.EMAIL_FROM = "noreply@example.com";
  e.EMAIL = { send: async (m: { to: string; subject: string; text?: string }) => (outbox.push(m), { messageId: `msg-${outbox.length}` }) };
  owner = await makeOwner("ownerf");
});

describe("邮箱验证注册", () => {
  it("开放注册：邮箱选填；填写邮箱必须验证码正确", async () => {
    expect((await setSetting("site.registration_mode", "open")).status).toBe(200);
    const plain = new Client();
    expect((await plain.post("/api/v1/auth/registrations", { login_name: "nomail", password: PASSWORD, display_name: "无邮箱" })).status).toBe(201);
    expect((await plain.get("/api/v1/me")).json.data.email).toBeNull();

    const c = new Client();
    expect((await c.post("/api/v1/auth/email-codes", { email: "Reg1@Example.com", purpose: "register" })).status).toBe(200);
    const bad = await c.post("/api/v1/auth/registrations", { email: "reg1@example.com", code: "000000", login_name: "reg1", password: PASSWORD, display_name: "注册一" });
    expect(bad.json.error.details[0].path).toBe("code");
    const noCode = await c.post("/api/v1/auth/registrations", { email: "reg1@example.com", login_name: "reg1", password: PASSWORD, display_name: "注册一" });
    expect(noCode.json.error.details[0].path).toBe("code");
    const r = await c.post("/api/v1/auth/registrations", { email: "reg1@example.com", code: lastCode("reg1@example.com"), login_name: "reg1", password: PASSWORD, display_name: "注册一" });
    expect(r.status).toBe(201);
    const me = await c.get("/api/v1/me");
    expect(me.json.data.email).toBe("reg1@example.com");
    expect(me.json.data.email_verified_at).toBeTruthy();
  });

  it("邮箱验证注册模式：必须填写邮箱", async () => {
    expect((await setSetting("site.registration_mode", "email_verified")).status).toBe(200);
    const r = await new Client().post("/api/v1/auth/registrations", { login_name: "reg2", password: PASSWORD, display_name: "注册二" });
    expect(r.json.error.details[0].path).toBe("email");
  });
});

describe("已登录账号绑定 / 更换邮箱", () => {
  let u: Client;
  beforeAll(async () => {
    u = new Client();
    await u.login("nomail", PASSWORD);
  });

  it("发送验证码前必须验证当前密码", async () => {
    const r = await u.post("/api/v1/me/email-codes", { email: "bind1@example.com", password: "wrong-pass1" });
    expect(r.json.error.details[0].path).toBe("password");
    expect(outbox.some((m) => m.to === "bind1@example.com")).toBe(false);
  });

  it("不能绑定已被其他账号使用的邮箱", async () => {
    const r = await u.post("/api/v1/me/email-codes", { email: "reg1@example.com", password: PASSWORD });
    expect(r.json.error.details[0].code).toBe("email_taken");
  });

  it("验证码只对发起的账号有效；绑定后可用邮箱登录和找回密码", async () => {
    expect((await u.post("/api/v1/me/email-codes", { email: "bind1@example.com", password: PASSWORD })).status).toBe(200);
    const code = lastCode("bind1@example.com");
    // 其他账号拿到验证码也不能绑定
    const other = new Client();
    await other.login("reg1", PASSWORD);
    expect((await other.put("/api/v1/me/email", { email: "bind1@example.com", code })).json.error.details[0].path).toBe("code");

    const r = await u.put("/api/v1/me/email", { email: "bind1@example.com", code });
    expect(r.status).toBe(200);
    expect((await u.get("/api/v1/me")).json.data.email).toBe("bind1@example.com");
    // 验证码只能用一次
    expect((await u.put("/api/v1/me/email", { email: "bind1@example.com", code })).status).toBe(422);

    expect((await new Client().post("/api/v1/auth/sessions", { login_name: "BIND1@example.com", password: PASSWORD })).status).toBe(201);

    advance(61_000);
    expect((await new Client().post("/api/v1/auth/email-codes", { email: "bind1@example.com", purpose: "reset" })).status).toBe(200);
    const reset = await new Client().post("/api/v1/auth/password-resets", { email: "bind1@example.com", code: lastCode("bind1@example.com"), new_password: "newpass2026" });
    expect(reset.status).toBe(200);
    expect((await new Client().post("/api/v1/auth/sessions", { login_name: "nomail", password: "newpass2026" })).status).toBe(201);
  });

  it("更换邮箱：旧邮箱收到提醒；审计记录脱敏", async () => {
    const c = new Client();
    await c.login("nomail", "newpass2026");
    advance(61_000);
    expect((await c.post("/api/v1/me/email-codes", { email: "bind2@example.com", password: "newpass2026" })).status).toBe(200);
    expect((await c.put("/api/v1/me/email", { email: "bind2@example.com", code: lastCode("bind2@example.com") })).status).toBe(200);
    expect(outbox.some((m) => m.to === "bind1@example.com" && m.subject.includes("已更换"))).toBe(true);
    const a = await db().prepare(`SELECT before_json, after_json FROM audit_events WHERE action = 'user.email_changed'`).first<{ before_json: string; after_json: string }>();
    expect(a!.after_json).not.toContain("bind2@example.com");
    expect(a!.before_json).toContain("@example.com");
  });
});
