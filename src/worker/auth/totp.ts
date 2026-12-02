import * as OTPAuth from "otpauth";

const PERIOD = 30;

export function newTotpSecret(): string {
  return new OTPAuth.Secret({ size: 20 }).base32;
}

export function totpUri(secretBase32: string, label: string): string {
  return new OTPAuth.TOTP({
    issuer: "武凯凯武主群",
    label,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
    algorithm: "SHA1",
    digits: 6,
    period: PERIOD,
  }).toString();
}

/**
 * 校验 TOTP，返回命中的时间步；lastUsedStep 用于拒绝重放（同一步或更早的码不能再次使用）。
 */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastUsedStep: number | null): number | null {
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secretBase32), algorithm: "SHA1", digits: 6, period: PERIOD });
  const delta = totp.validate({ token: code, timestamp: nowMs, window: 1 });
  if (delta == null) return null;
  const step = Math.floor(nowMs / 1000 / PERIOD) + delta;
  if (lastUsedStep != null && step <= lastUsedStep) return null;
  return step;
}

/** 测试与工具用：按给定时间生成验证码 */
export function generateTotp(secretBase32: string, nowMs: number): string {
  return new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secretBase32), algorithm: "SHA1", digits: 6, period: PERIOD }).generate({ timestamp: nowMs });
}
