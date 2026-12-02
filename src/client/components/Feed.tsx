import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, ApiError, CSRF_HEADER, errorText } from "../api";
import { useSession } from "../session";
import { extraLabel } from "../labels";
import { ContentReportButton } from "./ReportSheet";
import { CommentsSheet } from "./Comments";
import { Sticker } from "./Art";
import { BottomSheet } from "./Sheet";
import { liveText, markPlaying, setLive, useLiveSeries, type LiveCounts } from "../live";
import { attachRecovery, hlsConfig, loadHls, nativeHlsAvailable, nativeSrc, needsHlsJs } from "../hlsConfig";
import { ExpandableText } from "./ExpandableText";
import { TipRailButton } from "./Tip";
import { DanmakuLayer, DanmakuSheet, registerDanmakuVideo, useDanmakuConfig, useDanmakuCount } from "./Danmaku";
import { FAN_WARNING_LABEL, episodeRangeText } from "../../shared/fanwork";
const ShareToChatSheet = lazy(() => import("../chat/ChatPages").then((m) => ({ default: m.ShareToChatSheet })));

export interface FeedItem {
  kind?: "episode" | "extra" | "fan_work" | "discussion";
  published_at?: string | number | null;
  discussionImage?: string;
  extra_type?: string | null;
  author?: string;
  author_identity_id?: string;
  /** 联合投稿的合作者 */
  co_author?: string | null;
  co_author_identity_id?: string | null;
  /** 二创在抖音的同一支影片 */
  external_url?: string | null;
  /** 二创资料：素材出处集数、剧透到第几集、警告标签 */
  source_episodes?: number[] | null;
  spoiler_upto?: number | null;
  warning_tags?: string[] | null;
  featured?: boolean;
  episode_id: string | null;
  content_id: string;
  episode_no: number;
  title: string;
  synopsis: string;
  access_mode: string;
  duration_ms: number;
  width: number;
  height: number;
  series_id: string;
  series_slug: string;
  series_title: string;
  update_status: string;
  planned_episode_count: number | null;
  series_published_count: number;
  like_count: number;
  comment_count: number;
  liked: boolean;
  following: boolean;
  follower_count: number;
  views?: number;
  shares?: number;
}

interface Session {
  playback_session_id: string;
  delivery: { manifest_path: string; manifest_url_tokenized?: string; refresh_after_ms: number };
  effective_protection: { visible_watermark_enabled: boolean; watermark_label: string; watermark_interval_seconds: number };
  live?: LiveCounts | null;
}

const ERR: Record<string, string> = {
  AUTH_REQUIRED: "登录后观看",
  ENTITLEMENT_REQUIRED: "需要会员权益",
  RESOURCE_NOT_FOUND: "本集已下架",
  MEDIA_NOT_READY: "视频处理中",
  PROTECTION_UNAVAILABLE: "当前环境不满足播放保护要求",
  NETWORK_ERROR: "网络不稳定，请重试",
};

let soundUnlocked = false;
let lastUnmuteAt = 0;
// 浏览器规定：用户点过页面之前不能有声自动播放。打开网站时先静音自动播放，
// 用户第一次点击页面任意位置就自动打开声音（之后滑到的每一集都直接有声）。
const unmuteListeners = new Set<() => void>();
if (typeof document !== "undefined") {
  const unlock = () => {
    if (soundUnlocked) return;
    soundUnlocked = true;
    lastUnmuteAt = Date.now();
    unmuteListeners.forEach((f) => f());
  };
  for (const ev of ["pointerup", "touchend", "click", "keydown"]) document.addEventListener(ev, unlock, { capture: true });
}

/** 平铺观看识别码：极淡的斜向重复文字，裁切画面一角也无法完整去除 */
function tileFor(code: string) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='260' height='160'><text x='20' y='100' transform='rotate(-22 130 80)' fill='white' fill-opacity='0.07' font-family='monospace' font-size='15' letter-spacing='3'>wkkw ${code}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const PULL_TRIGGER = 60;

function fmtCount(n: number) {
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n);
}

/** 正片显示“第 N 集”，官方花絮类显示“花絮 / 预告 / 幕后” */
function epLabel(it: FeedItem) {
  return it.kind === "extra" ? extraLabel(it.extra_type) : `第 ${it.episode_no} 集`;
}

/** 封面图（转码时生成）；没有封面时图片加载失败会被隐藏 */
export const posterOf = (it: Pick<FeedItem, "content_id">) => `/api/v1/contents/${it.content_id}/poster`;
const hideImg = (e: React.SyntheticEvent<HTMLImageElement>) => { e.currentTarget.style.display = "none"; };

/** 集标题与剧名相同时不再重复显示 */
function epLine(it: FeedItem) {
  const t = it.title?.trim();
  return t && t !== it.series_title.trim() ? `${epLabel(it)} · ${t}` : epLabel(it);
}

/** latest：本作品已上架的最大集数（中间有下架集时，“更新至第 N 集”仍按最新一集显示） */
function totalText(it: FeedItem, latest?: number) {
  if (it.series_published_count === 0) return "幕后花絮";
  if (it.update_status === "completed" && it.planned_episode_count) return `全 ${it.planned_episode_count} 集`;
  return `更新至第 ${Math.max(latest ?? 0, it.series_published_count)} 集`;
}

/** 正片（没有 kind 的旧数据也算正片） */
export const isEpisode = (x: Pick<FeedItem, "kind">) => !x.kind || x.kind === "episode";

/**
 * 续播：本机每 5 秒记一次位置（游客也能续播）；登录用户另有服务器进度（跨设备）。
 * 只在“看过 5 秒以上、离结尾还有 15 秒以上”时续播，看完的从头开始。
 */
const POS_KEY = (id: string) => `wkkw-pos:${id}`;
const LAST_EP_KEY = "wkkw-last-ep";
function readPos(id: string): { s: number; t: number } | null {
  try { const v = JSON.parse(localStorage.getItem(POS_KEY(id)) ?? "null"); return v && typeof v.s === "number" ? v : null; } catch { return null; }
}
function savePos(id: string, s: number) { try { localStorage.setItem(POS_KEY(id), JSON.stringify({ s: Math.floor(s), t: Date.now() })); } catch { /* 隐私模式 */ } }
function clearPos(id: string) { try { localStorage.removeItem(POS_KEY(id)); } catch { /* 隐私模式 */ } }
function readLastEp(): { series_id: string; episode_id: string } | null {
  try { return JSON.parse(localStorage.getItem(LAST_EP_KEY) ?? "null"); } catch { return null; }
}
export function resumePoint(item: Pick<FeedItem, "content_id" | "duration_ms">, server?: { ms: number; t: number }) {
  const local = readPos(item.content_id);
  const pick = local && (!server || local.t >= server.t) ? local.s : server ? server.ms / 1000 : 0;
  const dur = (item.duration_ms ?? 0) / 1000;
  return pick > 5 && (!dur || pick < dur - 15) ? pick : null;
}
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

const PLAY = <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

/** 弹幕按钮：显示条数；关掉弹幕时按钮变暗 */
function DanmakuRailButton({ contentId, onOpen }: { contentId: string; onOpen: () => void }) {
  const cfg = useDanmakuConfig();
  const n = useDanmakuCount(contentId);
  return (
    <button className={`rail-btn dm-rail${cfg.on ? " on" : ""}`} onClick={onOpen} aria-label="弹幕">
      <Sticker name="act-danmaku" className="dm-sticker" />
      {!cfg.on && <i className="dm-off-badge" aria-hidden="true">关</i>}
      <span>{n ? fmtCount(n) : "弹幕"}</span>
    </button>
  );
}

/** 本剧此刻正在观看的人数（含自己；播放会话每 30 秒续签时更新） */
function LivePill({ seriesId }: { seriesId: string }) {
  const live = useLiveSeries(seriesId);
  if (!live || live.series < 1) return null;
  return <span className="live-pill" title="最近 1 分钟内正在观看本剧的人数（含你自己）"><i aria-hidden="true" />{liveText(live.series)}</span>;
}

/** 单个全屏片段：仅在激活时建立播放会话；离开即撤销会话 */
function Slide({ item, onFrame, active, fullscreen, resume, onEnded, onNeedLogin }: { item: FeedItem; onFrame: (video: HTMLVideoElement, id: string) => void; active: boolean; fullscreen: boolean; resume?: { ms: number; t: number }; onEnded: () => void; onNeedLogin: (msg: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const sampledFrame = useRef(false);
  const resumeAt = useRef<number | null>(null);
  const lastSave = useRef(0);
  const [resumed, setResumed] = useState<number | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [progress, setProgress] = useState(0);
  const [buffering, setBuffering] = useState(true);
  const [wm, setWm] = useState({ top: 20, left: 10 });
  const [retry, setRetry] = useState(0);
  const { me } = useSession();
  const seq = useRef(0);

  // 激活：建立会话
  useEffect(() => {
    if (!active) {
      setSession(null);
      return;
    }
    let cancelled = false;
    setError(null);
    setBuffering(true);
    const native = !needsHlsJs();
    if (!native) void loadHls().catch(() => undefined); // 与建立会话并行下载播放器
    api<Session>("POST", "/playback/sessions", { content_id: item.content_id, requested_quality: "auto", client_capabilities: { native_hls: native, supported_key_systems: [], device_class: matchMedia("(max-width: 767px)").matches ? "mobile_web" : "desktop_web" } })
      .then((r) => {
        if (cancelled) return;
        markPlaying();
        setLive(item.kind === "fan_work" ? null : item.series_id, item.content_id, r.data.live);
        setSession(r.data);
      })
      .catch((e) => !cancelled && setError(e instanceof ApiError ? ERR[e.code] ?? e.message : "暂时无法播放"));
    return () => {
      cancelled = true;
    };
  }, [active, item.content_id, retry]);

  // 绑定播放源
  useEffect(() => {
    const v = video.current;
    if (!v || !session) return;
    resumeAt.current = resumePoint(item, resume);
    let hls: { destroy: () => void } | null = null;
    let cancelled = false;
    // 默认有声自动播放；浏览器不允许时改为静音自动播放（不停在暂停状态），用户第一次点页面即开声音
    const play = async () => {
      v.muted = false;
      setMuted(false);
      try {
        await v.play();
        soundUnlocked = true;
        setBlocked(false);
      } catch {
        v.muted = true;
        setMuted(true);
        try {
          await v.play();
          setBlocked(false);
        } catch {
          setPaused(true);
          setBlocked(true);
        }
      }
    };
    if (!needsHlsJs()) {
      v.src = nativeSrc(session.delivery);
      void play();
    } else {
      void loadHls().then((Hls) => {
        if (cancelled) return;
        if (!Hls.isSupported()) {
          // 极少数不支持 MSE 的旧浏览器：退回原生播放，否则无法观看
          if (nativeHlsAvailable()) {
            v.src = nativeSrc(session.delivery);
            void play();
          } else setError("当前浏览器不支持播放，请换用系统浏览器");
          return;
        }
        const h = new Hls(hlsConfig());
        hls = h;
        h.on(Hls.Events.MANIFEST_PARSED, () => void play());
        attachRecovery(h, Hls, (d) => {
          const status = d.response?.code;
          setError(status === 401 || status === 403 ? "播放授权已失效，请重试" : d.type === Hls.ErrorTypes.NETWORK_ERROR ? "网络不稳定，请重试" : "暂时无法播放，请重试");
        });
        h.loadSource(session.delivery.manifest_path);
        h.attachMedia(v);
      });
    }
    return () => {
      cancelled = true;
      hls?.destroy();
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [session]);

  // 第一次点击页面时，给正在静音播放的这一集打开声音
  useEffect(() => {
    if (!active) return;
    const f = () => {
      const v = video.current;
      if (!v || !v.muted) return;
      v.muted = false;
      setMuted(false);
      if (v.paused) void v.play().catch(() => { v.muted = true; setMuted(true); void v.play().catch(() => undefined); });
    };
    unmuteListeners.add(f);
    return () => {
      unmuteListeners.delete(f);
    };
  }, [active]);

  // 续签与离开时结束会话
  useEffect(() => {
    if (!session) return;
    const t = setInterval(() => {
      api<{ live?: LiveCounts | null }>("POST", `/playback/sessions/${session.playback_session_id}/refresh`).then((r) => {
        markPlaying();
        setLive(item.kind === "fan_work" ? null : item.series_id, item.content_id, r.data.live);
      }).catch((e) => {
        clearInterval(t);
        setError(e instanceof ApiError ? ERR[e.code] ?? "播放授权已失效" : "播放授权已失效");
        video.current?.pause();
      });
    }, session.delivery.refresh_after_ms);
    return () => {
      clearInterval(t);
      void api("DELETE", `/playback/sessions/${session.playback_session_id}`).catch(() => undefined);
    };
  }, [session]);

  // 进度（登录用户）
  useEffect(() => {
    const v = video.current;
    if (!v || !session || !me) return;
    const send = () => {
      if (v.currentTime <= 0) return;
      void fetch(`/api/v1/me/progress/${item.content_id}`, { method: "PUT", keepalive: true, credentials: "same-origin", headers: { "Content-Type": "application/json", [CSRF_HEADER]: "1" }, body: JSON.stringify({ playback_session_id: session.playback_session_id, sequence: ++seq.current, position_ms: Math.floor(v.currentTime * 1000) }) }).catch(() => undefined);
    };
    const t = setInterval(() => !v.paused && send(), 30_000); // 30 秒一次（人多时减少数据库写入）；暂停与离开时也会提交
    v.addEventListener("pause", send);
    return () => {
      clearInterval(t);
      v.removeEventListener("pause", send);
      send();
    };
  }, [session, me, item.content_id]);

  useEffect(() => {
    if (!session?.effective_protection.visible_watermark_enabled) return;
    const t = setInterval(() => setWm({ top: 10 + Math.random() * 55, left: 8 + Math.random() * 55 }), session.effective_protection.watermark_interval_seconds * 1000);
    return () => clearInterval(t);
  }, [session]);

  const toggle = () => {
    const v = video.current;
    if (!v || !session) return;
    soundUnlocked = true;
    setBlocked(false);
    // 这次点击刚好触发了“第一次点击开声音”：只开声音，不暂停
    if (Date.now() - lastUnmuteAt < 600) {
      if (v.paused) void v.play();
      return;
    }
    if (v.muted) {
      v.muted = false;
      setMuted(false);
      if (!v.paused) return;
    }
    if (v.paused) void v.play();
    else v.pause();
  };

  useEffect(() => {
    if (!active || !session) return;
    registerDanmakuVideo(item.content_id, video.current);
    return () => registerDanmakuVideo(item.content_id, null);
  }, [active, session, item.content_id]);

  // ── 左右滑动快进 / 快退：横向拖动画面，松手跳到新位置；键盘 ← → 每次 5 秒 ──
  const [seekUi, setSeekUi] = useState<{ to: number; delta: number; dur: number } | null>(null);
  const drag = useRef<{ x: number; y: number; id: number; from: number; on: boolean } | null>(null);
  const swallowClick = useRef(0);
  const seekHide = useRef(0);
  const flashSeek = (to: number, delta: number, dur: number) => {
    setSeekUi({ to, delta, dur });
    window.clearTimeout(seekHide.current);
    seekHide.current = window.setTimeout(() => setSeekUi(null), 700);
  };
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const onKeySeek = (e: Event) => {
      const d = (e as CustomEvent<number>).detail;
      if (!v.duration || !session) return;
      const to = Math.min(Math.max(0, v.currentTime + d), Math.max(0, v.duration - 0.5));
      v.currentTime = to;
      flashSeek(to, d, v.duration);
    };
    v.addEventListener("wkkw-seek", onKeySeek);
    return () => v.removeEventListener("wkkw-seek", onKeySeek);
  }, [session]);
  const onSeekDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const v = video.current;
    // 全屏时用播放器自带的进度条，不抢手势
    if (fullscreen || !active || !session || !v?.duration || e.button !== 0 || (e.target as HTMLElement).closest("button, a")) return;
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId, from: v.currentTime, on: false };
  };
  const onSeekMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const v = video.current;
    if (!d || d.id !== e.pointerId || !v?.duration) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.on) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { drag.current = null; return; } // 竖向：留给上下切换
      if (Math.abs(dx) < 16 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      d.on = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 已释放 */ }
    }
    // 整个画面宽度 = 90 秒（短片则为整片长度）
    const range = Math.min(v.duration, 90);
    const delta = (dx / Math.max(1, e.currentTarget.clientWidth)) * range;
    const to = Math.min(Math.max(0, d.from + delta), Math.max(0, v.duration - 0.5));
    window.clearTimeout(seekHide.current);
    setSeekUi({ to, delta: to - d.from, dur: v.duration });
  };
  const onSeekUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.on || d.id !== e.pointerId) return;
    const v = video.current;
    swallowClick.current = Date.now();
    if (v && seekUi) { v.currentTime = seekUi.to; flashSeek(seekUi.to, seekUi.delta, seekUi.dur); }
  };

  const vertical = item.height >= item.width;
  return (
    <div className="slide-media" onClick={() => { if (Date.now() - swallowClick.current < 400) return; if (!fullscreen) toggle(); }}
      onPointerDown={onSeekDown} onPointerMove={onSeekMove} onPointerUp={onSeekUp} onPointerCancel={() => { drag.current = null; setSeekUi(null); }}>
      <video
        ref={video}
        playsInline
        disablePictureInPicture
        controls={fullscreen}
        controlsList="nodownload noremoteplayback noplaybackrate"
        className={vertical && item.kind !== "fan_work" && !fullscreen ? "fit-cover" : "fit-contain"}
        poster={posterOf(item)}
        onPlay={() => setPaused(false)}
        onPause={(e) => { setPaused(true); if (e.currentTarget.currentTime > 0 && !e.currentTarget.ended) savePos(item.content_id, e.currentTarget.currentTime); }}
        onWaiting={() => setBuffering(true)}
        onPlaying={() => setBuffering(false)}
        onCanPlay={(e) => e.currentTarget.paused && setBuffering(false)}
        onLoadedMetadata={(e) => {
          const at = resumeAt.current;
          if (at == null) return;
          resumeAt.current = null;
          e.currentTarget.currentTime = at;
          setResumed(at);
          setTimeout(() => setResumed(null), 5000);
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          if (!sampledFrame.current && v.currentTime > 0.5 && v.videoWidth > v.videoHeight) {
            sampledFrame.current = true;
            onFrame(v, item.content_id);
          }
          setProgress(v.duration ? v.currentTime / v.duration : 0);
          if (Date.now() - lastSave.current > 5000 && v.currentTime > 0) {
            lastSave.current = Date.now();
            savePos(item.content_id, v.currentTime);
          }
        }}
        onEnded={() => { clearPos(item.content_id); onEnded(); }}
        onContextMenu={(e) => e.preventDefault()}
        draggable={false}
      />
      <DanmakuLayer contentId={item.content_id} video={video} active={active && !!session && !error} />
      {session?.effective_protection.visible_watermark_enabled && (
        <>
          <span className="wm-tile" aria-hidden="true" style={{ backgroundImage: tileFor(session.effective_protection.watermark_label) }} />
          <span className="wm-logo" aria-hidden="true">wkkw</span>
          <span className="watermark" style={{ top: `${wm.top}%`, left: `${wm.left}%` }} aria-hidden="true">wkkw · {session.effective_protection.watermark_label}</span>
        </>
      )}
      {active && !error && buffering && !(paused && session) && <span className="slide-spinner" aria-hidden="true" />}
      {active && paused && !error && session && !fullscreen && <span className="big-play" aria-hidden="true" />}
      {active && blocked && paused && !error && session && !fullscreen && <span className="tap-hint" aria-hidden="true">点击播放</span>}
      {active && muted && session && !error && (
        <button className="sound-chip" onClick={(e) => { e.stopPropagation(); toggle(); }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4zM17 9l5 6M22 9l-5 6" /></svg>
          点击开启声音
        </button>
      )}
      {active && resumed != null && !error && (
        <button className="resume-chip" onClick={(e) => { e.stopPropagation(); const v = video.current; if (v) v.currentTime = 0; clearPos(item.content_id); setResumed(null); }}>
          已从 {clock(resumed)} 继续播放 · <u>从头看</u>
        </button>
      )}
      {error && (
        <div className="slide-error" onClick={(e) => e.stopPropagation()}>
          <p>{error}</p>
          {error === ERR.AUTH_REQUIRED ? <button className="btn primary" onClick={() => onNeedLogin("登录后观看本集")}>登录</button> : <button className="btn" onClick={() => setRetry((r) => r + 1)}>重试</button>}
        </div>
      )}
      {seekUi && (
        <div className="seek-hud" aria-live="polite">
          <b>{seekUi.delta >= 0 ? "⏩ +" : "⏪ −"}{Math.abs(Math.round(seekUi.delta))} 秒</b>
          <span>{clock(seekUi.to)} / {clock(seekUi.dur)}</span>
          <i><em style={{ width: `${(seekUi.to / Math.max(1, seekUi.dur)) * 100}%` }} /></i>
        </div>
      )}
      <div className="slide-progress"><span style={{ width: `${progress * 100}%` }} /></div>
    </div>
  );
}

export function Feed({ items: initial, startIndex = 0, emptyText, onRefresh, backToSeries = false }: { items: FeedItem[]; startIndex?: number; emptyText?: string; onRefresh?: () => void; backToSeries?: boolean }) {
  const [items, setItems] = useState(initial);
  const [lastEp, setLastEp] = useState(readLastEp);
  const [serverPos, setServerPos] = useState<Map<string, { ms: number; t: number }>>(new Map());
  // 下拉刷新：只在第一支、且已滚到最顶时生效
  const [pull, setPull] = useState(0);
  const [restartKey, setRestartKey] = useState(0);
  const pullStart = useRef<number | null>(null);
  const [active, setActive] = useState(startIndex);
  const [comments, setComments] = useState<FeedItem | null>(null);
  const [danmaku, setDanmaku] = useState<FeedItem | null>(null);
  const [episodes, setEpisodes] = useState<FeedItem | null>(null);
  const [toast, setToast] = useState<{ text: string; login?: boolean } | null>(null);
  const [shareFor, setShareFor] = useState<FeedItem | null>(null);
  const [chatShare, setChatShare] = useState<FeedItem | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const { me } = useSession();
  const nav = useNavigate();
  const [fs, setFs] = useState<{ index: number; real: boolean; rotate: boolean; auto?: boolean } | null>(null);
  // 清屏：隐藏标题、简介、按钮等文字界面，只留画面（本次浏览一直有效，切集也保持）
  const [framing, setFraming] = useState<Record<string, boolean>>({});
  const detectBorders = (img: HTMLImageElement | HTMLVideoElement, id: string) => {
    const canvas = document.createElement("canvas");
    canvas.width = 64; canvas.height = 36;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let pixels: Uint8ClampedArray;
    try {
      ctx.drawImage(img, 0, 0, 64, 36);
      pixels = ctx.getImageData(0, 0, 64, 36).data;
    } catch { return; }
    const brightness = (x: number, y: number) => {
      const i = (64 * y + x) * 4;
      return Math.max(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
    };
    let dark = 0, bright = 0;
    for (let y = 3; y < 33; y++) {
      if ([2, 12, 51, 61].every(x => brightness(x, y) < 24)) dark++;
      if (brightness(32, y) > 45) bright++;
    }
    if (dark >= 28 && bright >= 12) setFraming(old => id in old ? old : { ...old, [id]: true });
  };
  const [clean, setClean] = useState(false);
  const fsIndex = fs?.index ?? null;
  const fsRef = useRef(fs);
  fsRef.current = fs;
  const activeRef = useRef(active);
  activeRef.current = active;
  // 转屏 / 窗口尺寸变化期间锁定当前集，避免每一支高度改变后按旧的滚动位置“跳”到后面的集数
  const holdUntil = useRef(0);
  const latestOf = (seriesId: string) => items.reduce((n, x) => (x.series_id === seriesId && isEpisode(x) ? Math.max(n, x.episode_no) : n), 0);
  const totalOf = (it: FeedItem) => (it.update_status === "completed" && it.planned_episode_count ? it.planned_episode_count : Math.max(latestOf(it.series_id), it.series_published_count));
  /** 同一部剧的上一集 / 下一集在推荐流里的位置（-1 = 没有） */
  const neighbors = (i: number) => {
    const it = items[i]!;
    let prev = -1, next = -1;
    items.forEach((x, j) => {
      if (x.series_id !== it.series_id || !isEpisode(x)) return;
      if (x.episode_no < it.episode_no && (prev < 0 || x.episode_no > items[prev]!.episode_no)) prev = j;
      if (x.episode_no > it.episode_no && (next < 0 || x.episode_no < items[next]!.episode_no)) next = j;
    });
    return { prev, next };
  };
  /** 花絮页的“看正片”：优先本剧第 1 集，本剧没有正片时用推荐流里第一部剧；看过的显示“继续看第 N 集” */
  const startFor = (it: FeedItem) => {
    let eps = items.map((x, i) => ({ x, i })).filter(({ x }) => isEpisode(x) && x.series_id === it.series_id);
    if (!eps.length) eps = items.map((x, i) => ({ x, i })).filter(({ x }) => isEpisode(x));
    const first = eps[0];
    if (!first) return null;
    const last = lastEp;
    const cont = last ? eps.find(({ x }) => x.episode_id === last.episode_id && x.episode_no > first.x.episode_no) : undefined;
    return { first, cont, count: eps.filter(({ x }) => x.series_id === first.x.series_id).length };
  };
  const goTo = (i: number) => (box.current?.children[i] as HTMLElement | undefined)?.scrollIntoView({ block: "start" });
  /** 网页全屏中换集（横屏看完一集直接接下一集，不必退出全屏） */
  const switchInFs = (to: number) => {
    if (to < 0 || !items[to]) return;
    setFs((cur) => (cur && !cur.real ? { ...cur, index: to, rotate: cur.rotate && items[to]!.width > items[to]!.height } : cur));
    setActive(to);
    const el = box.current?.children[to] as HTMLElement | undefined;
    if (el && box.current) box.current.scrollTop = el.offsetTop;
  };

  /**
   * 全屏 / 横屏：
   * 1) 浏览器支持元素全屏时进入真全屏（含水印），横屏影片尝试锁定横向；
   * 2) 不支持（如 iPhone）或 1.5 秒未响应时改用“网页全屏”：片段铺满屏幕；
   * 3) 竖着拿手机看横屏影片且无法锁定方向时，把画面旋转 90° 横向显示。
   */
  const enterFullscreen = useCallback(async (i: number) => {
    const section = box.current?.children[i] as HTMLElement | undefined;
    const it = items[i];
    if (!section || !it) return;
    const landscape = it.width > it.height;
    const portraitScreen = () => window.innerHeight > window.innerWidth;
    let real = false;
    let locked = false;
    if (section.requestFullscreen && document.fullscreenEnabled) {
      real = await Promise.race([
        section.requestFullscreen({ navigationUI: "hide" }).then(() => true, () => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      if (real && landscape) {
        const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        locked = !!o?.lock && (await o.lock("landscape").then(() => true, () => false));
      }
    }
    setFs({ index: i, real, rotate: landscape && !locked && portraitScreen() });
  }, [items]);

  /**
   * 手机横过来（高度不足 520、触控屏）时自动进入网页全屏：竖版排版塞进矮屏幕会让按钮和文字盖住画面。
   * 转回竖屏时，若是自动进入的全屏就自动退出；用户手动退出后，直到下次转屏都不再自动进入。
   */
  useEffect(() => {
    const mq = matchMedia("(orientation: landscape) and (max-height: 519px) and (pointer: coarse)");
    const sync = () => {
      if (mq.matches) {
        if (!fsRef.current) setFs({ index: activeRef.current, real: false, rotate: false, auto: true });
      } else if (fsRef.current?.auto && !fsRef.current.real) setFs(null);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const exitFullscreen = useCallback(() => {
    (screen.orientation as ScreenOrientation & { unlock?: () => void })?.unlock?.();
    if (document.fullscreenElement) void document.exitFullscreen();
    setFs(null);
  }, []);

  useEffect(() => {
    const onFs = () => {
      const el = document.fullscreenElement as HTMLElement | null;
      if (!el) { setFs((cur) => (cur?.real ? null : cur)); return; }
      // 安卓 Chrome 等“转屏自动全屏”：浏览器自己把某一支设成全屏时，同步成本站的全屏状态（隐藏按钮与文字、显示退出与换集）
      const sec = el.closest?.("section.slide") as HTMLElement | null;
      const idx = sec?.dataset.index != null ? Number(sec.dataset.index) : el.tagName === "VIDEO" ? activeRef.current : null;
      if (idx != null) setFs((cur) => cur ?? { index: idx, real: true, rotate: false });
    };
    const onResize = () => setFs((cur) => (cur && cur.rotate && window.innerWidth > window.innerHeight ? { ...cur, rotate: false } : cur));
    document.addEventListener("fullscreenchange", onFs);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // iPhone 等设备会使用网页模拟全屏；此时播放器之外的固定导航仍在 DOM 中，
  // 转成横屏后可能盖住画面。全屏期间统一隐藏这些页面级控件，退出时恢复。
  useEffect(() => {
    document.body.classList.toggle("feed-fullscreen-active", fs !== null);
    return () => document.body.classList.remove("feed-fullscreen-active");
  }, [fs]);
  useEffect(() => {
    document.body.classList.toggle("feed-clean", clean);
    return () => document.body.classList.remove("feed-clean");
  }, [clean]);

  // 观看页屏蔽常见“开发者工具 / 查看源码 / 另存为”快捷键（站点设置可关闭；只能增加门槛，不能完全阻止）
  const { site } = useSession();
  useEffect(() => {
    if (site?.features?.shortcut_guard !== "on") return;
    const guard = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === "F12" || (mod && e.shiftKey && ["i", "j", "c"].includes(k)) || (mod && ["u", "s", "p"].includes(k))) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", guard, true);
    return () => window.removeEventListener("keydown", guard, true);
  }, [site]);

  // 电脑键盘：F 全屏、空格暂停、↑↓ 切集
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const v = (box.current?.children[active] as HTMLElement | undefined)?.querySelector("video");
      if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey) {
        setClean((x) => !x);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        if (fs) exitFullscreen();
        else void enterFullscreen(active);
      } else if (e.key === " " && v) {
        e.preventDefault();
        if (v.paused) void v.play();
        else v.pause();
      } else if (e.key === "Escape" && fs && !fs.real) {
        exitFullscreen();
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && v && !(fs?.real)) {
        // ← → 快退 / 快进 5 秒（弹幕跟着跳到新的时间点）
        e.preventDefault();
        v.dispatchEvent(new CustomEvent("wkkw-seek", { detail: e.key === "ArrowRight" ? 5 : -5 }));
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !fs) {
        e.preventDefault();
        const to = box.current?.children[active + (e.key === "ArrowDown" ? 1 : -1)] as HTMLElement | undefined;
        to?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, enterFullscreen, exitFullscreen, fs]);

  useEffect(() => setItems(initial), [initial]);
  // 登录用户：服务器上的观看进度（换手机、换浏览器也能续播）
  useEffect(() => {
    if (!me) return;
    api<Array<{ content_id: string; position_ms: number; updated_at: string }>>("GET", "/me/progress")
      .then((r) => setServerPos(new Map(r.data.map((p) => [p.content_id, { ms: p.position_ms, t: new Date(p.updated_at).getTime() }]))))
      .catch(() => undefined);
  }, [me]);
  // 记住最后看的正片，首页花絮上的按钮会显示“继续看第 N 集”
  useEffect(() => {
    const it = items[active];
    if (!it || !isEpisode(it) || !it.episode_id) return;
    const v = { series_id: it.series_id, episode_id: it.episode_id };
    setLastEp(v);
    try { localStorage.setItem(LAST_EP_KEY, JSON.stringify(v)); } catch { /* 隐私模式 */ }
  }, [active, items]);
  useEffect(() => {
    const el = box.current?.children[startIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "start" });
  }, [startIndex, initial]);

  /**
   * 转屏保持当前集：手机从竖屏转到横屏（或反过来）时每一支的高度都会变，
   * 浏览器保留的像素滚动位置会落到别的集（常见是直接跳到最后一集）。
   * 尺寸一变就把滚动位置对回当前这一支，并在转屏动画期间忽略“当前集”判定。
   */
  useEffect(() => {
    const root = box.current;
    if (!root) return;
    let lastH = root.clientHeight;
    const timers: number[] = [];
    const restore = () => {
      const el = root.children[activeRef.current] as HTMLElement | undefined;
      if (el && Math.abs(root.scrollTop - el.offsetTop) > 1) root.scrollTop = el.offsetTop;
    };
    // 锁定结束后：以实际停留的那一支为准（转屏期间用户若又滑动，当前集也不会错位）
    const sync = () => {
      if (Date.now() < holdUntil.current - 20 || fsRef.current) return;
      const kids = Array.from(root.children) as HTMLElement[];
      let best = activeRef.current;
      let gap = Infinity;
      kids.forEach((el, i) => {
        const d = Math.abs(el.offsetTop - root.scrollTop);
        if (d < gap) { gap = d; best = i; }
      });
      if (best !== activeRef.current) setActive(best);
    };
    const hold = (ms: number) => {
      holdUntil.current = Math.max(holdUntil.current, Date.now() + ms);
      restore();
      timers.push(window.setTimeout(restore, 250), window.setTimeout(restore, 600), window.setTimeout(restore, ms - 50), window.setTimeout(sync, ms + 30));
    };
    const ro = new ResizeObserver(() => {
      if (root.clientHeight === lastH) return;
      lastH = root.clientHeight;
      hold(1000);
    });
    ro.observe(root);
    const onTurn = () => hold(1200);
    // 系统播放器全屏（如安卓转屏自动全屏）退出时也对回原来的集
    const onFsChange = () => hold(1000);
    window.addEventListener("orientationchange", onTurn);
    screen.orientation?.addEventListener?.("change", onTurn);
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      ro.disconnect();
      timers.forEach(clearTimeout);
      window.removeEventListener("orientationchange", onTurn);
      screen.orientation?.removeEventListener?.("change", onTurn);
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, [items.length]);

  // 当前片段：占视口 60% 以上
  useEffect(() => {
    const root = box.current;
    if (!root) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (fsRef.current) return; // 全屏期间固定当前集，避免重建播放会话
        if (Date.now() < holdUntil.current) return; // 转屏中：保持当前集
        if (document.fullscreenElement) return; // 系统播放器全屏中：保持当前集
        for (const e of entries) if (e.isIntersecting) setActive(Number((e.target as HTMLElement).dataset.index));
      },
      { root, threshold: 0.6 },
    );
    Array.from(root.children).forEach((c) => io.observe(c));
    return () => io.disconnect();
  }, [items]);

  // 地址栏跟随当前集，便于分享
  useEffect(() => {
    const it = items[active];
    if (it && it.kind !== "fan_work" && location.pathname.startsWith("/watch/")) history.replaceState(null, "", `/watch/${it.episode_id ?? it.content_id}`);
  }, [active, items]);

  const say = (text: string, login = false) => {
    setToast({ text, login });
    setTimeout(() => setToast(null), 2600);
  };
  const needLogin = (text: string) => say(text, true);

  const next = useCallback((i: number) => {
    const el = box.current?.children[i + 1] as HTMLElement | undefined;
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const patch = (i: number, p: Partial<FeedItem>) => setItems((arr) => arr.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const patchSeries = (seriesId: string, p: Partial<FeedItem>) => setItems((arr) => arr.map((x) => (x.series_id === seriesId ? { ...x, ...p } : x)));

  async function like(i: number) {
    const it = items[i]!;
    if (!me) return needLogin("登录后可以点赞");
    try {
      const r = await api<{ liked: boolean; like_count: number }>(it.liked ? "DELETE" : "PUT", `/contents/${it.content_id}/like`);
      patch(i, { liked: r.data.liked, like_count: r.data.like_count });
    } catch (e) { say(errorText(e)); }
  }
  async function follow(i: number) {
    const it = items[i]!;
    if (!me) return needLogin("登录后可以追剧");
    try {
      const r = await api<{ following: boolean; follower_count: number }>(it.following ? "DELETE" : "PUT", `/series/${it.series_id}/follow`, !it.following && it.kind === "fan_work" ? { source_content_id: it.content_id } : undefined);
      patchSeries(it.series_id, { following: r.data.following, follower_count: r.data.follower_count });
      say(r.data.following ? "已加入追剧，更新会提醒你" : "已取消追剧");
    } catch (e) { say(errorText(e)); }
  }
  async function share(it: FeedItem) {
    const fan = it.kind === "fan_work";
    const url = fan ? `${location.origin}/posts/${it.content_id}` : `${location.origin}/watch/${it.episode_id ?? it.content_id}`;
    const text = fan ? `${it.title}（${it.author} 的二创 · ${it.series_title}）` : it.kind === "extra" ? `${it.series_title} ${extraLabel(it.extra_type)}：${it.title}` : `${it.series_title} 第 ${it.episode_no} 集`;
    void api<{ shared: boolean; counted?: boolean }>("POST", `/contents/${it.content_id}/shares`)
      .then((r) => {
        if (r.data.counted !== false) setItems((arr) => arr.map((x) => (x.content_id === it.content_id ? { ...x, shares: (x.shares ?? 0) + (r.data.counted ? 1 : 0) } : x)));
      })
      .catch(() => undefined);
    try {
      if (navigator.share) await navigator.share({ title: text, url });
      else {
        await navigator.clipboard.writeText(`${text} ${url}`);
        say("链接已复制，快去分享吧");
      }
    } catch { /* 用户取消分享 */ }
  }

  if (items.length === 0) {
    return (
      <div className="feed-empty">
        <Sticker name="empty" className="empty-sticker" />
        <h2>暂无内容</h2>
        <p>{emptyText ?? "敬请期待。"}</p>
        {!me && <Link className="btn primary" to="/login">登录</Link>}
      </div>
    );
  }

  /** 右侧按钮（手机叠在画面上；电脑 / 平板横向放在侧栏） */
  const actions = (it: FeedItem, i: number) => (
    <>
      <button className={`rail-btn ${it.liked ? "on" : ""}`} onClick={() => like(i)} aria-pressed={it.liked} aria-label="点赞">
        <Sticker name="act-like" />
        <span>{fmtCount(it.like_count)}</span>
      </button>
      <button className="rail-btn" onClick={() => setComments(it)} aria-label="评论">
        <Sticker name="act-comment" />
        <span>{fmtCount(it.comment_count)}</span>
      </button>
      <button className={`rail-btn ${it.following ? "on" : ""}`} onClick={() => follow(i)} aria-pressed={it.following} aria-label="追剧">
        <Sticker name="act-follow" />
        <span>{it.following ? "已追" : "追剧"}</span>
      </button>
      {it.kind === "fan_work" ? (
        <Link className="rail-btn" to={`/series/${it.series_slug}`} aria-label="看原作">
          <Sticker name="act-episodes" />
          <span>原作</span>
        </Link>
      ) : (
        <button className="rail-btn" onClick={() => setEpisodes(it)} aria-label="选集">
          <Sticker name="act-episodes" />
          <span>选集</span>
        </button>
      )}
      <button className="rail-btn" onClick={() => enterFullscreen(i)} aria-label={it.width > it.height ? "横屏观看" : "全屏观看"}>
        <Sticker name="act-landscape" />
        <span>{it.width > it.height ? "横屏" : "全屏"}</span>
      </button>
      {it.kind === "fan_work" && <ContentReportButton id={it.content_id} fan className="rail-btn report-rail" />}
      <button className="rail-btn" onClick={() => setShareFor(it)} aria-label="分享">
        <Sticker name="act-share" />
        <span>{it.shares ? fmtCount(it.shares) : "分享"}</span>
      </button>
      <DanmakuRailButton contentId={it.content_id} onOpen={() => setDanmaku(it)} />
      <TipRailButton />
    </>
  );

  /** 正片：固定的“上一集 / 第 02 / 16 集 / 下一集”；中间按钮打开选集 */
  const epNav = (it: FeedItem, i: number) => {
    const { prev, next } = neighbors(i);
    const total = totalOf(it);
    const w = String(total).length;
    return (
      <div className="ep-nav" role="group" aria-label="切换集数">
        <button className="ep-nav-btn" disabled={prev < 0} onClick={() => goTo(prev)} aria-label="上一集">‹ 上一集</button>
        <button className="ep-nav-mid" onClick={() => setEpisodes(it)} aria-label={`第 ${it.episode_no} 集，共 ${total} 集，打开选集`}>
          第 <b>{String(it.episode_no).padStart(w, "0")}</b> / {total} 集 <span aria-hidden="true">▾</span>
        </button>
        <button className="ep-nav-btn" disabled={next < 0} onClick={() => goTo(next)} aria-label="下一集">下一集 ›</button>
      </div>
    );
  };

  /** 花絮 / 预告：明显的“看正片”按钮，新观众不用猜顺序 */
  const startCta = (it: FeedItem) => {
    const st = startFor(it);
    if (!st) {
      return (
        <button className="slide-bar" onClick={() => setEpisodes(it)}>
          <span className="slide-bar-l"><span className="ellipsis">幕后花絮</span></span>
          <span className="slide-bar-r">›</span>
        </button>
      );
    }
    const other = st.first.x.series_id !== it.series_id;
    return (
      <div className="slide-cta-wrap">
        <button className="slide-cta" onClick={() => goTo((st.cont ?? st.first).i)}>
          {PLAY}
          {st.cont ? `继续看第 ${st.cont.x.episode_no} 集` : `看正片 · 从第 ${st.first.x.episode_no} 集开始`}
        </button>
        <div className="slide-cta-sub">
          {other ? <span className="ellipsis">正片《{st.first.x.series_title}》· 共 {st.count} 集</span> : <span>共 {st.count} 集</span>}
          {st.cont && <button onClick={() => goTo(st.first.i)}>从第 {st.first.x.episode_no} 集开始</button>}
        </div>
      </div>
    );
  };

  const info = (it: FeedItem, i: number) =>
    it.kind === "fan_work" ? (
      <>
        <div className="slide-series">{it.author_identity_id ? <Link to={`/u/${it.author_identity_id}`}>@{it.author}</Link> : <>@{it.author}</>}{it.co_author && <> × {it.co_author_identity_id ? <Link to={`/u/${it.co_author_identity_id}`}>@{it.co_author}</Link> : <>@{it.co_author}</>}</>} <span className="tag fan">{it.co_author ? "联合二创" : "粉丝二创"}</span>{it.featured && <span className="tag featured">精选</span>}{it.external_url && <a className="tag" href={it.external_url} target="_blank" rel="noopener noreferrer nofollow">在抖音观看 ›</a>}</div>
        <div className="slide-ep">{it.title}</div>
        {(it.spoiler_upto || it.warning_tags?.length || it.source_episodes?.length) ? (
          <div className="slide-series">
            {it.spoiler_upto ? <span className="tag warn">剧透到第 {it.spoiler_upto} 集</span> : null}
            {it.warning_tags?.map((t) => <span key={t} className="tag">{FAN_WARNING_LABEL[t] ?? t}</span>)}
            {it.source_episodes?.length ? <span className="tag">出处：{it.series_title} {episodeRangeText(it.source_episodes)}</span> : null}
          </div>
        ) : null}
        <div className="slide-stats">{fmtCount(it.views ?? 0)} 次播放 · {fmtCount(it.shares ?? 0)} 次分享</div>
        {it.synopsis && <ExpandableText key={it.content_id} className="slide-syn" text={it.synopsis} />}
        <Link className="slide-bar" to={`/series/${it.series_slug}`}>
          <span className="slide-bar-l"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18v12H3zM10 9.5v5l4.5-2.5z" /></svg><span className="ellipsis">原作 · {it.series_title}</span></span>
          <span className="slide-bar-r">去看正片 ›</span>
        </Link>
      </>
    ) : (
      <>
        <div className="slide-series-row">
          <span className={`tag kind ${isEpisode(it) ? "kind-main" : "kind-extra"}`}>{isEpisode(it) ? "正片" : extraLabel(it.extra_type)}</span>
          <Link to={`/series/${it.series_slug}`} className="slide-series ellipsis">{it.series_title}</Link>
        </div>
        <div className="slide-ep">{epLine(it)}</div>
        <div className="slide-stats">{fmtCount(it.views ?? 0)} 次播放 · {fmtCount(it.shares ?? 0)} 次分享<LivePill seriesId={it.series_id} /></div>
        {it.synopsis && <ExpandableText key={it.content_id} className="slide-syn" text={it.synopsis} />}
        {isEpisode(it) ? epNav(it, i) : startCta(it)}
      </>
    );

  const cur = items[active];

  return (
    <div className={`feed-wrap feed-root ${clean ? "clean" : ""}`}>
      {items[active] && items[active].kind !== "discussion" && <img key={items[active].content_id} className="feed-ambient" src={posterOf(items[active])} alt="" aria-hidden="true" decoding="async" onError={hideImg} />}
      <div className="pull-indicator" style={{ height: pull, opacity: pull ? 1 : 0 }} aria-hidden={!pull}>{pull >= PULL_TRIGGER ? "松开刷新" : "下拉刷新"}</div>
      <div
        className={`feed ${fs ? "locked" : ""}`}
        ref={box}
        onTouchStart={(e) => {
          pullStart.current = !fs && active === 0 && (box.current?.scrollTop ?? 1) <= 0 ? e.touches[0]!.clientY : null;
        }}
        onTouchMove={(e) => {
          if (pullStart.current == null) return;
          const dy = e.touches[0]!.clientY - pullStart.current;
          setPull(dy > 0 ? Math.min(dy * 0.5, 90) : 0);
        }}
        onTouchEnd={() => {
          if (pullStart.current != null && pull >= PULL_TRIGGER) {
            if (onRefresh) onRefresh();
            else setRestartKey((k) => k + 1); // 没有刷新函数时：这一支从头重新播放
          }
          pullStart.current = null;
          setPull(0);
        }}
      >
        {items.map((it, i) => it.kind === "discussion" ? (
          <section className="slide discussion-slide" key={it.content_id} data-index={i}>
            <Link className="card stack" to={`/community/p/${it.content_id}`}>
              <small>贴吧 · {it.author}</small>
              {it.discussionImage && <img src={it.discussionImage} alt="" loading="lazy" />}
              <h2>{it.title}</h2><p>{it.synopsis}</p><b>进入讨论 ›</b>
            </Link>
          </section>
        ) : (
          <section onContextMenu={(e) => e.preventDefault()} className={`slide ${framing[it.content_id] ? "portrait-fill" : ""} ${it.kind !== "fan_work" && it.width > it.height && !framing[it.content_id] ? "landscape" : ""} ${fsIndex === i ? `is-fullscreen ${fs!.real ? "" : "pseudo-fs"} ${fs!.rotate ? "rotate" : ""}` : ""}`} style={{ "--ar": it.width && it.height ? (it.width / it.height).toFixed(4) : "1.7778" } as React.CSSProperties} key={i === 0 ? `${it.content_id}-${restartKey}` : it.content_id} data-index={i} aria-label={it.kind === "fan_work" ? `${it.author} 的二创：${it.title}` : `${it.series_title} ${epLabel(it)}`}>
            {Math.abs(i - active) <= 1 && it.width > it.height && <img className="slide-ambient" onLoad={e => detectBorders(e.currentTarget, it.content_id)} src={posterOf(it)} alt="" aria-hidden="true" decoding="async" onError={hideImg} />}
            {Math.abs(i - active) <= 1 ? <Slide onFrame={detectBorders} item={it} active={i === active} fullscreen={fsIndex === i} resume={serverPos.get(it.content_id)} onEnded={() => (fsIndex === i ? (fs && !fs.real && isEpisode(it) ? switchInFs(neighbors(i).next) : undefined) : next(i))} onNeedLogin={needLogin} /> : <div className="slide-media" />}
            {fsIndex === i && (
              <div className="fs-top">
                <button className="fs-exit" onClick={exitFullscreen} aria-label="退出全屏">‹ 退出全屏</button>
                <span className="ellipsis">{it.kind === "fan_work" ? it.title : `${it.series_title} · ${epLabel(it)}`}</span>
                {!fs!.real && isEpisode(it) && (() => {
                  const nb = neighbors(i);
                  return (
                    <>
                      {nb.prev >= 0 && <button className="fs-exit" onClick={() => switchInFs(nb.prev)}>‹ 上一集</button>}
                      {nb.next >= 0 && <button className="fs-exit" onClick={() => switchInFs(nb.next)}>下一集 ›</button>}
                    </>
                  );
                })()}
              </div>
            )}
            {backToSeries && it.kind !== "fan_work" && fsIndex !== i && <Link className="back-chip" to={`/series/${it.series_slug}`}>‹ 返回剧集</Link>}
            {fsIndex !== i && i === active && (
              <button className="clean-chip" onClick={() => setClean((x) => !x)} aria-pressed={clean} aria-label={clean ? "退出清屏，显示文字和按钮" : "清屏，隐藏文字和按钮"}>
                <svg viewBox="0 0 24 24" aria-hidden="true">{clean ? <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" /> : <path d="M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.9 8.3 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.4M9.9 9.9a3 3 0 0 0 4.2 4.2" />}</svg>
                {clean ? "恢复" : "清屏"}
              </button>
            )}
            {it.width > it.height && i === active && fsIndex !== i && <button className="frame-toggle" onClick={() => setFraming(old => ({ ...old, [it.content_id]: !old[it.content_id] }))}>{framing[it.content_id] ? "原比例" : "铺满"}</button>}
            <div className="rail">{actions(it, i)}</div>
            <div className="slide-info">{info(it, i)}</div>
          </section>
        ))}
      </div>

      {cur && cur.kind !== "discussion" && (
        <aside className="feed-side" aria-label="当前影片">
          {backToSeries && cur.kind !== "fan_work" && <Link className="side-back" to={`/series/${cur.series_slug}`}>‹ 返回剧集</Link>}
          <div className="side-info">{info(cur, active)}</div>
          <div className="side-actions">{actions(cur, active)}</div>
          {cur.kind !== "fan_work" && items.some((x) => x.series_id === cur.series_id && isEpisode(x)) && (
            <div className="side-eps">
              <div className="side-eps-head"><b>选集</b><span className="muted">{totalText(cur, latestOf(cur.series_id))}</span></div>
              <div className="ep-grid">
                {items.map((x,i) => ({x,i})).filter(({x}) => x.series_id === cur.series_id && isEpisode(x)).sort((a,b) => a.x.episode_no - b.x.episode_no).map(({x,i}) => (
                  <button key={x.episode_id ?? x.content_id} className={i === active ? "current" : ""} aria-current={i === active ? "true" : undefined} onClick={() => goTo(i)}>
                    {x.episode_no}{x.access_mode === "member" && <small>会员</small>}
                  </button>
                ))}
              </div>
{items.some(x => x.series_id === cur.series_id && x.kind === "extra") && <details className="extras-short"><summary>花絮与幕后</summary>{items.map((x, i) => x.series_id === cur.series_id && x.kind === "extra" && <button className="btn" key={x.content_id} onClick={() => { setEpisodes(null); goTo(i); }}>{extraLabel(x.extra_type)} · {x.title}</button>)}</details>}
            </div>
          )}
        </aside>
      )}

      {shareFor && (
        <div className="share-choice-back" onClick={() => setShareFor(null)}>
          <div className="share-choice" role="dialog" aria-label="分享" onClick={(e) => e.stopPropagation()}>
            <b>分享到</b>
            <button type="button" onClick={() => { const it = shareFor; setShareFor(null); if (!me) { say("登录后才能发给站内好友", true); return; } setChatShare(it); }}><span aria-hidden="true">💬</span>站内好友 / 群聊</button>
            <button type="button" onClick={() => { const it = shareFor; setShareFor(null); void share(it); }}><span aria-hidden="true">🔗</span>{typeof navigator.share === "function" ? "微信、QQ 等其他应用" : "复制链接"}</button>
            <button type="button" className="muted" onClick={() => setShareFor(null)}>取消</button>
          </div>
        </div>
      )}
      {chatShare && (
        <Suspense fallback={null}>
          <ShareToChatSheet share={{ type: "content", id: chatShare.content_id, title: chatShare.kind === "fan_work" ? chatShare.title : chatShare.kind === "extra" ? `${chatShare.series_title}：${chatShare.title}` : `${chatShare.series_title} 第 ${chatShare.episode_no} 集` }} onClose={() => setChatShare(null)} />
        </Suspense>
      )}
      {toast && (
        <div className="toast" role="status">
          {toast.text}
          {toast.login && <button className="btn small primary" onClick={() => nav("/login")}>登录</button>}
        </div>
      )}

      {episodes && (
        <BottomSheet
          label="选集"
          className="ep-sheet"
          onClose={() => setEpisodes(null)}
          head={<div className="sheet-head"><b className="ellipsis">{episodes.series_title}</b><span className="muted">{totalText(episodes, latestOf(episodes.series_id))}</span><button className="btn small ghost" onClick={() => setEpisodes(null)}>关闭</button></div>}
        >
          <div className="ep-grid">
            {items.map((x,i) => ({x,i})).filter(({x}) => x.series_id === episodes.series_id && isEpisode(x)).sort((a,b) => a.x.episode_no - b.x.episode_no).map(({x,i}) => (
              <button key={x.episode_id} className={i === active ? "current" : ""} onClick={() => { setEpisodes(null); (box.current?.children[i] as HTMLElement)?.scrollIntoView({ block: "start" }); }}>
                {x.episode_no}{x.access_mode === "member" && <small>会员</small>}
              </button>
            ))}
          </div>
{items.some(x => x.series_id === episodes.series_id && x.kind === "extra") && <details className="extras-short"><summary>花絮与幕后</summary>{items.map((x, i) => x.series_id === episodes.series_id && x.kind === "extra" && <button className="btn" key={x.content_id} onClick={() => { setEpisodes(null); goTo(i); }}>{extraLabel(x.extra_type)} · {x.title}</button>)}</details>}
          {episodes.series_published_count === 0 && <p className="muted">这部作品还没有正片，目前只有幕后花絮。</p>}
        </BottomSheet>
      )}

      {danmaku && (
        <DanmakuSheet
          contentId={danmaku.content_id}
          title={danmaku.kind === "fan_work" ? danmaku.title : `${danmaku.series_title} ${epLabel(danmaku)}`}
          onClose={() => setDanmaku(null)}
          onNeedLogin={(m) => { setDanmaku(null); needLogin(m); }}
        />
      )}
      {comments && (
        <CommentsSheet
          contentId={comments.content_id}
          title={comments.kind === "fan_work" ? comments.title : `${comments.series_title} ${epLabel(comments)}`}
          onClose={(count) => { if (count != null) patch(items.findIndex((x) => x.content_id === comments.content_id), { comment_count: count }); setComments(null); }}
          onNeedLogin={needLogin}
        />
      )}
    </div>
  );
}
