import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { CSRF_HEADER } from "./api";

/**
 * 即时在线人数（站主 2026-11-21）
 * - 页面回报：页面可见时每 60 秒一次；正在播放时由播放会话续签代替（不重复写入）
 * - 正在观看人数：播放会话建立 / 续签时伺服器顺带返回，存在这里给画面用
 */

const PING_MS = 60_000;
let playingUntil = 0;
/** 播放会话刚建立或续签：接下来 45 秒不必另外回报在线 */
export function markPlaying() {
  playingUntil = Date.now() + 45_000;
}

function pageOf(path: string) {
  if (path === "/") return "home";
  const first = path.split("/")[1] ?? "";
  return ({ watch: "watch", series: "series", novels: "novels", discover: "discover", posts: "discover", submit: "discover", community: "community", following: "following", me: "me", settings: "me", notifications: "me", rewards: "rewards" } as Record<string, string>)[first] ?? "other";
}

export function usePresence() {
  const loc = useLocation();
  const page = pageOf(loc.pathname);
  useEffect(() => {
    let last = 0;
    const ping = (force = false) => {
      if (document.visibilityState !== "visible") return;
      if (!force && Date.now() < playingUntil) return;
      if (!force && Date.now() - last < PING_MS - 5_000) return;
      last = Date.now();
      void fetch("/api/v1/presence", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", [CSRF_HEADER]: "1" }, body: JSON.stringify({ page }) }).catch(() => undefined);
    };
    // 换页立即回报一次（页面类型变了）；正在播放则跳过
    const first = setTimeout(() => ping(Date.now() >= playingUntil), 1500);
    const t = setInterval(() => ping(), PING_MS);
    const vis = () => document.visibilityState === "visible" && ping();
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearTimeout(first);
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [page]);
}

// ── 正在观看人数 ──────────────────────────────────────────────
export interface LiveCounts { content: number; series: number }
type Entry = { series: number; contents: Record<string, number>; at: number };
const bySeries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

export function setLive(seriesId: string | null | undefined, contentId: string, c: LiveCounts | null | undefined) {
  if (!seriesId || !c) return;
  const prev = bySeries.get(seriesId);
  bySeries.set(seriesId, { series: c.series, contents: { ...prev?.contents, [contentId]: c.content }, at: Date.now() });
  emit();
}

export function setSeriesLive(seriesId: string, watching: number, contents: Record<string, number>) {
  bySeries.set(seriesId, { series: watching, contents, at: Date.now() });
  emit();
}

/** 超过 2 分钟没更新的数字不显示（避免停在旧数字） */
export function useLiveSeries(seriesId: string | null | undefined): Entry | null {
  return useSyncExternalStore(subscribe, () => {
    const e = seriesId ? bySeries.get(seriesId) : undefined;
    return e && Date.now() - e.at < 120_000 ? e : null;
  });
}

export function liveText(n: number) {
  return n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万人正在看` : `${n} 人正在看`;
}
