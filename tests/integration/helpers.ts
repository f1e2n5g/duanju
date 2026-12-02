import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { generateTotp } from "../../src/worker/auth/totp";
import { randomToken, sha256Hex } from "../../src/worker/lib/crypto";
import { newId } from "../../src/worker/lib/ids";

export const ORIGIN = "http://localhost";
export const db = () => (env as unknown as { DB: D1Database }).DB;

let clock = Date.UTC(2026, 10, 19, 2, 0, 0);
/** 推进虚拟时钟（TOTP 防重放需要跨时间步） */
export function advance(ms: number) {
  clock += ms;
  vi.setSystemTime(clock);
}
export function startClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
}

/** 带 Cookie 的最小客户端 */
export class Client {
  jar = new Map<string, string>();
  totpSecret: string | null = null;
  recoveryCodes: string[] = [];

  get cookie() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  set cookie(v: string) {
    if (!v) this.jar.clear();
  }

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { Origin: ORIGIN, ...headers };
    if (this.jar.size && !h.Cookie) h.Cookie = this.cookie;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body instanceof Uint8Array) {
      payload = body;
      h["Content-Type"] ??= "application/octet-stream";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h["Content-Type"] = "application/json";
    }
    const res = await SELF.fetch(`${ORIGIN}${path}`, { method, headers: h, body: payload });
    for (const set of res.headers.getSetCookie()) {
      const m = set.match(/^([^=]+)=([^;]*)/);
      if (m) {
        if (m[2]) this.jar.set(m[1]!, m[2]);
        else this.jar.delete(m[1]!);
      }
    }
    this.lastSetCookies = res.headers.getSetCookie();
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, headers: res.headers, text };
  }
  lastSetCookies: string[] = [];
  put = (p: string, b: unknown, h?: Record<string, string>) => this.req("PUT", p, b, h);
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}, h?: Record<string, string>) => this.req("POST", p, b, h);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);
  del = (p: string) => this.req("DELETE", p);

  code() {
    advance(31_000);
    return generateTotp(this.totpSecret!, Date.now());
  }

  async enrollMfa(password: string) {
    const e = await this.post("/api/v1/auth/mfa/enrollment", { password });
    if (e.status !== 201) throw new Error(`enroll failed ${e.status} ${JSON.stringify(e.json)}`);
    this.totpSecret = e.json.data.secret;
    const c = await this.post("/api/v1/auth/mfa/confirm", { enrollment_id: e.json.data.enrollment_id, code: this.code() });
    if (c.status !== 200) throw new Error(`confirm failed ${c.status} ${JSON.stringify(c.json)}`);
    this.recoveryCodes = c.json.data.recovery_codes;
    return c;
  }

  async login(login_name: string, password: string) {
    this.cookie = "";
    const r = await this.post("/api/v1/auth/sessions", { login_name, password });
    if (r.status !== 201) return r;
    if (r.json.data.next_step === "mfa_verify") {
      const v = await this.post("/api/v1/auth/mfa/verify", { challenge_id: r.json.data.challenge_id, code: this.code() });
      if (v.status !== 200) throw new Error(`mfa verify failed ${JSON.stringify(v.json)}`);
    }
    return r;
  }

  async reauth(password: string) {
    // 已绑定验证器的账号（站主 / 超管）重新验证需要验证码（D-026）
    return this.post("/api/v1/auth/reauth", this.totpSecret ? { password, code: this.code() } : { password });
  }
}

/** 模拟 scripts/bootstrap-owner：直接写入一次性初始化邀请（15 分钟） */
export async function createBootstrapToken(ttlMs = 15 * 60_000) {
  const token = randomToken();
  await db()
    .prepare(
      `INSERT INTO staff_invitations (id, token_hash, kind, note, role_key, scope_mode, invited_by, expires_at, created_at)
       VALUES (?1, ?2, 'owner_bootstrap', '测试初始化', 'owner', 'all', NULL, ?3, ?4)`,
    )
    .bind(newId("inv"), await sha256Hex(token), Date.now() + ttlMs, Date.now())
    .run();
  return token;
}

export const PASSWORD = "horse2battery";

export async function makeOwner(login = "owner1") {
  const c = new Client();
  const token = await createBootstrapToken();
  const r = await c.post("/api/v1/auth/owner-bootstrap/accept", { token, login_name: login, password: PASSWORD, display_name: "站主" });
  if (r.status !== 201) throw new Error(`bootstrap failed ${JSON.stringify(r.json)}`);
  // 站主必须绑定二次验证才能进入后台（D-026）
  await c.enrollMfa(PASSWORD);
  return c;
}

export async function inviteStaff(by: Client, role: { role_key: string; scope_mode: "all" | "series"; series_ids?: string[] }, login: string) {
  const inv = await by.post("/api/v1/admin/staff/invitations", { role: { series_ids: [], ...role } }, { "Idempotency-Key": `inv-${login}-${Date.now()}` });
  if (inv.status !== 201) throw new Error(`invite failed ${inv.status} ${JSON.stringify(inv.json)}`);
  const token = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
  const c = new Client();
  const a = await c.post("/api/v1/auth/invitations/accept", { token, login_name: login, password: PASSWORD, display_name: login });
  if (a.status !== 201) throw new Error(`accept failed ${JSON.stringify(a.json)}`);
  if (role.role_key === "owner" || role.role_key === "superadmin") await c.enrollMfa(PASSWORD);
  return c;
}

export async function membershipOf(login: string) {
  return db()
    .prepare(`SELECT sm.id, sm.version FROM staff_memberships sm JOIN users u ON u.id = sm.user_id WHERE u.login_name = ?1`)
    .bind(login)
    .first<{ id: string; version: number }>();
}
