import type { Env } from "../env";
import type { SiteSettings } from "../services/settings";

/**
 * 第三方登录（OAuth 2.0 授权码流程）。
 * - 授权码只在服务端换取令牌，令牌用完即丢，不保存
 * - state 一次性、10 分钟有效，且与浏览器 Cookie 绑定（防登录 CSRF）
 * - 支持 PKCE 的平台一律使用 S256
 * - 只读取“唯一 ID + 昵称”；邮箱只在平台明确标记“已验证”时才使用
 */
export const OAUTH_PROVIDERS = ["google", "line", "discord"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export interface OAuthProfile {
  id: string;
  name: string;
  /** 仅在平台确认该邮箱已验证时提供 */
  verifiedEmail: string | null;
}

interface ProviderDef {
  label: string;
  /** 新账号登录名前缀（例如 g_k3m9x2ab） */
  loginPrefix: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  pkce: boolean;
  /** 换取令牌时客户端认证方式：basic = HTTP Basic；body = 放在表单里 */
  tokenAuth: "basic" | "body";
  extraParams?: Record<string, string>;
  profile: (accessToken: string) => Promise<OAuthProfile>;
}

const TIMEOUT_MS = 8000;

async function getJson(url: string, accessToken: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new OAuthError("profile_failed", `profile ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export const PROVIDERS: Record<OAuthProvider, ProviderDef> = {
  google: {
    label: "Google",
    loginPrefix: "g",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scope: "openid email profile",
    pkce: true,
    tokenAuth: "body",
    extraParams: { prompt: "select_account" },
    async profile(t) {
      const j = await getJson("https://openidconnect.googleapis.com/v1/userinfo", t);
      return { id: str(j.sub), name: str(j.name), verifiedEmail: j.email_verified === true && typeof j.email === "string" ? j.email : null };
    },
  },
  line: {
    label: "LINE",
    loginPrefix: "line",
    authorizeUrl: "https://access.line.me/oauth2/v2.1/authorize",
    tokenUrl: "https://api.line.me/oauth2/v2.1/token",
    scope: "profile",
    pkce: true,
    tokenAuth: "body",
    async profile(t) {
      const j = await getJson("https://api.line.me/v2/profile", t);
      return { id: str(j.userId), name: str(j.displayName), verifiedEmail: null };
    },
  },
  discord: {
    label: "Discord",
    loginPrefix: "dc",
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    scope: "identify email",
    pkce: false,
    tokenAuth: "body",
    async profile(t) {
      const j = await getJson("https://discord.com/api/users/@me", t);
      return { id: str(j.id), name: str(j.global_name) || str(j.username), verifiedEmail: j.verified === true && typeof j.email === "string" ? j.email : null };
    },
  },
};

export class OAuthError extends Error {
  constructor(
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export function isProvider(p: string): p is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(p);
}

function credentials(env: Env, p: OAuthProvider): { id: string; secret: string } | null {
  const k = p.toUpperCase() as Uppercase<OAuthProvider>;
  const id = (env as unknown as Record<string, string | undefined>)[`OAUTH_${k}_CLIENT_ID`];
  const secret = (env as unknown as Record<string, string | undefined>)[`OAUTH_${k}_CLIENT_SECRET`];
  return id && secret ? { id, secret } : null;
}

export function providerConfigured(env: Env, p: OAuthProvider): boolean {
  return credentials(env, p) !== null;
}

/** 前台可用的登录方式：后台开关打开 且 已配置密钥 */
export function enabledProviders(env: Env, s: SiteSettings): OAuthProvider[] {
  return OAUTH_PROVIDERS.filter((p) => s[`auth.login_${p}`] === true && providerConfigured(env, p));
}

/**
 * 第三方账号能否直接注册新会员：开关打开，且注册方式不是「仅限邀请（后台逐个邀请）」。
 * 站主 2026-11-21 决定：邀请码 / 邀请链接注册模式下也允许第三方账号直接注册（不需要邀请码）。
 */
export function oauthSignupAllowed(s: SiteSettings): boolean {
  return s["auth.oauth_signup"] === true && ["open", "email_verified", "invite_code", "invite_link"].includes(s["site.registration_mode"]);
}

export function redirectUri(env: Env, p: OAuthProvider): string {
  return `${env.PUBLIC_SITE_ORIGIN}/api/v1/auth/oauth/${p}/callback`;
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let s = "";
  for (const b of d) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function authorizeUrl(env: Env, p: OAuthProvider, state: string, verifier: string): Promise<string> {
  const def = PROVIDERS[p];
  const cred = credentials(env, p);
  if (!cred) throw new OAuthError("not_configured");
  const u = new URL(def.authorizeUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cred.id);
  u.searchParams.set("redirect_uri", redirectUri(env, p));
  u.searchParams.set("scope", def.scope);
  u.searchParams.set("state", state);
  if (def.pkce) {
    u.searchParams.set("code_challenge", await pkceChallenge(verifier));
    u.searchParams.set("code_challenge_method", "S256");
  }
  for (const [k, v] of Object.entries(def.extraParams ?? {})) u.searchParams.set(k, v);
  return u.toString();
}

/** 授权码 → 访问令牌 → 用户资料（令牌不落库） */
export async function exchangeAndFetchProfile(env: Env, p: OAuthProvider, code: string, verifier: string): Promise<OAuthProfile> {
  const def = PROVIDERS[p];
  const cred = credentials(env, p);
  if (!cred) throw new OAuthError("not_configured");
  const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri(env, p) });
  if (def.pkce) form.set("code_verifier", verifier);
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (def.tokenAuth === "basic") {
    headers.Authorization = `Basic ${btoa(`${encodeURIComponent(cred.id)}:${encodeURIComponent(cred.secret)}`)}`;
    form.set("client_id", cred.id);
  } else {
    form.set("client_id", cred.id);
    form.set("client_secret", cred.secret);
  }
  const res = await fetch(def.tokenUrl, { method: "POST", headers, body: form.toString(), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new OAuthError("token_failed", `token ${res.status}`);
  const tok = (await res.json()) as { access_token?: unknown };
  if (typeof tok.access_token !== "string" || !tok.access_token) throw new OAuthError("token_failed", "no access_token");
  const profile = await def.profile(tok.access_token);
  if (!profile.id || profile.id.length > 128) throw new OAuthError("profile_failed", "no id");
  return profile;
}
