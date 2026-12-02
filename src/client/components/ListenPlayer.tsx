import { SkipIcon } from "./PodcastIcons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorText } from "../api";
import { IN_APP_HINT, inAppBrowser, keepPlayingInBackground, markUserPause } from "../bgAudio";

/** 朗读到的那一句：段落序号 + 段内起止字位置 */
export interface ListenSeg { p: number; s: number; e: number }

interface AudioInfo {
  enabled: boolean;
  status: "none" | "generating" | "ready" | "failed";
  progress: { done: number; total: number } | null;
  url: string | null;
  duration_ms: number | null;
  timeline: [number, number, number, number][] | null;
  can_generate: boolean;
}

const RATES = [0.75, 1, 1.25, 1.5, 2];
const SLEEP = [
  { v: 0, label: "不定时" },
  { v: 15, label: "15 分钟" },
  { v: 30, label: "30 分钟" },
  { v: 60, label: "60 分钟" },
  { v: -1, label: "听完本章" },
];
const posKey = (novelId: string, ch: number) => `wkkw_listen_pos:${novelId}:${ch}`;
const AUTOPLAY_KEY = "wkkw_listen_autoplay";
const RATE_KEY = "wkkw_listen_rate";
const FOLLOW_KEY = "wkkw_listen_follow";

const clock = (sec: number) => {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};

/**
 * 全站共用一个 <audio>：换章时阅读页会重新挂载，若每章新建元素，手机浏览器（尤其 iOS）
 * 会把它当成「没有点击的自动播放」拦掉，导致听完一章就停。共用同一个已被用户点过的元素，
 * 换 src 再 play() 就能连续播放。shared.key = 当前装载的 `${novelId}:${chapterNo}`。
 */
const shared: { el: HTMLAudioElement | null; key: string } = { el: null, key: "" };
function sharedAudio(): HTMLAudioElement {
  if (!shared.el) {
    const a = document.createElement("audio");
    a.preload = "metadata";
    a.setAttribute("controlsList", "nodownload noremoteplayback noplaybackrate");
    (a as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    a.style.display = "none";
    a.addEventListener("contextmenu", (e) => e.preventDefault());
    document.body.appendChild(a);
    keepPlayingInBackground(a);
    shared.el = a;
  }
  return shared.el;
}

function readNum(key: string, def: number) {
  try { const v = Number(localStorage.getItem(key)); return Number.isFinite(v) && v > 0 ? v : def; } catch { return def; }
}

/**
 * 听书播放器（仿番茄 / 红果）：
 * - 播放 / 暂停、后退 15 秒 / 前进 15 秒、拖动进度、倍速、定时关闭、上一章 / 下一章，听完自动接下一章
 * - 收听进度记在本机，下次打开同一章从上次位置继续
 * - 三种形态：右下「听书」按钮 → 展开的播放面板 → 缩小成悬浮小窗（继续播放）
 * - 不提供下载：无浏览器原生控件、禁右键与投屏，音频地址带时效签名，服务器拒绝直接打开与下载器
 * - 文字同步：按时间轴回调当前句，阅读页高亮并跟随滚动 / 翻页
 */
export function ListenPlayer({
  novelId, novelTitle, chapterNo, chapterTitle, prevChapterNo, nextChapterNo, onGoChapter, onSeg, getVisibleParagraph, coverUrl,
}: {
  novelId: string; novelTitle: string; chapterNo: number; chapterTitle: string;
  prevChapterNo: number | null; nextChapterNo: number | null;
  onGoChapter: (no: number) => void;
  onSeg: (seg: ListenSeg | null, follow: boolean) => void;
  getVisibleParagraph: () => number | null;
  coverUrl?: string | null;
}) {
  const [info, setInfo] = useState<AudioInfo | null>(null);
  const [view, setView] = useState<"fab" | "full" | "mini">("fab");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [rate, setRate] = useState(() => readNum(RATE_KEY, 1));
  const [follow, setFollow] = useState(() => { try { return localStorage.getItem(FOLLOW_KEY) !== "0"; } catch { return true; } });
  const [sleep, setSleep] = useState(0);
  const [sleepLeft, setSleepLeft] = useState<number | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(typeof document !== "undefined" ? sharedAudio() : null);
  const myKey = `${novelId}:${chapterNo}`;
  const handoffRef = useRef<(no: number) => void>(() => {});
  const segRef = useRef<number>(-1);
  const sleepEndRef = useRef<number | null>(null);
  const lastSaveRef = useRef(0);
  const autoRef = useRef(false);
  const base = `/novels/${novelId}/chapters/${chapterNo}/audio`;

  // 载入本章朗读信息；上一章听完自动接过来的，直接开小窗继续播
  useEffect(() => {
    let alive = true;
    setInfo(null); setErr(null); setNote(null); setPlaying(false); setCur(0); setDur(0); setBuffered(0);
    segRef.current = -1;
    onSeg(null, false);
    api<AudioInfo>("GET", base).then((r) => {
      if (!alive) return;
      setInfo(r.data);
      let auto = false;
      try { auto = sessionStorage.getItem(AUTOPLAY_KEY) === `${novelId}:${chapterNo}`; sessionStorage.removeItem(AUTOPLAY_KEY); } catch { /* 无痕模式 */ }
      autoRef.current = auto && r.data.status === "ready";
      if (autoRef.current) setView((v) => (v === "fab" ? "mini" : v));
    }).catch(() => alive && setInfo(null));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  const ready = info?.status === "ready" && !!info.url;
  const timeline = info?.timeline ?? null;

  // 时间轴毫秒 → 实际音频时长的比例（旧音频的时长是估算值）
  const scale = useMemo(() => (info?.duration_ms && dur > 0 ? info.duration_ms / (dur * 1000) : 1), [info?.duration_ms, dur]);

  const segAt = useCallback((sec: number) => {
    if (!timeline?.length) return -1;
    const t = sec * 1000 * scale;
    let lo = 0, hi = timeline.length - 1, ans = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (timeline[mid]![0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  }, [timeline, scale]);

  const emitSeg = useCallback((sec: number, force = false) => {
    const i = segAt(sec);
    if (i < 0 || (!force && i === segRef.current)) return;
    segRef.current = i;
    const [, p, s, e] = timeline![i]!;
    onSeg({ p, s, e }, follow);
  }, [segAt, timeline, onSeg, follow]);

  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = rate; try { localStorage.setItem(RATE_KEY, String(rate)); } catch { /* */ } }, [rate, ready]);
  useEffect(() => { try { localStorage.setItem(FOLLOW_KEY, follow ? "1" : "0"); } catch { /* */ } }, [follow]);

  const savePos = useCallback((force = false) => {
    const a = audioRef.current;
    if (!a || !a.duration) return;
    const now = Date.now();
    if (!force && now - lastSaveRef.current < 4000) return;
    lastSaveRef.current = now;
    try {
      if (a.currentTime > a.duration - 3) localStorage.removeItem(posKey(novelId, chapterNo));
      else if (a.currentTime > 2) localStorage.setItem(posKey(novelId, chapterNo), String(Math.floor(a.currentTime)));
    } catch { /* */ }
  }, [novelId, chapterNo]);

  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") savePos(true); };
    document.addEventListener("visibilitychange", onHide);
    return () => { document.removeEventListener("visibilitychange", onHide); savePos(true); };
  }, [savePos]);

  // 定时关闭
  useEffect(() => {
    if (sleep <= 0) { sleepEndRef.current = null; setSleepLeft(null); return; }
    sleepEndRef.current = Date.now() + sleep * 60_000;
    const t = window.setInterval(() => {
      const left = (sleepEndRef.current ?? 0) - Date.now();
      if (left <= 0) { (markUserPause(audioRef.current), audioRef.current?.pause()); setSleep(0); setNote("定时结束，已暂停"); }
      else setSleepLeft(left);
    }, 1000);
    return () => window.clearInterval(t);
  }, [sleep]);

  const play = useCallback(async () => {
    const a = audioRef.current;
    if (!a) return;
    try { await a.play(); } catch { setNote("点一下 ▶ 开始播放"); }
  }, []);
  const toggle = () => { const a = audioRef.current; if (!a) return; if (a.paused) void play(); else { markUserPause(a); a.pause(); } };
  const seekTo = (sec: number) => { const a = audioRef.current; if (!a || !a.duration) return; a.currentTime = Math.max(0, Math.min(a.duration - 0.2, sec)); setCur(a.currentTime); emitSeg(a.currentTime, true); savePos(true); };
  const skip = (d: number) => { const a = audioRef.current; if (a) seekTo(a.currentTime + d); };

  // 从屏幕上正在看的段落开始听
  const listenFromHere = () => {
    const p = getVisibleParagraph();
    if (p == null || !timeline?.length || !dur) return;
    const hit = timeline.find((x) => x[1] >= p);
    if (!hit) return;
    seekTo(hit[0] / 1000 / scale);
    void play();
  };

  // 锁屏 / 耳机按键控制
  useEffect(() => {
    if (!ready || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.metadata = new MediaMetadata({ title: `第 ${chapterNo} 章 ${chapterTitle}`, artist: "AI 朗读", album: novelTitle, artwork: coverUrl ? [{ src: coverUrl, sizes: "512x512" }] : [] });
      ms.setActionHandler("play", () => void play());
      ms.setActionHandler("pause", () => (markUserPause(audioRef.current), audioRef.current?.pause()));
      ms.setActionHandler("seekbackward", () => skip(-15));
      ms.setActionHandler("seekforward", () => skip(15));
      ms.setActionHandler("previoustrack", prevChapterNo ? () => onGoChapter(prevChapterNo) : null);
      ms.setActionHandler("nexttrack", nextChapterNo ? () => void handoffRef.current(nextChapterNo) : null);
    } catch { /* 部分浏览器不支持某些动作 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, chapterNo, chapterTitle, novelTitle, prevChapterNo, nextChapterNo]);

  const markAutoplay = (no: number) => { try { sessionStorage.setItem(AUTOPLAY_KEY, `${novelId}:${no}`); } catch { /* */ } };

  async function generate() {
    setBusy(true); setErr(null);
    try {
      for (let k = 0; k < 120; k++) {
        const r = await api<AudioInfo>("POST", `${base}/step`, {});
        setInfo(r.data);
        if (r.data.status === "ready") break;
        await new Promise((res) => setTimeout(res, 700));
      }
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  }

  // 接下一章：在同一个 <audio> 上直接换 src 播放，再切换页面（新页面会接管正在播的音频）
  const handoffNext = async (no: number) => {
    const a = audioRef.current;
    markAutoplay(no);
    try {
      const r = await api<AudioInfo>("GET", `/novels/${novelId}/chapters/${no}/audio`);
      if (a && r.data.status === "ready" && r.data.url && shared.key === myKey) {
        shared.key = `${novelId}:${no}`;
        a.src = r.data.url;
        a.defaultPlaybackRate = rate; a.playbackRate = rate;
        a.play().catch(() => { /* 新页面会显示「点一下 ▶」 */ });
      }
    } catch { /* 交给新页面按原流程加载 */ }
    onGoChapter(no);
  };
  handoffRef.current = (no) => void handoffNext(no);

  // 事件处理放在 ref 里，绑定一次也能拿到最新的状态
  const handlers = {
    loadedmetadata: (a: HTMLAudioElement) => {
      setDur(a.duration);
      a.playbackRate = rate;
      let saved = 0;
      try { saved = Number(localStorage.getItem(posKey(novelId, chapterNo))) || 0; } catch { /* */ }
      if (saved > 5 && saved < a.duration - 5) { a.currentTime = saved; setCur(saved); setNote(`已从上次听到的 ${clock(saved)} 继续`); }
      if (autoRef.current) { autoRef.current = false; if (a.paused) void play(); }
    },
    timeupdate: (a: HTMLAudioElement) => { setCur(a.currentTime); emitSeg(a.currentTime); savePos(); },
    progress: (a: HTMLAudioElement) => { const b = a.buffered; if (b.length) setBuffered(b.end(b.length - 1)); },
    play: (a: HTMLAudioElement) => { setPlaying(true); setNote(null); emitSeg(a.currentTime, true); },
    pause: () => { setPlaying(false); savePos(true); },
    ended: () => {
      setPlaying(false);
      try { localStorage.removeItem(posKey(novelId, chapterNo)); } catch { /* */ }
      if (sleep === -1) { setSleep(0); setNote("本章听完，已按定时停止"); return; }
      if (nextChapterNo) void handoffNext(nextChapterNo);
      else setNote("全书听完了");
    },
    error: () => setErr("音频加载失败，请刷新页面再试"),
  };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  // 本章音频就绪：装载到共用 <audio>（若上一章已经接过来在播，就直接接管）
  useEffect(() => {
    const a = audioRef.current;
    if (!a || !ready || !info?.url) return;
    const fire = (name: keyof typeof handlers) => () => { if (shared.key === myKey) handlersRef.current[name](a); };
    const names = ["loadedmetadata", "timeupdate", "progress", "play", "pause", "ended", "error"] as const;
    const fns = names.map((n) => [n, fire(n)] as const);
    fns.forEach(([n, f]) => a.addEventListener(n, f));
    if (shared.key !== myKey) {
      shared.key = myKey;
      a.src = info.url;
      a.defaultPlaybackRate = rate; a.playbackRate = rate;
    } else {
      // 上一章听完已在本元素上开始播放本章
      autoRef.current = false;
      if (a.readyState >= 1) { setDur(a.duration); setCur(a.currentTime); }
      setPlaying(!a.paused);
    }
    return () => {
      fns.forEach(([n, f]) => a.removeEventListener(n, f));
      // 离开阅读页 / 换到别的章：停掉本章；已交接给下一章的不停
      if (shared.key === myKey) { a.pause(); shared.key = ""; a.removeAttribute("src"); a.load(); }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, info?.url, myKey]);

  if (!info?.enabled) return null;
  if (!ready && !info.can_generate) return null;

  const p = info.progress;
  const shown = scrub ?? cur;
  const pct = dur ? Math.min(100, (shown / dur) * 100) : 0;
  const bufPct = dur ? Math.min(100, (buffered / dur) * 100) : 0;
  const goPrev = () => prevChapterNo && onGoChapter(prevChapterNo);
  const goNext = () => { if (!nextChapterNo) return; if (playing) void handoffNext(nextChapterNo); else onGoChapter(nextChapterNo); };

  const playIcon = playing
    ? <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
    : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;

  return (
    <div className={`reader-listen view-${view}`} onClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      {view === "fab" && (
        <button type="button" className="reader-listen-fab" onClick={() => setView("full")} aria-label="听书">🎧<span>听书</span></button>
      )}

      {view === "mini" && ready && (
        <div className="listen-mini" role="region" aria-label="听书小窗">
          <button type="button" className="listen-mini-ring" style={{ ["--p" as string]: `${pct}%` }} onClick={toggle} aria-label={playing ? "暂停" : "播放"}>
            <span className={`listen-mini-disc ${playing ? "spin" : ""}`}>{coverUrl ? <img src={coverUrl} alt="" /> : "🎧"}</span>
            <span className="listen-mini-icon">{playIcon}</span>
          </button>
          <button type="button" className="listen-mini-text" onClick={() => setView("full")} aria-label="展开播放器">
            <b className="ellipsis">第 {chapterNo} 章</b>
            <small>{clock(shown)} / {clock(dur)}</small>
          </button>
          <button type="button" className="listen-mini-x" onClick={() => { (markUserPause(audioRef.current), audioRef.current?.pause()); setView("fab"); onSeg(null, false); }} aria-label="关闭听书">×</button>
        </div>
      )}

      {view === "full" && (
        <div className="reader-listen-panel" role="region" aria-label="AI 朗读">
          <div className="reader-listen-head">
            <span className="listen-head-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 15v-3a8 8 0 0 1 16 0v3" /><rect x="3" y="14" width="4.5" height="6.5" rx="1.8" /><rect x="16.5" y="14" width="4.5" height="6.5" rx="1.8" /></svg></span>
            <span className="listen-head-text"><small>AI 听书 · 第 {chapterNo} 章</small><b className="ellipsis">{chapterTitle}</b></span>
            {ready && <button type="button" className="reader-listen-x" onClick={() => setView("mini")} aria-label="缩小成小窗" title="缩小">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 12h12" /></svg>
            </button>}
            <button type="button" className="reader-listen-x" style={{ marginLeft: ready ? 0 : "auto" }} onClick={() => { (markUserPause(audioRef.current), audioRef.current?.pause()); setView("fab"); onSeg(null, false); }} aria-label="关闭">×</button>
          </div>
          {ready ? (
            <>
              <div className={`listen-progress${playing ? " playing" : ""}${scrub != null ? " dragging" : ""}`} style={{ ["--p" as string]: `${pct}%` }}>
                <div className="listen-track"><i className="head" /><i className="buf" style={{ width: `${bufPct}%` }} /><i className="cur" style={{ width: `${pct}%` }} /></div>
                <input
                  type="range" min={0} max={Math.max(1, Math.floor(dur))} step={1} value={Math.floor(shown)} aria-label="播放进度"
                  onChange={(e) => setScrub(Number(e.target.value))}
                  onPointerUp={() => { if (scrub != null) { seekTo(scrub); setScrub(null); } }}
                  onKeyUp={() => { if (scrub != null) { seekTo(scrub); setScrub(null); } }}
                  onBlur={() => { if (scrub != null) { seekTo(scrub); setScrub(null); } }}
                />
                <div className="listen-times"><span>{clock(shown)}</span><span>-{clock(Math.max(0, dur - shown))}</span></div>
              </div>
              <div className="listen-controls">
                <button type="button" onClick={goPrev} disabled={!prevChapterNo} aria-label="上一章" title="上一章">
                  <svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5.5v13a1 1 0 0 1-1.5.86L9 13.2a1.4 1.4 0 0 1 0-2.4l9.5-6.16A1 1 0 0 1 20 5.5z" /></svg>
                </button>
                <button type="button" onClick={() => skip(-15)} aria-label="后退 15 秒" title="后退 15 秒" className="skip"><SkipIcon sec={15} back /></button>
                <button type="button" className="main" onClick={toggle} aria-label={playing ? "暂停" : "播放"}>{playIcon}</button>
                <button type="button" onClick={() => skip(15)} aria-label="前进 15 秒" title="前进 15 秒" className="skip"><SkipIcon sec={15} /></button>
                <button type="button" onClick={goNext} disabled={!nextChapterNo} aria-label="下一章" title="下一章">
                  <svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM4 5.5v13a1 1 0 0 0 1.5.86L15 13.2a1.4 1.4 0 0 0 0-2.4L5.5 4.64A1 1 0 0 0 4 5.5z" /></svg>
                </button>
              </div>
              <div className="listen-chips">
                <button type="button" className="listen-chip" onClick={() => setRate(RATES[(RATES.indexOf(rate) + 1) % RATES.length]!)} aria-label={`倍速，当前 ${rate} 倍，点按切换`}>
                  <b>{rate}×</b><span>倍速</span>
                </button>
                <label className={`listen-chip${sleep ? " on" : ""}`}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" /></svg>
                  <span>{sleepLeft != null ? `${clock(sleepLeft / 1000)}` : "定时"}</span>
                  <select aria-label="定时关闭" value={sleep} onChange={(e) => setSleep(Number(e.target.value))}>{SLEEP.map((s) => <option key={s.v} value={s.v}>{s.label}</option>)}</select>
                </label>
                {timeline?.length ? (
                  <>
                    <button type="button" className={`listen-chip${follow ? " on" : ""}`} aria-pressed={follow} onClick={() => { const f = !follow; setFollow(f); if (f) emitSeg(cur, true); }}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h13" /></svg>
                      <span>跟读</span>
                    </button>
                    <button type="button" className="listen-chip" onClick={listenFromHere}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 20h14" /></svg>
                      <span>从此段听</span>
                    </button>
                  </>
                ) : null}
              </div>
              {note && <small className="reader-listen-note">{note}</small>}
              <small className="reader-listen-note">AI 合成语音，偶有读错，以原文为准</small>
              {inAppBrowser() && <small className="reader-listen-note">{IN_APP_HINT}</small>}
            </>
          ) : (
            <div className="reader-listen-gen">
              <button type="button" className="reader-btn primary" disabled={busy} onClick={() => void generate()}>
                {busy ? `正在生成 ${p ? `${p.done}/${p.total}` : ""}…` : info.status === "generating" && p ? `继续生成（${p.done}/${p.total}）` : "生成本章朗读"}
              </button>
              {busy && p && p.total > 0 && <progress max={p.total} value={p.done} />}
              <small className="reader-listen-note">生成一次后，所有读者都能直接收听</small>
            </div>
          )}
          {err && <small className="reader-listen-err" role="alert">{err}</small>}
        </div>
      )}
    </div>
  );
}
