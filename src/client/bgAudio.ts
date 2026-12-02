/**
 * 息屏 / 切到后台时尽量继续播放（站主 2026-11-30：红米 + 迅雷内置浏览器息屏会停）。
 * - 应用内置浏览器（Android WebView，如迅雷、微信、QQ）在息屏时常由系统把 <audio> 暂停：
 *   不是用户按的暂停，就立刻再 play() 一次；若当下被拦，回到前台时自动接着播。
 * - 用户自己按暂停（页面按钮、锁屏 / 耳机按键）先调用 markUserPause()，不会被续播。
 */
const guarded = new WeakSet<HTMLAudioElement>();
const userPaused = new WeakMap<HTMLAudioElement, number>();

export function markUserPause(a: HTMLAudioElement | null | undefined) {
  if (a) userPaused.set(a, Date.now());
}

export function keepPlayingInBackground(a: HTMLAudioElement) {
  if (guarded.has(a)) return;
  guarded.add(a);
  let resume = false;
  a.addEventListener("play", () => { resume = false; userPaused.delete(a); });
  a.addEventListener("pause", () => {
    if (a.ended || !a.src) return;
    if (Date.now() - (userPaused.get(a) ?? 0) < 1500) return;
    if (document.visibilityState !== "hidden") return;
    // 系统在后台把播放停掉了：马上再试一次，不行就等回到前台
    resume = true;
    setTimeout(() => { if (a.paused && resume) a.play().then(() => { resume = false; }).catch(() => undefined); }, 250);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && resume && a.paused && a.src) {
      a.play().then(() => { resume = false; }).catch(() => undefined);
    }
  });
}

/** 应用内置浏览器（息屏常被系统暂停）：给出提示，建议用系统浏览器 / Chrome 打开 */
export function inAppBrowser(): boolean {
  const ua = navigator.userAgent;
  return /; wv\)|Thunder|XunLei|xl_android|MicroMessenger|QQ\/|Weibo|DingTalk|Aweme|Kwai/i.test(ua);
}

export const IN_APP_HINT = "当前在应用内置浏览器中，息屏后可能被系统暂停；想锁屏继续听，请用手机自带浏览器或 Chrome 打开本站";
