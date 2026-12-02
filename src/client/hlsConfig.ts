import type Hls from "hls.js";
import type { HlsConfig } from "hls.js";

/**
 * 精简版 hls.js（含 AES-128 解密；不含 DRM、字幕、多音轨，本站未使用），体积约少四成。
 * 只下载一次；在建立播放会话的同时就开始下载，不必等会话返回后再串行加载。
 */
let hlsModule: Promise<typeof Hls> | null = null;
export function loadHls(): Promise<typeof Hls> {
  hlsModule ??= import("hls.js/light").then((m) => m.default as unknown as typeof Hls);
  return hlsModule;
}
/** iPhone / iPad（含 iPadOS 桌面模式）：系统播放器播放 HLS，浏览器不提供下载 */
export const isIOS = () =>
  typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

/**
 * 是否用 hls.js（MSE，视频地址是 blob:）。只有 iOS 用系统原生 HLS；
 * 安卓上的小米、UC、QQ 等浏览器即使声称支持原生 HLS 也不交给它们：
 * 原生播放时 <video> 的地址就是清单 URL，这些浏览器会据此提供“下载视频”。
 */
export const needsHlsJs = () => {
  if (typeof document === "undefined") return false;
  const native = document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";
  return !(native && isIOS());
};
export const nativeHlsAvailable = () => typeof document !== "undefined" && document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";

/**
 * 面向内地跨境线路的 hls.js 设置：高延迟、易丢包。
 * - 先用最低清晰度起播，首帧更快，再由 ABR 往上调；
 * - 缓冲更长，网络好时多攒一些，抖动时少卡顿；
 * - 超时与重试更宽松，单个分片偶发失败不直接报错。
 */
export function hlsConfig(extra: Partial<HlsConfig> = {}): Partial<HlsConfig> {
  const retry = { maxNumRetry: 6, retryDelayMs: 500, maxRetryDelayMs: 4000 };
  return {
    enableWorker: true,
    startLevel: 0,
    testBandwidth: false,
    abrEwmaDefaultEstimate: 800_000,
    abrBandWidthUpFactor: 0.6,
    maxBufferLength: 45,
    maxMaxBufferLength: 90,
    backBufferLength: 30,
    startFragPrefetch: true,
    manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 12_000, maxLoadTimeMs: 20_000, timeoutRetry: retry, errorRetry: { ...retry, maxNumRetry: 3 } } },
    playlistLoadPolicy: { default: { maxTimeToFirstByteMs: 12_000, maxLoadTimeMs: 20_000, timeoutRetry: retry, errorRetry: { ...retry, maxNumRetry: 3 } } },
    fragLoadPolicy: { default: { maxTimeToFirstByteMs: 15_000, maxLoadTimeMs: 60_000, timeoutRetry: retry, errorRetry: retry } },
    keyLoadPolicy: { default: { maxTimeToFirstByteMs: 12_000, maxLoadTimeMs: 20_000, timeoutRetry: retry, errorRetry: { ...retry, maxNumRetry: 3 } } },
    ...extra,
  };
}

/**
 * 致命错误先自救：网络错误重新开始加载，解码错误尝试恢复媒体；多次仍失败才交给 onGiveUp。
 * 401/403（授权失效）不自救，直接交给 onGiveUp。
 */
export function attachRecovery(hls: Hls, HlsCtor: typeof Hls, onGiveUp: (data: { type: string; response?: { code?: number } }) => void) {
  let networkTries = 0;
  let mediaTries = 0;
  hls.on(HlsCtor.Events.FRAG_LOADED, () => {
    networkTries = 0;
  });
  hls.on(HlsCtor.Events.ERROR, (_e, data) => {
    if (!data.fatal) return;
    const status = (data.response as { code?: number } | undefined)?.code;
    if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && status !== 401 && status !== 403 && status !== 404 && networkTries < 3) {
      networkTries++;
      setTimeout(() => hls.startLoad(), 1000 * networkTries);
      return;
    }
    if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && mediaTries < 2) {
      mediaTries++;
      if (mediaTries === 2) hls.swapAudioCodec();
      hls.recoverMediaError();
      return;
    }
    onGiveUp(data as { type: string; response?: { code?: number } });
    hls.destroy();
  });
}

/** iPhone 上会把 <video> 接管到自家播放器的浏览器（取清单不带网页 Cookie），需用带令牌的清单地址 */
export const takeoverPlayer = () => typeof navigator !== "undefined" && isIOS() && /Quark|UCBrowser|\bUCWEB|MQQBrowser|baiduboxapp|SogouMobileBrowser|\bHeyTapBrowser|MiuiBrowser/i.test(navigator.userAgent);
/** 原生播放时用的清单地址 */
export const nativeSrc = (d: { manifest_path: string; manifest_url_tokenized?: string }) => (takeoverPlayer() && d.manifest_url_tokenized ? d.manifest_url_tokenized : d.manifest_path);
