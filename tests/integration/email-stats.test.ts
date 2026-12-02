import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client, PASSWORD, makeOwner, startClock } from "./helpers";
import { _resetEmailState } from "../../src/worker/providers/email";

// 后台寄信统计：成功按通道计数、失败记录原因、仅有权限的工作人员可看
let owner: Client;
let failNext = false;

beforeAll(async () => {
  startClock();
  _resetEmailState();
  const e = env as unknown as Record<string, unknown>;
  e.EMAIL_FROM = "noreply@example.com";
  e.RESEND_API_KEY = undefined;
  e.EMAIL = {
    send: async () => {
      if (failNext) throw Object.assign(new Error("quota"), { code: "E_DAILY_LIMIT_EXCEEDED" });
      return { messageId: "cf-ok" };
    },
  };
  owner = await makeOwner("ownerstats");
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === "site.registration_mode");
  await owner.reauth(PASSWORD);
  await owner.patch("/api/v1/admin/settings/site.registration_mode", { value: "email_verified", expected_version: s.version, reason: "测试设置" });
});

describe("寄信统计", () => {
  it("成功与失败都计入，失败记录原因", async () => {
    const c = new Client();
    expect((await c.post("/api/v1/auth/email-codes", { email: "s1@example.com", purpose: "register" })).status).toBe(200);
    failNext = true;
    const bad = await c.post("/api/v1/auth/email-codes", { email: "s2@example.com", purpose: "register" });
    expect(bad.json.error.code).toBe("EMAIL_QUOTA_EXCEEDED");
    failNext = false;

    const r = await owner.get("/api/v1/admin/email-stats");
    expect(r.status).toBe(200);
    const d = r.json.data;
    expect(d.today).toMatchObject({ attempts: 2, sent: 1, cloudflare: 1, resend: 0, failed: 1 });
    expect(d.failed_reasons).toEqual({ EMAIL_QUOTA_EXCEEDED: 1 });
    expect(d.purposes).toEqual([{ purpose: "register", attempts: 2, sent: 1 }]);
    expect(d.hourly).toHaveLength(24);
    expect(d.daily).toHaveLength(7);
    expect(d.daily[6].date).toBe(d.date);
    expect(d.last_sent.cloudflare).toBeTruthy();
    expect(d.channels).toEqual({ cloudflare: true, resend: false });
  });

  it("未登录不能查看", async () => {
    const u = new Client();
    const r = await u.get("/api/v1/admin/email-stats");
    expect([401, 403]).toContain(r.status);
  });
});
