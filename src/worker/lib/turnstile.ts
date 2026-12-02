import type { Env } from "../env";
import { AppError } from "./http";
import { verifyPow } from "./pow";
import { ipPrefix, rateLimit } from "./rate-limit";
import { MINUTE } from "./time";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

interface SiteverifyResult {
  success: boolean;
  action?: string;
  hostname?: string;
  "error-codes"?: string[];
}

function splitNonEmpty(raw?: string): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 仅当 Site Key 與 Secret 同时配置时返回公开 Site Key；
 * 在本地/测试环境两者都未配置时返回 null。
 */
export function turnstilePublicSiteKey(env: Env): string | null {
  const key = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  const secret = env.TURNSTILE_SECRET?.trim() ?? "";
  if (!key || !secret) return null;
  return key;
}

export function turnstileConfigured(env: Env): boolean {
  return turnstilePublicSiteKey(env) !== null;
}

function allowedHostnames(env: Env): Set<string> {
  const explicit = splitNonEmpty(env.TURNSTILE_HOSTNAMES).map((h) => h.toLowerCase());
  if (explicit.length > 0) return new Set(explicit);
  try {
    return new Set([new URL(env.PUBLIC_SITE_ORIGIN).hostname.toLowerCase()]);
  } catch {
    return new Set();
  }
}

/**
 * 校验 Cloudflare Turnstile 一次性 token。
 * - 若站点密钥与私钥均未配置（local/test），直接放行。
 * - 若只配置了一半（半配置错误），fail-closed 拒绝。
 * - 严格校验 success、action 与 hostname，任何网络或解析异常一律拒绝。
 */
export async function verifyTurnstile(
  env: Env,
  token: string | undefined,
  expectedAction: string,
  remoteIp?: string
): Promise<void> {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  const secret = env.TURNSTILE_SECRET?.trim() ?? "";
  if (!siteKey && !secret) return;
  if (!siteKey || !secret) throw new AppError("CAPTCHA_REQUIRED");

  const trimmed = token?.trim() ?? "";
  if (!trimmed) throw new AppError("CAPTCHA_REQUIRED");

  // 备用验证（Turnstile 在该设备/网络失败时）：工作量证明；同一网段额度更严，防止脚本绕开 Turnstile 批量尝试
  if (trimmed.startsWith("pow:")) {
    await rateLimit(env.DB, `pow:${expectedAction}:ip:${ipPrefix(remoteIp)}`, 30, 15 * MINUTE);
    await verifyPow(env, trimmed.slice(4), expectedAction);
    return;
  }

  const form = new URLSearchParams({ secret, response: trimmed });
  if (remoteIp && remoteIp !== "unknown") form.set("remoteip", remoteIp);

  let data: SiteverifyResult;
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!res.ok) throw new AppError("CAPTCHA_REQUIRED");
    data = (await res.json()) as SiteverifyResult;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError("CAPTCHA_REQUIRED");
  }

  if (!data?.success) throw new AppError("CAPTCHA_REQUIRED");
  if (data.action !== expectedAction) throw new AppError("CAPTCHA_REQUIRED");

  const host = typeof data.hostname === "string" ? data.hostname.toLowerCase() : "";
  if (!host || !allowedHostnames(env).has(host)) throw new AppError("CAPTCHA_REQUIRED");
}
