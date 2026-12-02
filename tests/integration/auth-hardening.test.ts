import { env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/lib/crypto";
import type { Env } from "../../src/worker/env";
import { _resetEmailState } from "../../src/worker/providers/email";
import { Client, ORIGIN, PASSWORD, db, makeOwner, startClock } from "./helpers";

const e = env as unknown as Env & {
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_HOSTNAMES?: string;
};

async function apiReq(method: string, path: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON 响应按原样保留 null
  }
  return { status: res.status, json, text };
}

async function patchSetting(owner: Client, key: string, value: unknown, reason = "security test") {
  const list = await owner.get("/api/v1/admin/settings");
  expect(list.status).toBe(200);
  const item = (list.json.data as Array<{ key: string; version: number }>).find((x) => x.key === key);
  expect(item).toBeTruthy();
  const r = await apiReq(
    "PATCH",
    `/api/v1/admin/settings/${encodeURIComponent(key)}`,
    { value, expected_version: item!.version, reason },
    owner.cookie
  );
  expect(r.status).toBe(200);
  return r;
}

describe("注册邀请校验、临时邮箱拦截、Turnstile 与站主重设保护", () => {
  const saved = {
    APP_ENV: e.APP_ENV,
    EMAIL_FROM: e.EMAIL_FROM,
    RESEND_API_KEY: e.RESEND_API_KEY,
    TURNSTILE_SITE_KEY: e.TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: e.TURNSTILE_SECRET,
    TURNSTILE_HOSTNAMES: e.TURNSTILE_HOSTNAMES,
  };
  let owner: Client;

  beforeAll(async () => {
    startClock();
    owner = await makeOwner("ownersec");
    await db()
      .prepare(`UPDATE users SET email = ?1, email_verified_at = ?2 WHERE login_name = 'ownersec'`)
      .bind("owner_sec@gmail.com", Date.now())
      .run();
  });

  afterAll(() => {
    e.APP_ENV = saved.APP_ENV;
    e.EMAIL_FROM = saved.EMAIL_FROM;
    e.RESEND_API_KEY = saved.RESEND_API_KEY;
    e.TURNSTILE_SITE_KEY = saved.TURNSTILE_SITE_KEY;
    e.TURNSTILE_SECRET = saved.TURNSTILE_SECRET;
    e.TURNSTILE_HOSTNAMES = saved.TURNSTILE_HOSTNAMES;
    _resetEmailState();
    vi.restoreAllMocks();
  });

  it("0029 迁移默认开启 security.owner_email_reset_disabled（仅站主可改）", async () => {
    const r = await owner.get("/api/v1/admin/settings");
    expect(r.status).toBe(200);
    const s = (r.json.data as Array<{ key: string; value: unknown; owner_only: boolean }>).find(
      (x) => x.key === "security.owner_email_reset_disabled"
    );
    expect(s).toBeTruthy();
    expect(s!.value).toBe(true);
    expect(s!.owner_only).toBe(true);
  });

  it("invite_code 模式发注册验证码前先校验邀请码，并拦截临时邮箱与测试域名", async () => {
    const sentTo: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes("api.resend.com/emails")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string[] };
        sentTo.push(...(body.to ?? []));
        return new Response(JSON.stringify({ id: "re_mock_1" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    try {
      e.EMAIL_FROM = "noreply@example.com";
      e.RESEND_API_KEY = "re_test_key";
      _resetEmailState();

      await patchSetting(owner, "site.registration_mode", "invite_code");
      const invRes = await owner.post("/api/v1/admin/registration-invites", { kind: "code", max_uses: 1, expires_in_days: 7, note: "auth-hardening" });
      expect(invRes.status).toBe(201);
      const inviteCode = invRes.json.data.items[0].code as string;

      // 缺少邀请码
      const noInv = await apiReq("POST", "/api/v1/auth/email-codes", { email: "guest1@gmail.com", purpose: "register" });
      expect(noInv.status).toBe(422);
      expect(sentTo).toEqual([]);

      // 无效邀请码
      const badInv = await apiReq("POST", "/api/v1/auth/email-codes", { email: "guest1@gmail.com", purpose: "register", invite: "ZZZZ-ZZZZ-ZZZZ" });
      expect(badInv.status).toBe(409);
      expect(sentTo).toEqual([]);

      // 即使邀请码有效，临时邮箱也必须被拦截
      const disp = await apiReq("POST", "/api/v1/auth/email-codes", { email: "probe@maildrop.cc", purpose: "register", invite: inviteCode });
      expect(disp.status).toBe(422);
      expect(disp.json.error.details?.[0]?.code).toBe("email_domain_blocked");

      const dispSub = await apiReq("POST", "/api/v1/auth/email-codes", { email: "probe@sub.mailinator.com", purpose: "register", invite: inviteCode });
      expect(dispSub.status).toBe(422);
      expect(dispSub.json.error.details?.[0]?.code).toBe("email_domain_blocked");

      // staging/production 环境禁用 example.com 等测试域名
      e.APP_ENV = "staging";
      const exRes = await apiReq("POST", "/api/v1/auth/email-codes", { email: "probe@example.com", purpose: "register", invite: inviteCode });
      expect(exRes.status).toBe(422);
      expect(exRes.json.error.details?.[0]?.code).toBe("email_domain_blocked");
      e.APP_ENV = saved.APP_ENV;

      // 有效邀请码 + 正常邮箱应成功发信（前面的失败不会提前消耗该邮箱的限额）
      const okRes = await apiReq("POST", "/api/v1/auth/email-codes", { email: "guest1@gmail.com", purpose: "register", invite: inviteCode });
      expect(okRes.status).toBe(200);
      expect(sentTo).toEqual(["guest1@gmail.com"]);

      // 用掉该邀请码后，再次用同一个邀请码发验证码应被拦截
      const regRes = await apiReq("POST", "/api/v1/auth/registrations", {
        invite: inviteCode,
        login_name: "invuser1",
        display_name: "InvUser1",
        password: PASSWORD,
      });
      expect(regRes.status).toBe(201);

      const usedRes = await apiReq("POST", "/api/v1/auth/email-codes", { email: "guest2@gmail.com", purpose: "register", invite: inviteCode });
      expect(usedRes.status).toBe(409);
      expect(sentTo).toEqual(["guest1@gmail.com"]);

      // /me/email-codes 同样拦截临时邮箱
      const member = new Client();
      await member.login("invuser1", PASSWORD);
      const meBlock = await apiReq("POST", "/api/v1/me/email-codes", { email: "drop@yopmail.com", password: PASSWORD }, member.cookie);
      expect(meBlock.status).toBe(422);
      expect(meBlock.json.error.details?.[0]?.code).toBe("email_domain_blocked");

      // open 模式下 /registrations 也拦截临时邮箱
      await patchSetting(owner, "site.registration_mode", "open");
      const openBlock = await apiReq("POST", "/api/v1/auth/registrations", {
        email: "drop@mailinator.com",
        code: "123456",
        login_name: "invuser2",
        display_name: "InvUser2",
        password: PASSWORD,
      });
      expect(openBlock.status).toBe(422);
      expect(openBlock.json.error.details?.[0]?.code).toBe("email_domain_blocked");
    } finally {
      e.APP_ENV = saved.APP_ENV;
      e.EMAIL_FROM = saved.EMAIL_FROM;
      e.RESEND_API_KEY = saved.RESEND_API_KEY;
      _resetEmailState();
      fetchSpy.mockRestore();
    }
  });

  it("Turnstile 严格校验 success/action/hostname 且半配置时 fail-closed", async () => {
    let verifyMock: (body: URLSearchParams) => Response | Promise<Response> = () =>
      new Response(JSON.stringify({ success: false }), { status: 200, headers: { "Content-Type": "application/json" } });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        return await verifyMock(new URLSearchParams(String(init?.body ?? "")));
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    try {
      // 未配置时 /site/bootstrap 返回 turnstile_site_key: null
      e.TURNSTILE_SITE_KEY = undefined;
      e.TURNSTILE_SECRET = undefined;
      const bs0 = await apiReq("GET", "/api/v1/site/bootstrap");
      expect(bs0.status).toBe(200);
      expect(bs0.json.data.turnstile_site_key).toBeNull();

      // 仅配置 Site Key（缺 Secret）应 fail-closed 拒绝登录
      e.TURNSTILE_SITE_KEY = "0x4test_site";
      e.TURNSTILE_SECRET = undefined;
      const half = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD });
      expect(half.status).toBe(403);
      expect(half.json.error.code).toBe("CAPTCHA_REQUIRED");

      // 完整配置
      e.TURNSTILE_SECRET = "0x4test_secret";
      e.TURNSTILE_HOSTNAMES = "duanju.example.com";
      e.EMAIL_FROM = "noreply@example.com";
      e.RESEND_API_KEY = "re_test_key";
      await patchSetting(owner, "site.registration_mode", "open");

      const bs1 = await apiReq("GET", "/api/v1/site/bootstrap");
      expect(bs1.json.data.turnstile_site_key).toBe("0x4test_site");

      // 缺失 token 被拒 12 次，但不应耗尽账号的 10 次/15分钟登录名限流
      for (let i = 0; i < 12; i++) {
        const noTok = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD });
        expect(noTok.status).toBe(403);
        expect(noTok.json.error.code).toBe("CAPTCHA_REQUIRED");
      }

      // action 不匹配被拒
      verifyMock = () =>
        new Response(JSON.stringify({ success: true, action: "register", hostname: "duanju.example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const badAct = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD, turnstile_token: "tok1" });
      expect(badAct.status).toBe(403);

      // hostname 不匹配被拒
      verifyMock = () =>
        new Response(JSON.stringify({ success: true, action: "login", hostname: "evil.example" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const badHost = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD, turnstile_token: "tok2" });
      expect(badHost.status).toBe(403);

      // 校验接口异常也 fail-closed
      verifyMock = () => new Response("error", { status: 502 });
      const netErr = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD, turnstile_token: "tok3" });
      expect(netErr.status).toBe(403);

      // /email-codes、/registrations、/password-resets 缺 token 同样返回 403
      expect((await apiReq("POST", "/api/v1/auth/email-codes", { email: "anyone@gmail.com", purpose: "register" })).status).toBe(403);
      expect(
        (await apiReq("POST", "/api/v1/auth/registrations", { login_name: "capuser1", display_name: "Cap", password: PASSWORD })).status
      ).toBe(403);
      expect(
        (await apiReq("POST", "/api/v1/auth/password-resets", { email: "anyone@gmail.com", code: "123456", new_password: PASSWORD })).status
      ).toBe(403);

      // 合法响应（success + action + hostname 一致）时正常登录成功
      verifyMock = () =>
        new Response(JSON.stringify({ success: true, action: "login", hostname: "duanju.example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const good = await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD, turnstile_token: "tok_ok" });
      expect(good.status).toBe(201);
    } finally {
      e.TURNSTILE_SITE_KEY = saved.TURNSTILE_SITE_KEY;
      e.TURNSTILE_SECRET = saved.TURNSTILE_SECRET;
      e.TURNSTILE_HOSTNAMES = saved.TURNSTILE_HOSTNAMES;
      e.EMAIL_FROM = saved.EMAIL_FROM;
      e.RESEND_API_KEY = saved.RESEND_API_KEY;
      fetchSpy.mockRestore();
    }
  });

  it("站主账号开启保护时不发送找回密码邮件、不消耗限额、且拒绝通过 /password-resets 重设", async () => {
    const sentTo: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes("api.resend.com/emails")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string[] };
        sentTo.push(...(body.to ?? []));
        return new Response(JSON.stringify({ id: "re_mock_2" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    try {
      e.EMAIL_FROM = "noreply@example.com";
      e.RESEND_API_KEY = "re_test_key";
      _resetEmailState();

      await patchSetting(owner, "site.registration_mode", "open");
      await apiReq("POST", "/api/v1/auth/registrations", { login_name: "normalmem", display_name: "Normal", password: PASSWORD });
      await db()
        .prepare(`UPDATE users SET email = ?1, email_verified_at = ?2 WHERE login_name = 'normalmem'`)
        .bind("normal_mem@gmail.com", Date.now())
        .run();

      // 连续 7 次请求找回站主邮箱：均静默返回 200、不发邮件、不写 email_codes、也不计入每日限额
      for (let i = 0; i < 7; i++) {
        const r = await apiReq("POST", "/api/v1/auth/email-codes", { email: "owner_sec@gmail.com", purpose: "reset" });
        expect(r.status).toBe(200);
      }
      expect(sentTo).toEqual([]);
      const rows = await db().prepare(`SELECT count(*) AS n FROM email_codes WHERE email = 'owner_sec@gmail.com'`).first<{ n: number }>();
      expect(rows!.n).toBe(0);
      const rl = await db().prepare(`SELECT count(*) AS n FROM rate_limit_counters WHERE bucket LIKE 'emailcode:addr%:owner_sec@gmail.com'`).first<{ n: number }>();
      expect(rl!.n).toBe(0);

      // 即使数据库中已有未消费验证码，仍拒绝重设站主密码
      await db()
        .prepare(`INSERT INTO email_codes (id, email, purpose, code_hash, attempts, expires_at, created_at) VALUES (?1, ?2, 'reset', ?3, 0, ?4, ?5)`)
        .bind("ec_manual_owner", "owner_sec@gmail.com", await sha256Hex("654321"), Date.now() + 600_000, Date.now())
        .run();
      const resetBlocked = await apiReq("POST", "/api/v1/auth/password-resets", {
        email: "owner_sec@gmail.com",
        code: "654321",
        new_password: "NewPassword99",
      });
      expect(resetBlocked.status).toBe(422);
      expect(resetBlocked.json.error.details?.[0]?.code).toBe("bad_code");
      // 站主原密码依然有效
      expect((await apiReq("POST", "/api/v1/auth/sessions", { login_name: "ownersec", password: PASSWORD })).status).toBe(201);

      // 普通会员不受影响，可以正常发送找回密码验证码
      const memReset = await apiReq("POST", "/api/v1/auth/email-codes", { email: "normal_mem@gmail.com", purpose: "reset" });
      expect(memReset.status).toBe(200);
      expect(sentTo).toEqual(["normal_mem@gmail.com"]);

      // 后台关闭该开关后，站主也可正常发送（随后恢复开启）
      await patchSetting(owner, "security.owner_email_reset_disabled", false);
      const ownerAllowed = await apiReq("POST", "/api/v1/auth/email-codes", { email: "owner_sec@gmail.com", purpose: "reset" });
      expect(ownerAllowed.status).toBe(200);
      expect(sentTo).toEqual(["normal_mem@gmail.com", "owner_sec@gmail.com"]);
      await patchSetting(owner, "security.owner_email_reset_disabled", true);
    } finally {
      e.EMAIL_FROM = saved.EMAIL_FROM;
      e.RESEND_API_KEY = saved.RESEND_API_KEY;
      _resetEmailState();
      fetchSpy.mockRestore();
    }
  });
});
