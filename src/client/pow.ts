import { api } from "./api";

/**
 * 备用人机验证（服务端见 src/worker/lib/pow.ts）：取题 → 找 nonce 使
 * SHA-256(`${challenge}.${nonce}`) 前 difficulty 比特为 0 → 返回可直接放进 turnstile_token 的 "pow:..." 字符串。
 */
const enc = new TextEncoder();

function zeroBits(b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    const v = b[i]!;
    if (v === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(v) - 24;
  }
  return n;
}

export async function solvePow(action: string, signal?: { cancelled: boolean }): Promise<string> {
  const r = await api<{ challenge: string; difficulty: number }>("GET", `/auth/pow-challenges?action=${encodeURIComponent(action)}`);
  const { challenge, difficulty } = r.data;
  const BATCH = 256;
  for (let base = 0; base < 50_000_000; base += BATCH) {
    if (signal?.cancelled) throw new Error("cancelled");
    const jobs: Promise<ArrayBuffer>[] = [];
    for (let i = 0; i < BATCH; i++) jobs.push(crypto.subtle.digest("SHA-256", enc.encode(`${challenge}.${base + i}`)));
    const out = await Promise.all(jobs);
    for (let i = 0; i < BATCH; i++) {
      if (zeroBits(new Uint8Array(out[i]!)) >= difficulty) return `pow:${challenge}.${base + i}`;
    }
  }
  throw new Error("pow_exhausted");
}
