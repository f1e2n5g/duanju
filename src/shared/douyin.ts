/**
 * 抖音链接解析：会员可以直接粘贴抖音 App「分享 → 复制链接」的整段文字，
 * 只取出其中第一个抖音官方网域的 https 链接，去掉查询参数（追踪参数）后保存。
 * 不接受任何其他网域，避免个人页被拿来放钓鱼链接。服务端不会去请求这个网址。
 */
const HOSTS = ["v.douyin.com", "www.douyin.com", "douyin.com", "www.iesdouyin.com", "iesdouyin.com"];

export type DouyinKind = "profile" | "video";

export function parseDouyinUrl(text: string, kind: DouyinKind): string | null {
  if (typeof text !== "string" || text.length > 2000) return null;
  const re = /https?:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9\-._~/%]*)?(?:\?[^\s]*)?/g;
  for (const m of text.matchAll(re)) {
    let u: URL;
    try {
      u = new URL(m[0]);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    if (!HOSTS.includes(host)) continue;
    const path = u.pathname.replace(/\/{2,}/g, "/");
    if (!/^\/[A-Za-z0-9\-._~/]*$/.test(path)) return null;
    let ok = false;
    if (host === "v.douyin.com") ok = /^\/[A-Za-z0-9_-]{4,20}\/?$/.test(path); // 短链（分享链接）
    else if (kind === "profile") ok = /^\/(user\/[A-Za-z0-9_-]{6,100}|share\/user\/[A-Za-z0-9_-]{4,100})\/?$/.test(path);
    else ok = /^\/(video\/\d{6,30}|share\/video\/\d{6,30})\/?$/.test(path);
    if (!ok) return null;
    const out = `https://${host}${path}`;
    return out.length <= 200 ? out : null;
  }
  return null;
}

/**
 * 小红书主页链接：同样可粘贴 App「分享主页 → 复制链接」的整段文字。
 * 只接受 www.xiaohongshu.com/user/profile/<id> 与 xhslink.com 分享短链，去掉查询参数。
 */
const XHS_HOSTS = ["www.xiaohongshu.com", "xiaohongshu.com", "xhslink.com", "www.xhslink.com"];
export function parseXiaohongshuUrl(text: string): string | null {
  if (typeof text !== "string" || text.length > 2000) return null;
  const re = /https?:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9\-._~/%]*)?(?:\?[^\s]*)?/g;
  for (const m of text.matchAll(re)) {
    let u: URL;
    try {
      u = new URL(m[0]);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    if (!XHS_HOSTS.includes(host)) continue;
    const path = u.pathname.replace(/\/{2,}/g, "/");
    const ok = host.endsWith("xhslink.com")
      ? /^\/(?:[a-z]\/)?[A-Za-z0-9_-]{4,20}\/?$/.test(path)
      : /^\/user\/profile\/[A-Za-z0-9]{8,40}\/?$/.test(path);
    if (!ok) return null;
    const out = `https://${host}${path}`;
    return out.length <= 200 ? out : null;
  }
  return null;
}

export type SocialPlatform = "douyin" | "xiaohongshu";
export const SOCIAL_PLATFORMS: SocialPlatform[] = ["douyin", "xiaohongshu"];
export const SOCIAL_LABEL: Record<SocialPlatform, string> = { douyin: "抖音", xiaohongshu: "小红书" };
export function parseSocialProfileUrl(platform: SocialPlatform, text: string): string | null {
  return platform === "douyin" ? parseDouyinUrl(text, "profile") : parseXiaohongshuUrl(text);
}

/** 抖音号 / 昵称（可选，仅用于展示与人工核对） */
export function cleanHandle(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
}
