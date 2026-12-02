import { z } from "zod";
import type { Env } from "../env";
import { codeEmail, sendEmail } from "../providers/email";
import { AppError } from "../lib/http";
import { sha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { MINUTE, nowMs } from "../lib/time";

export type EmailCodePurpose = "register" | "reset" | "bind" | "oauth";

export const EMAIL_CODE_TTL = 10 * MINUTE;
export const emailSchema = z.string().trim().toLowerCase().max(254).email("邮箱格式不正确");
export const emailCodeSchema = z.string().trim().regex(/^\d{6}$/, "请输入 6 位验证码");

export const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "maildrop.cc",
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.org",
  "guerrillamail.net",
  "guerrillamail.biz",
  "guerrillamail.de",
  "sharklasers.com",
  "grr.la",
  "10minutemail.com",
  "10minutemail.net",
  "tempmail.com",
  "temp-mail.org",
  "temp-mail.io",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
  "throwawaymail.com",
  "trashmail.com",
  "trashmail.net",
  "dispostable.com",
  "getnada.com",
  "mohmal.com",
  "mailnesia.com",
  "mintemail.com",
  "mytemp.email",
  "fakeinbox.com",
  "emailondeck.com",
  "burnermail.io",
  "tempmailo.com",
  "mailcatch.com",
]);

export const RESERVED_TEST_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.com",
  "invalid",
  "localhost",
  "localdomain",
]);

export const RESERVED_TEST_TLDS = [".example", ".test", ".invalid", ".localhost", ".local", ".internal"];

function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
}

function matchesDomainOrSubdomain(domain: string, list: Set<string>): boolean {
  if (!domain) return false;
  if (list.has(domain)) return true;
  for (const blocked of list) {
    if (domain.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

export function isBlockedEmailDomain(email: string, appEnv?: string): boolean {
  const domain = emailDomain(email);
  if (!domain) return true;
  if (matchesDomainOrSubdomain(domain, DISPOSABLE_EMAIL_DOMAINS)) return true;
  if (appEnv === "staging" || appEnv === "production") {
    if (matchesDomainOrSubdomain(domain, RESERVED_TEST_DOMAINS)) return true;
    if (RESERVED_TEST_TLDS.some((tld) => domain.endsWith(tld))) return true;
  }
  return false;
}

export function assertAllowedEmailDomain(email: string, appEnv?: string): void {
  if (isBlockedEmailDomain(email, appEnv)) {
    throw new AppError("VALIDATION_FAILED", [
      { path: "email", message: "暂不支持使用临时或测试邮箱，请使用常用邮箱", code: "email_domain_blocked" },
    ]);
  }
}

/** 生成并发送 6 位验证码；bind 用途必须带 userId（验证码只对发起的账号有效） */
export async function issueEmailCode(env: Env, email: string, purpose: EmailCodePurpose, userId: string | null = null): Promise<void> {
  const db = env.DB;
  const now = nowMs();
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900000));
  const id = newId("emc");
  await db
    .prepare(`INSERT INTO email_codes (id, email, purpose, user_id, code_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
    .bind(id, email, purpose, userId, await sha256Hex(`${email}:${code}`), now + EMAIL_CODE_TTL, now)
    .run();
  const m = codeEmail(code, purpose);
  let messageId: string;
  try {
    messageId = await sendEmail(env, email, m.subject, m.text, m.html);
  } catch (e) {
    // 记录失败原因供后台寄信统计；记录失败不影响原错误返回
    const reason = e instanceof AppError ? e.code : "UNKNOWN";
    await db.prepare(`UPDATE email_codes SET send_error = ?2 WHERE id = ?1`).bind(id, reason).run().catch(() => {});
    throw e;
  }
  await db.prepare(`UPDATE email_codes SET provider_message_id = ?2 WHERE id = ?1`).bind(id, messageId).run();
}

/** 校验验证码（最多 5 次尝试），返回可在同一批次中消费的语句 */
export async function checkEmailCode(db: D1Database, email: string, purpose: EmailCodePurpose, code: string, userId: string | null = null): Promise<D1PreparedStatement> {
  const now = nowMs();
  const row = await db
    .prepare(
      `UPDATE email_codes SET attempts = attempts + 1
       WHERE id = (SELECT id FROM email_codes WHERE email = ?1 AND purpose = ?2 AND user_id IS ?4 AND consumed_at IS NULL AND expires_at > ?3 ORDER BY created_at DESC LIMIT 1)
         AND attempts < 5
       RETURNING id, code_hash`,
    )
    .bind(email, purpose, now, userId)
    .first<{ id: string; code_hash: string }>();
  if (!row || row.code_hash !== (await sha256Hex(`${email}:${code}`))) throw new AppError("VALIDATION_FAILED", [{ path: "code", message: "验证码不正确或已过期", code: "bad_code" }]);
  return db.prepare(`UPDATE email_codes SET consumed_at = ?2 WHERE id = ?1 AND consumed_at IS NULL`).bind(row.id, now);
}
