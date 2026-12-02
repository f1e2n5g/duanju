import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AppBindings, Env } from "../env";
import { hmacSha256, randomBytes, timingSafeEqualStr } from "../lib/crypto";
import { AppError } from "../lib/http";
import { providerStatuses } from "../providers/registry";

export const MEDIA_TOKEN_TTL_MS = 60_000; // playback.media_token_ttl_seconds（15–60）
export const TOKEN_REFRESH_MS = 30_000; // playback.token_refresh_seconds（令牌 60 秒，30 秒续签仍留 30 秒余量）
export const MAX_SESSIONS_PER_USER = 2; // playback.max_sessions_per_user

/** 全站播放保护策略（P0 默认值；阶段 E 改为版本化设置） */
export const GLOBAL_PLAYBACK_POLICY = {
  version: 1,
  enhanced_protection_enabled: false,
  unsupported_client_policy: "block" as "block" | "allow_lower",
  visible_watermark_enabled: true,
  watermark_interval_seconds: 30,
  screen_capture_restriction_requested: true,
};

export interface EffectiveProtection {
  policy_version: number;
  mode: "basic_access" | "drm";
  drm_required: boolean;
  drm_configured: boolean;
  drm_asset_ready: boolean;
  drm_session_enforced: boolean;
  screen_capture_restriction: "not_guaranteed_on_web";
  visible_watermark_enabled: boolean;
  watermark_label: string;
  watermark_interval_seconds: number;
  source_download_allowed: false;
  offline_license_allowed: false;
  fallback_used: boolean;
}

/**
 * 两级策略解析（规格 05 §4.3）：剧集 inherit/on/off 只覆盖增强开关。
 * drm_required=true 时绝不降级为普通 HLS；DRM 未接入则拒绝（PROTECTION_UNAVAILABLE）。
 */
export function resolveProtection(env: Env, seriesOverride: string | null, drmAssetReady: boolean): EffectiveProtection {
  const g = GLOBAL_PLAYBACK_POLICY;
  const enhanced = seriesOverride === "on" ? true : seriesOverride === "off" ? false : g.enhanced_protection_enabled;
  const drmConfigured = providerStatuses(env).find((p) => p.service === "playback_protection")?.configuration_status === "configured";
  const drmRequired = enhanced && g.unsupported_client_policy === "block";
  const base = {
    policy_version: g.version,
    drm_required: drmRequired,
    drm_configured: drmConfigured,
    drm_asset_ready: drmAssetReady,
    drm_session_enforced: false,
    screen_capture_restriction: "not_guaranteed_on_web" as const,
    visible_watermark_enabled: g.visible_watermark_enabled,
    watermark_label: watermarkCode(),
    watermark_interval_seconds: g.watermark_interval_seconds,
    source_download_allowed: false as const,
    offline_license_allowed: false as const,
  };
  if (!enhanced) return { ...base, mode: "basic_access", fallback_used: false };
  if (drmRequired) {
    // P0 尚无 DRM 适配器：即使配置与资产就绪也无法真实执行，必须拒绝而不是降级
    throw new AppError("PROTECTION_UNAVAILABLE");
  }
  return { ...base, mode: "basic_access", fallback_used: true };
}

function watermarkCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "WK-" + [...randomBytes(4)].map((b) => A[b & 31]).join("");
}

// ── 播放 Cookie：Path 限定到会话目录，60 秒有效，HMAC 绑定会话与不可变媒体版本 ──
function cookieName(env: Env) {
  return env.PUBLIC_SITE_ORIGIN.startsWith("https://") ? "__Secure-wkkw_pb" : "wkkw_pb";
}

export async function issuePlaybackCookie(c: Context<AppBindings>, sessionId: string, mediaVersionId: string, expiresAt: number): Promise<string> {
  const payload = `${sessionId}.${mediaVersionId}.${expiresAt}.k1`;
  const sig = await hmacSha256(c.env.PLAYBACK_SIGNING_KEY_CURRENT, payload);
  const secure = c.env.PUBLIC_SITE_ORIGIN.startsWith("https://");
  setCookie(c, cookieName(c.env), `${payload}.${sig}`, {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: `/media/sessions/${sessionId}/`,
    maxAge: Math.floor(MEDIA_TOKEN_TTL_MS / 1000),
  });
  return `${payload}.${sig}`;
}

/** 每次媒体字节请求都校验：签名、会话 ID 与路径一致、未过期。返回绑定的媒体版本。 */
export async function verifyPlaybackCookie(c: Context<AppBindings>, sessionId: string): Promise<string> {
  // 夸克、UC 等在 iPhone 上会把 <video> 接管到自家播放器，取清单时不带网页 Cookie：允许同一个签名令牌改放在网址参数 pt
  const raw = getCookie(c, cookieName(c.env)) ?? c.req.query("pt");
  if (!raw) throw new AppError("AUTH_REQUIRED");
  const parts = raw.split(".");
  if (parts.length !== 5) throw new AppError("AUTH_REQUIRED");
  const [sid, mvid, exp, kid, sig] = parts as [string, string, string, string, string];
  if (sid !== sessionId) throw new AppError("AUTH_REQUIRED");
  const expMs = Number(exp);
  if (!Number.isFinite(expMs)) throw new AppError("AUTH_REQUIRED");
  const payload = `${sid}.${mvid}.${exp}.${kid}`;
  const keys = kid === "k1" ? [c.env.PLAYBACK_SIGNING_KEY_CURRENT, c.env.PLAYBACK_SIGNING_KEY_PREVIOUS].filter(Boolean) as string[] : [];
  let signed = false;
  for (const k of keys) if (timingSafeEqualStr(await hmacSha256(k, payload), sig)) signed = true;
  if (!signed) throw new AppError("AUTH_REQUIRED");
  const now = Date.now();
  if (expMs > now) return mvid;
  // 系统播放器（夸克、UC、部分安卓 WebView 及原生 HLS）只带开播时拿到的 Cookie，之后续签下发的新 Cookie 它收不到，
  // 1 分钟后分片全部 401，长视频看一半就断。签名有效、但 Cookie 已过期时，改查会话本身：
  // 页面仍在按时续签（未撤销、会话有效期未过）就放行；下架 / 撤权 / 关闭页面后续签停止，最迟 60 秒内同样拒绝。
  if (now - expMs > PLAYBACK_COOKIE_GRACE_MS) throw new AppError("AUTH_REQUIRED", { reason: "expired" });
  const s = await c.env.DB.prepare(`SELECT 1 AS ok FROM playback_sessions WHERE id = ?1 AND media_version_id = ?2 AND revoked_at IS NULL AND current_expires_at > ?3`)
    .bind(sid, mvid, now)
    .first<{ ok: number }>();
  if (!s) throw new AppError("AUTH_REQUIRED", { reason: "expired" });
  return mvid;
}

/** 过期 Cookie 最长可凭“会话仍在续签”继续使用多久（覆盖最长单集 + 暂停） */
export const PLAYBACK_COOKIE_GRACE_MS = 6 * 60 * 60_000;
