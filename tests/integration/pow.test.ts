import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { issuePow, verifyPow } from "../../src/worker/lib/pow";
import { verifyTurnstile } from "../../src/worker/lib/turnstile";
import { ORIGIN } from "./helpers";

const e = env as unknown as Env;
const enc = new TextEncoder();

async function solve(challenge: string, difficulty: number): Promise<string> {
  for (let n = 0; ; n++) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${challenge}.${n}`)));
    let bits = 0;
    for (const b of d) {
      if (b === 0) { bits += 8; continue; }
      bits += Math.clz32(b) - 24;
      break;
    }
    if (bits >= difficulty) return `${challenge}.${n}`;
  }
}

async function solveWrong(challenge: string, difficulty: number): Promise<string> {
  // 找一个不满足难度的 nonce
  for (let n = 0; ; n++) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${challenge}.${n}`)));
    if (d[0] !== 0) return `${challenge}.${n}`;
    void difficulty;
  }
}

describe("备用人机验证（工作量证明）", () => {
  it("取题接口：只接受 login/register/reset", async () => {
    const ok = await SELF.fetch(`${ORIGIN}/api/v1/auth/pow-challenges?action=login`, { headers: { Origin: ORIGIN } });
    expect(ok.status).toBe(200);
    const j = (await ok.json()) as { data: { challenge: string; difficulty: number } };
    expect(j.data.challenge.split(".").length).toBe(2);
    expect(j.data.difficulty).toBeGreaterThanOrEqual(16);
    const bad = await SELF.fetch(`${ORIGIN}/api/v1/auth/pow-challenges?action=admin`, { headers: { Origin: ORIGIN } });
    expect(bad.status).toBe(422);
  });

  it("正确解答通过一次；重复使用、动作不符、计算量不足、篡改都拒绝", async () => {
    const { challenge, difficulty } = await issuePow(e, "login");
    const token = await solve(challenge, difficulty);
    await expect(verifyPow(e, token, "register")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });
    await verifyPow(e, token, "login");
    await expect(verifyPow(e, token, "login")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });

    const c2 = await issuePow(e, "login");
    await expect(verifyPow(e, await solveWrong(c2.challenge, c2.difficulty), "login")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });

    const c3 = await issuePow(e, "login");
    const forged = c3.challenge.replace("~16~", "~1~");
    await expect(verifyPow(e, await solve(forged, 1), "login")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });
  });

  it("过期题目拒绝", async () => {
    const past = Date.now() - 10 * 60 * 1000;
    const { challenge, difficulty } = await issuePow(e, "reset", past);
    await expect(verifyPow(e, await solve(challenge, difficulty), "reset")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });
  });

  it("Turnstile 已启用时，pow: 前缀的令牌走备用验证", async () => {
    const env2 = { ...e, TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET: "secret" } as Env;
    const { challenge, difficulty } = await issuePow(env2, "login");
    await verifyTurnstile(env2, `pow:${await solve(challenge, difficulty)}`, "login", "203.0.113.9");
    await expect(verifyTurnstile(env2, "pow:garbage", "login", "203.0.113.9")).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });
  });
});
