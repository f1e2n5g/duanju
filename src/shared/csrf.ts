/**
 * 写请求的同源判断（CSRF 防护）。
 *
 * 首选浏览器自带的 Origin / Sec-Fetch-Site。部分 App 内置浏览器（如 iOS 微信）会由 App 代发网页请求，
 * 这两个头可能缺失或为 "null"，因此再接受两种同样无法被他站伪造的证明：
 *   1. 自定义请求头 X-WKKW-Request：跨站请求带自定义头必须先过 CORS 预检，本站不放行任何跨站来源；
 *   2. Referer 以本站地址开头：浏览器不允许他站页面伪造 Referer。
 * Origin 明确是别的站点时一律拒绝，不看后两项。
 */
export const CSRF_HEADER = "X-WKKW-Request";

export function isSameOriginWrite(headers: Headers, siteOrigin: string): boolean {
  const origin = headers.get("Origin");
  if (origin && origin !== "null") return origin === siteOrigin;
  if (headers.get(CSRF_HEADER) === "1") return true;
  if (headers.get("Sec-Fetch-Site") === "same-origin") return true;
  const referer = headers.get("Referer");
  return !!referer && (referer === siteOrigin || referer.startsWith(`${siteOrigin}/`));
}
