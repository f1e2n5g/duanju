import { useSyncExternalStore } from "react";
import { api } from "./api";
import { keepPlayingInBackground, markUserPause } from "./bgAudio";

/**
 * 全站共用的播客播放器（站主 2026-11-29：离开播客页仍可继续播放，底部显示迷你播放条）。
 * 只有一个 <audio>，挂在 document 上，路由切换不会中断。
 */
export interface PodcastTrack { id: string; title: string; author: string; cover_url: string | null; audio_url: string; duration_ms: number | null }
/** 播放模式（仿网易云）：列表顺序（按发布时间连播）、列表随机、单曲循环 */
export type PodcastMode = "order" | "shuffle" | "one";
export const MODE_LABEL: Record<PodcastMode, string> = { order: "列表顺序", shuffle: "随机播放", one: "单曲循环" };
const MODE_KEY = "pc-mode";
const readMode = (): PodcastMode => { try { const v = localStorage.getItem(MODE_KEY); return v === "shuffle" || v === "one" ? v : "order"; } catch { return "order"; } };
export interface PodcastState {
  track: PodcastTrack | null; playing: boolean; waiting: boolean; mode: PodcastMode;
  t: number; dur: number; buf: number; speed: number; err: string; dismissed: boolean;
}

let state: PodcastState = { track: null, playing: false, waiting: false, mode: readMode(), t: 0, dur: 0, buf: 0, speed: 1, err: "", dismissed: false };
const subs = new Set<() => void>();
const set = (p: Partial<PodcastState>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
const counted = new Set<string>();
let el: HTMLAudioElement | null = null;
const posKey = (id: string) => `pc-pos:${id}`;

function audio(): HTMLAudioElement {
  if (el) return el;
  el = document.createElement("audio");
  el.preload = "metadata";
  el.setAttribute("controlsList", "nodownload");
  el.style.display = "none";
  el.loop = state.mode === "one";
  document.body.appendChild(el);
  keepPlayingInBackground(el);
  el.addEventListener("loadedmetadata", () => {
    const a = el!;
    if (Number.isFinite(a.duration)) set({ dur: a.duration });
    const saved = state.track ? Number(localStorage.getItem(posKey(state.track.id)) ?? 0) : 0;
    if (saved > 5 && saved < a.duration - 10) a.currentTime = saved;
  });
  el.addEventListener("timeupdate", () => {
    const a = el!;
    set({ t: a.currentTime, buf: a.buffered.length ? a.buffered.end(a.buffered.length - 1) : state.buf });
    if (state.track && Math.floor(a.currentTime) % 5 === 0) localStorage.setItem(posKey(state.track.id), String(Math.floor(a.currentTime)));
  });
  el.addEventListener("ended", () => {
    set({ playing: false });
    if (state.track) localStorage.removeItem(posKey(state.track.id));
    void playNext(false);
  });
  el.addEventListener("play", () => set({ playing: true, err: "" }));
  el.addEventListener("pause", () => set({ playing: false }));
  el.addEventListener("waiting", () => set({ waiting: true }));
  el.addEventListener("playing", () => set({ waiting: false }));
  el.addEventListener("error", () => { if (state.track) set({ err: "音频加载失败，请刷新页面重试", playing: false }); });
  return el;
}

function mediaSession(tr: PodcastTrack) {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({ title: tr.title, artist: tr.author, album: "武凯凯武 · 播客", artwork: tr.cover_url ? [{ src: tr.cover_url, sizes: "512x512" }] : [] });
  const h: [MediaSessionAction, MediaSessionActionHandler][] = [
    ["play", () => podcast.toggle()], ["pause", () => podcast.toggle()],
    ["nexttrack", () => void playNext(true)],
    ["seekbackward", () => podcast.skip(-15)], ["seekforward", () => podcast.skip(30)],
    ["seekto", (d) => { if (d.seekTime != null) podcast.seek(d.seekTime); }],
  ];
  for (const [k, f] of h) { try { ms.setActionHandler(k, f); } catch { /* 部分浏览器不支持 */ } }
}

interface NextTrack extends Omit<PodcastTrack, "author"> { author: { name: string } }

/** 播完 / 点「下一首」：按模式向服务器要下一期，在同一个 <audio> 上换源接着播（后台也能连播） */
async function playNext(manual: boolean) {
  const cur = state.track;
  if (!cur) return;
  const a = audio();
  if (state.mode === "one" && !manual) { a.currentTime = 0; void a.play().catch(() => undefined); return; }
  try {
    const r = await api<NextTrack | null>("GET", `/podcasts/${cur.id}/next?mode=${state.mode === "shuffle" ? "shuffle" : "order"}`);
    const n = r.data;
    if (!n || n.id === cur.id || state.track?.id !== cur.id) return;
    const tr: PodcastTrack = { id: n.id, title: n.title, author: n.author.name, cover_url: n.cover_url, audio_url: n.audio_url, duration_ms: n.duration_ms };
    localStorage.removeItem(posKey(tr.id));
    podcast.load(tr);
    podcast.toggle();
  } catch { /* 拿不到下一期就停在这里 */ }
}

export const podcast = {
  /** 进入详情页时登记节目；同一期不会打断正在播放的音频 */
  load(tr: PodcastTrack) {
    if (state.track?.id === tr.id) { set({ track: tr, dismissed: false }); return; }
    const a = audio();
    a.pause();
    a.src = tr.audio_url;
    a.playbackRate = state.speed;
    set({ track: tr, playing: false, waiting: false, t: Number(localStorage.getItem(posKey(tr.id)) ?? 0), dur: (tr.duration_ms ?? 0) / 1000, buf: 0, err: "", dismissed: false });
    mediaSession(tr);
  },
  toggle() {
    const a = audio();
    if (!state.track) return;
    if (a.paused) {
      void a.play().catch(() => set({ err: "浏览器阻止了播放，请再点一次" }));
      if (!counted.has(state.track.id)) { counted.add(state.track.id); api("POST", `/podcasts/${state.track.id}/play`).catch(() => undefined); }
    } else { markUserPause(a); a.pause(); }
  },
  next() { void playNext(true); },
  setMode(m: PodcastMode) {
    try { localStorage.setItem(MODE_KEY, m); } catch { /* 无痕模式 */ }
    if (el) el.loop = m === "one";
    set({ mode: m });
  },
  skip(s: number) { const a = audio(); a.currentTime = Math.min(Math.max(0, a.currentTime + s), a.duration || state.dur); set({ t: a.currentTime }); },
  seek(v: number) { const a = audio(); a.currentTime = v; set({ t: v }); },
  setSpeed(v: number) { audio().playbackRate = v; set({ speed: v }); },
  /** 关闭迷你播放条：停止播放 */
  close() { markUserPause(el); el?.pause(); set({ dismissed: true }); },
};

export function usePodcast(): PodcastState {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state, () => state);
}

export const clock = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};
