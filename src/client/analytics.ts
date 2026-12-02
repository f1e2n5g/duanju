import { useEffect } from "react";
import { useLocation } from "react-router";

/**
 * 第三方统计与广告：后台「统计与广告」填入的 ID 由服务端写进 <meta name="wkkw-analytics">。
 * - Google Analytics / 百度统计 / Microsoft Clarity：全站加载；百度统计在单页切换时手动补报浏览（GA、Clarity 自动处理）。
 * - Clarity 录屏一律遮住输入框内容（打字、密码、私信草稿都不会被录到）。
 * - AdSense：只在公开浏览页面加载并显示；进入聊天、我的、后台等页面时隐藏已插入的广告。
 */

interface Config {
  ga4?: string;
  tongji?: string;
  clarity?: string;
  adsense?: string;
}

type Fn = ((...args: unknown[]) => void) & { q?: unknown[] };
declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
    _hmt?: unknown[];
    clarity?: Fn;
  }
}

/** 可以出现广告的公开页面 */
const AD_PAGES = /^\/(?:$|series(?:\/[^/]+)?$|watch\/[^/]+$|novels(?:\/[^/]+(?:\/read\/[^/]+)?)?$|podcasts(?:\/(?!new$)[^/]+)?$|discover$|community(?:\/p\/[^/]+)?$|posts\/[^/]+$|polls(?:\/[^/]+)?$|weekly(?:\/[^/]+)?$|u\/[^/]+$)/;

function readConfig(): Config {
  try {
    const raw = document.querySelector('meta[name="wkkw-analytics"]')?.getAttribute("content");
    return raw ? (JSON.parse(raw) as Config) : {};
  } catch {
    return {};
  }
}

function addScript(src: string, attrs: Record<string, string> = {}) {
  const s = document.createElement("script");
  s.async = true;
  s.src = src;
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  document.head.appendChild(s);
}

const cfg = typeof document !== "undefined" ? readConfig() : {};
let booted = false;
let adsLoaded = false;

function boot() {
  if (booted) return;
  booted = true;
  if (cfg.ga4 && /^G-[A-Z0-9]+$/.test(cfg.ga4)) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      window.dataLayer!.push(arguments);
    };
    window.gtag("js", new Date());
    // 单页切换由 GA「加强型评估」按浏览历史自动计算，这里不再手动上报
    window.gtag("config", cfg.ga4);
    addScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(cfg.ga4)}`);
  }
  if (cfg.tongji && /^[a-f0-9]{32}$/.test(cfg.tongji)) {
    window._hmt = window._hmt || [];
    // 关闭自动首页统计，由路由切换统一上报
    window._hmt.push(["_setAutoPageview", false]);
    addScript(`https://hm.baidu.com/hm.js?${cfg.tongji}`);
  }
  if (cfg.clarity && /^[a-z0-9]+$/.test(cfg.clarity)) {
    const c: Fn = function clarity() {
      // eslint-disable-next-line prefer-rest-params
      (c.q = c.q || []).push(arguments);
    };
    window.clarity = window.clarity || c;
    addScript(`https://www.clarity.ms/tag/${encodeURIComponent(cfg.clarity)}`);
  }
}

function syncAds(path: string) {
  const ok = AD_PAGES.test(path);
  document.documentElement.classList.toggle("no-ads", !ok);
  if (ok && !adsLoaded && cfg.adsense && /^ca-pub-\d+$/.test(cfg.adsense)) {
    adsLoaded = true;
    addScript(`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(cfg.adsense)}`, { crossorigin: "anonymous" });
  }
}

/** 放在路由内：每次切换页面上报一次浏览，并按页面决定是否显示广告 */
export function AnalyticsTracker() {
  const { pathname, search } = useLocation();
  useEffect(() => {
    boot();
    syncAds(pathname);
    const page = pathname + search;
    if (cfg.tongji && window._hmt) window._hmt.push(["_trackPageview", page]);
  }, [pathname, search]);
  return null;
}
