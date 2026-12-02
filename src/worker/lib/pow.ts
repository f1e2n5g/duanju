import type { Env } from "../env";
import { AppError } from "./http";

/**
 * 备用人机验证：工作量证明（Proof of Work）。
 * Cloudflare Turnstile 在部分内地网络/浏览器上加载或通过失败时，前端改做这道题：
 * 找到 nonce，使 SHA-256(`${payload}.${sig}.${nonce}`) 前 difficulty 个比特为 0。
 * 正常手机约 1–3 秒；脚本批量请求则要为每次登录/发码付出同样的计算量，并且每题只能用一次。
 * 题目由服务器用 HMAC 签名（无需存储），过期 5 分钟；用过的题目记入 D1 表 pow_redemptions。
 */
export const POW_DIFFICULTY = 16;
const POW_TTL_MS = 5 * 60 * 1000;
const ACTIONS = new Set(["login", "register", "reset"]);

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(env: Env, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(`pow-v1:${env.SESSION_SIGNING_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

function leadingZeroBits(bytes: Uint8Array): number {
  let n = 0;
  for (const b of bytes) {
    if (b === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

export function isPowAction(a: string): boolean {
  return ACTIONS.has(a);
}

export async function issuePow(env: Env, action: string, now = Date.now()): Promise<{ challenge: string; difficulty: number; expires_at: number }> {
  const rnd = new Uint8Array(12);
  crypto.getRandomValues(rnd);
  const exp = now + POW_TTL_MS;
  const payload = `${action}~${exp}~${POW_DIFFICULTY}~${b64url(rnd)}`;
  return { challenge: `${payload}.${await hmac(env, payload)}`, difficulty: POW_DIFFICULTY, expires_at: exp };
}

/** token 形如 `${payload}.${sig}.${nonce}`（前端提交时带 "pow:" 前缀，由 verifyTurnstile 去掉） */
export async function verifyPow(env: Env, token: string, expectedAction: string, now = Date.now()): Promise<void> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AppError("CAPTCHA_REQUIRED");
  const [payload, sig, nonce] = parts as [string, string, string];
  if (!/^[0-9]{1,12}$/.test(nonce) || payload.length > 120) throw new AppError("CAPTCHA_REQUIRED");
  const [action, expRaw, diffRaw, rnd] = payload.split("~");
  const exp = Number(expRaw);
  const diff = Number(diffRaw);
  if (action !== expectedAction || !rnd || !Number.isFinite(exp) || exp < now || diff < POW_DIFFICULTY) throw new AppError("CAPTCHA_REQUIRED");
  if ((await hmac(env, payload)) !== sig) throw new AppError("CAPTCHA_REQUIRED");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${payload}.${sig}.${nonce}`)));
  if (leadingZeroBits(digest) < diff) throw new AppError("CAPTCHA_REQUIRED");
  // 一题一用
  const res = await env.DB.prepare(`INSERT INTO pow_redemptions (id, expires_at) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING`).bind(rnd, exp).run();
  if (!res.meta.changes) throw new AppError("CAPTCHA_REQUIRED");
  if (Math.random() < 0.05) await env.DB.prepare(`DELETE FROM pow_redemptions WHERE expires_at < ?1`).bind(now).run();
}
