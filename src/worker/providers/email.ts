import type { Env } from "../env";
import { AppError } from "../lib/http";

/**
 * 邮件适配器：主通道 Cloudflare Email Service（Workers send_email 绑定），备援通道 Resend（HTTP API）。
 * - 主通道启用条件：wrangler 配置 `"send_email": [{ "name": "EMAIL" }]`，且 EMAIL_FROM 为已接入的自有域名地址。
 * - 备援启用条件：secret RESEND_API_KEY（仅发信权限）+ 发件域名已在 Resend 验证。
 * - 主通道额度用完或服务异常时改走 Resend；收件地址被拒等不重试。
 * - Resend 发出的 messageId 带 "resend:" 前缀，便于统计各通道用量。
 * 两个通道都未配置时返回 SERVICE_NOT_CONFIGURED，不伪造发送成功。
 */
export interface SendEmailBinding {
  send(message: { to: string; from: string | { email: string; name: string }; subject: string; text?: string; html?: string }): Promise<{ messageId: string }>;
}

const SENDER_NAME = "武凯凯武主群";
const RESEND_PREFIX = "resend:";
/** 主通道报额度用完后，本实例在这段时间内直接走备援，省一次必然失败的调用 */
const PRIMARY_COOLDOWN_MS = 10 * 60 * 1000;
let primaryExhaustedUntil = 0;

function hasFrom(env: Env): boolean {
  return !!env.EMAIL_FROM && /@/.test(env.EMAIL_FROM);
}
function primaryConfigured(env: Env): boolean {
  return !!env.EMAIL && hasFrom(env);
}
export function resendConfigured(env: Env): boolean {
  return !!env.RESEND_API_KEY && hasFrom(env);
}
export function emailConfigured(env: Env): boolean {
  return primaryConfigured(env) || resendConfigured(env);
}

/** 测试用：重置主通道冷却状态 */
export function _resetEmailState() {
  primaryExhaustedUntil = 0;
}

export async function sendEmail(env: Env, to: string, subject: string, text: string, html: string): Promise<string> {
  if (!emailConfigured(env)) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "email" });
  const canFallback = resendConfigured(env);
  if (primaryConfigured(env) && !(canFallback && Date.now() < primaryExhaustedUntil)) {
    try {
      const r = await env.EMAIL!.send({ to, from: { email: env.EMAIL_FROM!, name: SENDER_NAME }, subject, text, html });
      return r.messageId;
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      console.error(JSON.stringify({ level: "error", provider: "cloudflare_email", code }));
      // 收件地址问题：换通道也没用
      if (code === "E_RECIPIENT_SUPPRESSED" || code === "E_VALIDATION_ERROR") throw new AppError("VALIDATION_FAILED", { reason: "email_rejected" });
      const quota = code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED";
      if (!canFallback) {
        // 发信额度用完（不是用户操作太频繁）：如实提示，避免用户反复点击
        if (quota) throw new AppError("EMAIL_QUOTA_EXCEEDED", { reason: "email_quota", provider_code: code });
        throw new AppError("PROVIDER_UNAVAILABLE", { service: "email" });
      }
      if (code === "E_DAILY_LIMIT_EXCEEDED") primaryExhaustedUntil = Date.now() + PRIMARY_COOLDOWN_MS;
    }
  }
  return RESEND_PREFIX + (await sendViaResend(env, to, subject, text, html));
}

async function sendViaResend(env: Env, to: string, subject: string, text: string, html: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: `${SENDER_NAME} <${env.EMAIL_FROM}>`, to: [to], subject, text, html }),
    });
  } catch {
    console.error(JSON.stringify({ level: "error", provider: "resend", code: "network" }));
    throw new AppError("PROVIDER_UNAVAILABLE", { service: "email" });
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string; name?: string };
  if (res.ok && body.id) return body.id;
  const code = body.name ?? String(res.status);
  console.error(JSON.stringify({ level: "error", provider: "resend", status: res.status, code }));
  if (res.status === 429 && /quota/.test(code)) throw new AppError("EMAIL_QUOTA_EXCEEDED", { reason: "email_quota", provider_code: code });
  if (res.status === 422 && /validation|invalid/.test(code) && !/from|domain/.test(code)) throw new AppError("VALIDATION_FAILED", { reason: "email_rejected" });
  throw new AppError("PROVIDER_UNAVAILABLE", { service: "email" });
}

const WRAP = (inner: string) => `<div style="font-family:system-ui,'PingFang SC','Microsoft YaHei',sans-serif;max-width:480px;margin:auto;padding:24px;color:#20272c">
<h2 style="margin:0 0 12px">武凯凯武主群</h2>${inner}</div>`;

export function codeEmail(code: string, purpose: "register" | "reset" | "bind" | "oauth") {
  const what = purpose === "register" ? "注册验证码" : purpose === "reset" ? "重设密码验证码" : purpose === "oauth" ? "邮箱验证码" : "绑定邮箱验证码";
  const text = `你的武凯凯武主群${what}是：${code}\n10 分钟内有效。若非本人操作，请忽略此邮件。`;
  const html = `<div style="font-family:system-ui,'PingFang SC','Microsoft YaHei',sans-serif;max-width:480px;margin:auto;padding:24px;color:#20272c">
<h2 style="margin:0 0 12px">武凯凯武主群</h2><p>你的${what}是：</p>
<p style="font-size:32px;letter-spacing:8px;font-weight:700;margin:16px 0;color:#176c58">${code}</p>
<p style="color:#5e6a72">10 分钟内有效。若非本人操作，请忽略此邮件。</p></div>`;
  return { subject: `【武凯凯武主群】${what} ${code}`, text, html };
}

/** 账号邮箱被更换时通知旧邮箱（不含新邮箱完整地址） */
export function emailChangedNotice(loginName: string, newEmailMasked: string) {
  const text = `你的武凯凯武主群账号 ${loginName} 的绑定邮箱已更换为 ${newEmailMasked}。
若非本人操作，请立即登录修改密码，或联系站点管理员。`;
  const html = WRAP(`<p>你的账号 <b>${loginName}</b> 的绑定邮箱已更换为 <b>${newEmailMasked}</b>。</p>
<p style="color:#5e6a72">若非本人操作，请立即登录修改密码，或联系站点管理员。</p>`);
  return { subject: "【武凯凯武主群】账号绑定邮箱已更换", text, html };
}

/** 账号密码被修改时通知绑定邮箱 */
export function passwordChangedNotice(loginName: string) {
  const text = `你的武凯凯武主群账号 ${loginName} 的密码刚刚被修改，其他设备上的登录已全部退出。
若非本人操作，请立即用「找回密码」重设密码，或联系站点管理员。`;
  const html = WRAP(`<p>你的账号 <b>${loginName}</b> 的密码刚刚被修改，其他设备上的登录已全部退出。</p>
<p style="color:#5e6a72">若非本人操作，请立即用「找回密码」重设密码，或联系站点管理员。</p>`);
  return { subject: "【武凯凯武主群】账号密码已修改", text, html };
}

/** 后台通知站长：给收件人的简短提醒（标题 + 若干行 + 后台链接） */
export function adminNotice(title: string, lines: string[], link: string) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
  const text = `${title}\n\n${lines.join("\n")}\n\n${link}`;
  const html = WRAP(`<p><b>${esc(title)}</b></p>${lines.map((l) => `<p style="margin:4px 0">${esc(l)}</p>`).join("")}<p style="margin-top:16px"><a href="${esc(link)}">前往后台处理</a></p>`);
  return { subject: `【武凯凯武主群】${title}`, text, html };
}

export function maskEmail(email: string): string {
  const [name = "", domain = ""] = email.split("@");
  const keep = name.length <= 2 ? name.slice(0, 1) : name.slice(0, 2);
  return `${keep}${"*".repeat(Math.max(1, Math.min(6, name.length - keep.length)))}@${domain}`;
}
