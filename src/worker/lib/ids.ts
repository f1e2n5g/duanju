import { randomBytes } from "./crypto";

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** 服务端生成的不透明 ID，例如 usr_k3m9...（16 字节随机，约 128 位） */
export function newId(prefix: string): string {
  const bytes = randomBytes(16);
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  for (const b of bytes.slice(0, 10)) out += ALPHABET[b >> 3];
  return `${prefix}_${out}`;
}

/** 恢复码：XXXX-XXXX-XXXX（大写、去掉易混字符） */
export function recoveryCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(12);
  const chars = [...bytes].map((b) => A[b & 31]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}`;
}
