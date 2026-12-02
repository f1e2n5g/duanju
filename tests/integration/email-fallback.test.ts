import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetEmailState, sendEmail } from "../../src/worker/providers/email";
import type { Env } from "../../src/worker/env";

// 主通道 Cloudflare Email Service（假绑定）+ 备援 Resend（拦截 fetch）
function makeEnv(opts: { primaryError?: string; resend?: boolean }) {
  const primaryCalls: string[] = [];
  const env = {
    EMAIL_FROM: "noreply@example.com",
    EMAIL: {
      send: async (m: { to: string }) => {
        primaryCalls.push(m.to);
        if (opts.primaryError) throw Object.assign(new Error(opts.primaryError), { code: opts.primaryError });
        return { messageId: "cf-1" };
      },
    },
    RESEND_API_KEY: opts.resend ? "re_test" : undefined,
  } as unknown as Env;
  return { env, primaryCalls };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let resendBodies: Array<Record<string, unknown>>;
function mockResend(status: number, body: Record<string, unknown>) {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    resendBodies.push(JSON.parse(String((init as RequestInit).body)));
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
}

beforeEach(() => {
  _resetEmailState();
  resendBodies = [];
});
afterEach(() => fetchSpy?.mockRestore());

describe("发信备援通道", () => {
  it("主通道正常：不调用 Resend", async () => {
    mockResend(200, { id: "re-1" });
    const { env } = makeEnv({ resend: true });
    expect(await sendEmail(env, "a@example.com", "s", "t", "h")).toBe("cf-1");
    expect(resendBodies.length).toBe(0);
  });

  it("主通道当日额度用完：改走 Resend，并在冷却期内直接走 Resend", async () => {
    mockResend(200, { id: "re-1" });
    const { env, primaryCalls } = makeEnv({ primaryError: "E_DAILY_LIMIT_EXCEEDED", resend: true });
    expect(await sendEmail(env, "a@example.com", "s", "t", "h")).toBe("resend:re-1");
    expect(resendBodies[0]).toMatchObject({ from: "武凯凯武主群 <noreply@example.com>", to: ["a@example.com"], subject: "s" });
    expect(await sendEmail(env, "b@example.com", "s", "t", "h")).toBe("resend:re-1");
    expect(primaryCalls).toEqual(["a@example.com"]);
  });

  it("主通道服务异常：改走 Resend", async () => {
    mockResend(200, { id: "re-2" });
    const { env } = makeEnv({ primaryError: "E_INTERNAL", resend: true });
    expect(await sendEmail(env, "a@example.com", "s", "t", "h")).toBe("resend:re-2");
  });

  it("收件地址被拒：不重试 Resend", async () => {
    mockResend(200, { id: "re-3" });
    const { env } = makeEnv({ primaryError: "E_RECIPIENT_SUPPRESSED", resend: true });
    await expect(sendEmail(env, "a@example.com", "s", "t", "h")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(resendBodies.length).toBe(0);
  });

  it("两个通道额度都用完：返回 EMAIL_QUOTA_EXCEEDED", async () => {
    mockResend(429, { name: "daily_quota_exceeded", message: "quota" });
    const { env } = makeEnv({ primaryError: "E_DAILY_LIMIT_EXCEEDED", resend: true });
    await expect(sendEmail(env, "a@example.com", "s", "t", "h")).rejects.toMatchObject({ code: "EMAIL_QUOTA_EXCEEDED" });
  });

  it("未配置 Resend：维持原行为", async () => {
    const { env } = makeEnv({ primaryError: "E_DAILY_LIMIT_EXCEEDED" });
    await expect(sendEmail(env, "a@example.com", "s", "t", "h")).rejects.toMatchObject({ code: "EMAIL_QUOTA_EXCEEDED" });
  });
});
