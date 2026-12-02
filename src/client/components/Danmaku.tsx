import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { BottomSheet } from "./Sheet";
import { DANMAKU_COLORS, DANMAKU_MAX_LEN, DANMAKU_MODE_LABEL, DANMAKU_UNLOCKS, DANMAKU_WHITE, type DanmakuItem, type DanmakuUnlock } from "../../shared/danmaku";

// ── 设置（本机保存，所有视频共用） ─────────────────────────────
export interface DanmakuConfig { on: boolean; opacity: number; area: number; size: number; speed: number; block: string[]; hideTop: boolean; hideBottom: boolean; hideColor: boolean }
const KEY = "wkkw-danmaku";
const DEFAULT: DanmakuConfig = { on: true, opacity: 0.85, area: 0.5, size: 1, speed: 1, block: [], hideTop: false, hideBottom: false, hideColor: false };
let config: DanmakuConfig = (() => {
  try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") }; } catch { return DEFAULT; }
})();
const subs = new Set<() => void>();
export function setDanmakuConfig(p: Partial<DanmakuConfig>) {
  config = { ...config, ...p };
  try { localStorage.setItem(KEY, JSON.stringify(config)); } catch { /* 隐私模式 */ }
  subs.forEach((f) => f());
}
export function useDanmakuConfig() {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => config);
}

// ── 弹幕池缓存与“刚发送”的事件 ─────────────────────────────────
const pools = new Map<string, DanmakuItem[]>();
const loading = new Map<string, Promise<DanmakuItem[]>>();
const poolSubs = new Set<(contentId: string, item: DanmakuItem) => void>();
const countSubs = new Set<() => void>();
async function loadPool(contentId: string) {
  const hit = pools.get(contentId);
  if (hit) return hit;
  let p = loading.get(contentId);
  if (!p) {
    p = api<{ items: DanmakuItem[] }>("GET", `/contents/${contentId}/danmaku`).then((r) => {
      pools.set(contentId, r.data.items);
      countSubs.forEach((f) => f());
      return r.data.items;
    }).finally(() => loading.delete(contentId));
    loading.set(contentId, p);
  }
  return p;
}
export function useDanmakuCount(contentId: string) {
  const [, force] = useState(0);
  useEffect(() => { const f = () => force((n) => n + 1); countSubs.add(f); return () => { countSubs.delete(f); }; }, []);
  return pools.get(contentId)?.length ?? null;
}

/** 当前正在播放的视频（发送弹幕时取它的时间点） */
const videos = new Map<string, HTMLVideoElement>();
export function registerDanmakuVideo(contentId: string, v: HTMLVideoElement | null) {
  if (v) videos.set(contentId, v);
  else videos.delete(contentId);
}

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

// ── 弹幕层：跟随视频时间出现；滚动弹幕匀速、分轨道不重叠 ────────
export function DanmakuLayer({ contentId, video, active }: { contentId: string; video: React.RefObject<HTMLVideoElement | null>; active: boolean }) {
  const cfg = useDanmakuConfig();
  const box = useRef<HTMLDivElement>(null);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;

  useEffect(() => {
    const el = box.current;
    const v = video.current;
    if (!active || !el || !v || !cfg.on) return;
    let items: DanmakuItem[] = pools.get(contentId) ?? [];
    let cursor = 0;
    let lastT = -1;
    let raf = 0;
    let alive = true;
    const anims = new Set<Animation>();
    // 轨道：滚动轨道记“尾巴完全进场”的时刻；顶部 / 底部轨道记“消失”的时刻（均为墙钟毫秒）
    let scrollFree: number[] = [];
    let topFree: number[] = [];
    let bottomFree: number[] = [];

    const clear = () => {
      anims.forEach((a) => a.cancel());
      anims.clear();
      el.replaceChildren();
      scrollFree = []; topFree = []; bottomFree = [];
    };
    const seekCursor = (t: number) => {
      let lo = 0, hi = items.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (items[m]![1] < t) lo = m + 1; else hi = m; }
      cursor = lo;
    };
    const blocked = (d: DanmakuItem) => {
      const c = cfgRef.current;
      if (c.hideTop && d[2] === 1) return true;
      if (c.hideBottom && d[2] === 2) return true;
      if (c.hideColor && (d[3] !== 0xffffff || d[6]) && !d[5]) return true;
      return c.block.some((w) => w && d[4].includes(w));
    };
    const emit = (d: DanmakuItem) => {
      if (blocked(d)) return;
      const c = cfgRef.current;
      const W = el.clientWidth;
      const H = el.clientHeight;
      const fs = Math.round((W < 600 ? 17 : 24) * c.size);
      const laneH = Math.round(fs * 1.35);
      const lanes = Math.max(1, Math.floor((H * c.area) / laneH));
      const span = document.createElement("span");
      span.className = `dm${d[5] ? " mine" : ""}${d[6] ? " rainbow" : ""}`;
      span.textContent = d[4];
      if (!d[6]) span.style.color = hex(d[3]);
      span.style.fontSize = `${fs}px`;
      el.appendChild(span);
      const w = span.offsetWidth;
      const now = performance.now();
      const rate = v.playbackRate || 1;
      let anim: Animation;
      if (d[2] === 0) {
        const speed = (W / 7000) * c.speed * rate; // px/ms：约 7 秒横穿屏幕
        if (scrollFree.length < lanes) scrollFree.length = lanes;
        let lane = -1;
        for (let i = 0; i < lanes; i++) if (!(scrollFree[i]! > now)) { lane = i; break; }
        if (lane < 0) { span.remove(); return; } // 太密时丢弃，避免糊屏
        scrollFree[lane] = now + (w + 24) / speed;
        span.style.top = `${lane * laneH}px`;
        span.style.left = `${W}px`;
        anim = span.animate([{ transform: "translateX(0)" }, { transform: `translateX(${-(W + w)}px)` }], { duration: (W + w) / speed, easing: "linear" });
      } else {
        const list = d[2] === 1 ? topFree : bottomFree;
        if (list.length < lanes) list.length = lanes;
        let lane = -1;
        for (let i = 0; i < lanes; i++) if (!(list[i]! > now)) { lane = i; break; }
        if (lane < 0) { span.remove(); return; }
        const dur = 4000 / rate;
        list[lane] = now + dur;
        span.style.left = `${(W - w) / 2}px`;
        if (d[2] === 1) span.style.top = `${lane * laneH}px`;
        else span.style.top = `${H - (lane + 1) * laneH - 4}px`;
        anim = span.animate([{ opacity: 1 }, { opacity: 1, offset: 0.9 }, { opacity: 0 }], { duration: dur });
      }
      anims.add(anim);
      if (v.paused) anim.pause();
      anim.onfinish = () => { anims.delete(anim); span.remove(); };
    };

    const tick = () => {
      if (!alive) return;
      const t = v.currentTime * 1000;
      if (lastT < 0 || t < lastT - 200 || t - lastT > 2000) { clear(); seekCursor(t); }
      else {
        let n = 0;
        while (cursor < items.length && items[cursor]![1] <= t && n < 20) { emit(items[cursor]!); cursor++; n++; }
        if (n === 20) seekCursor(t); // 极端密集时跳过积压
      }
      lastT = t;
      raf = requestAnimationFrame(tick);
    };
    const onPause = () => anims.forEach((a) => a.pause());
    const onPlay = () => anims.forEach((a) => a.play());
    const onRate = () => anims.forEach((a) => { a.playbackRate = v.playbackRate || 1; });
    v.addEventListener("pause", onPause);
    v.addEventListener("play", onPlay);
    v.addEventListener("ratechange", onRate);
    const onSent = (cid: string, d: DanmakuItem) => {
      if (cid !== contentId) return;
      items = pools.get(contentId) ?? items;
      seekCursor(v.currentTime * 1000);
      emit(d);
    };
    poolSubs.add(onSent);
    void loadPool(contentId).then((list) => { if (!alive) return; items = list; seekCursor(v.currentTime * 1000); }).catch(() => undefined);
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("ratechange", onRate);
      poolSubs.delete(onSent);
      clear();
    };
  }, [active, contentId, cfg.on, cfg.size, cfg.area, cfg.speed, video]);

  if (!cfg.on) return null;
  return <div ref={box} className="dm-layer" style={{ opacity: cfg.opacity }} aria-hidden="true" />;
}

// ── 发送与设置面板 ─────────────────────────────────────────────
export function DanmakuSheet({ contentId, title, onClose, onNeedLogin }: { contentId: string; title: string; onClose: () => void; onNeedLogin: (msg: string) => void }) {
  const { me } = useSession();
  const cfg = useDanmakuConfig();
  const [tab, setTab] = useState<"send" | "settings" | "list">("send");
  const [text, setText] = useState("");
  const [color, setColor] = useState(DANMAKU_WHITE);
  const [fx, setFx] = useState<0 | 1>(0);
  const [mode, setMode] = useState<0 | 1 | 2>(0);
  const [unl, setUnl] = useState<{ unlocked: DanmakuUnlock[]; balance: number } | null>(null);
  const [buying, setBuying] = useState<DanmakuUnlock | null>(null);
  useEffect(() => {
    if (!me) return;
    api<{ unlocked: DanmakuUnlock[]; balance: number }>("GET", "/danmaku/unlocks").then((r) => setUnl(r.data)).catch(() => undefined);
  }, [me]);
  const has = (f: DanmakuUnlock) => !!unl?.unlocked.includes(f);
  const unlock = async (f: DanmakuUnlock) => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ unlocked: DanmakuUnlock[]; balance: number }>("POST", "/danmaku/unlocks", { feature: f, cost: DANMAKU_UNLOCKS[f].cost });
      setUnl(r.data);
      setBuying(null);
      if (f === "danmaku_rainbow") setFx(1);
      setMsg({ kind: "ok", text: `已解锁「${DANMAKU_UNLOCKS[f].label}」，扣除 ${DANMAKU_UNLOCKS[f].cost} 积分，永久有效` });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [word, setWord] = useState("");
  const [, force] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { void loadPool(contentId).then(() => force((n) => n + 1)).catch(() => undefined); }, [contentId]);
  useEffect(() => { if (tab === "send") input.current?.focus(); }, [tab]);

  const send = async () => {
    if (!me) return onNeedLogin("登录后才能发弹幕");
    const t = text.trim();
    if (!t || busy) return;
    const v = videos.get(contentId);
    const tMs = Math.max(0, Math.floor((v?.currentTime ?? 0) * 1000) + 300);
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ item: DanmakuItem }>("POST", `/contents/${contentId}/danmaku`, { t_ms: tMs, text: t, mode, color: fx ? DANMAKU_WHITE : color, fx });
      const list = pools.get(contentId) ?? [];
      const item = r.data.item;
      let i = list.length;
      while (i > 0 && list[i - 1]![1] > item[1]) i--;
      list.splice(i, 0, item);
      pools.set(contentId, list);
      countSubs.forEach((f) => f());
      if (!cfg.on) setDanmakuConfig({ on: true });
      poolSubs.forEach((f) => f(contentId, item));
      setText("");
      setMsg({ kind: "ok", text: "已发送" });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    try {
      await api("DELETE", `/danmaku/${id}`);
      pools.set(contentId, (pools.get(contentId) ?? []).filter((d) => d[0] !== id));
      countSubs.forEach((f) => f());
      force((n) => n + 1);
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const pool = pools.get(contentId) ?? [];
  const mine = pool.filter((d) => d[5]);
  const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms / 1000) % 60)).padStart(2, "0")}`;

  return (
    <BottomSheet label="弹幕" head={<div className="dm-head"><b>弹幕</b><small className="muted">{title} · 共 {pool.length} 条</small></div>} className="dm-sheet" onClose={onClose}>
      <div className="dm-tabs" role="tablist">
        {([["send", "发弹幕"], ["settings", "弹幕设置"], ["list", `我发的 ${mine.length}`]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`chip${tab === k ? " on" : ""}`} onClick={() => setTab(k)}>{l}</button>
        ))}
        <label className="dm-switch"><input type="checkbox" checked={cfg.on} onChange={(e) => setDanmakuConfig({ on: e.target.checked })} /> 显示弹幕</label>
      </div>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {tab === "send" && (
        <form className="dm-send" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <div className="dm-input-row">
            <input ref={input} value={text} maxLength={DANMAKU_MAX_LEN} onChange={(e) => setText(e.target.value)} placeholder={me ? "发个友善的弹幕见证当下" : "登录后发弹幕"} enterKeyHint="send"
              className={fx ? "dm-rainbow-text" : undefined} style={{ color: fx || color === 0xffffff ? undefined : hex(color) }} />
            <button className="btn primary" disabled={busy || !text.trim()}>{busy ? "…" : "发送"}</button>
          </div>
          <small className="muted">{[...text].length}/{DANMAKU_MAX_LEN} · 弹幕会出现在视频当前时间点</small>
          <div className="dm-opt"><span className="muted">位置</span>
            {DANMAKU_MODE_LABEL.map((l, i) => <button type="button" key={l} className={`chip${mode === i ? " on" : ""}`} onClick={() => setMode(i as 0 | 1 | 2)}>{l}</button>)}
          </div>
          <div className="dm-opt dm-opt-top"><span className="muted">颜色</span>
            <div className="dm-colors">
              {DANMAKU_COLORS.map((c) => {
                const locked = c !== DANMAKU_WHITE && !has("danmaku_color");
                const on = !fx && c === color;
                return <button type="button" key={c} aria-label={`颜色 ${hex(c)}${locked ? "（未解锁）" : ""}`} aria-pressed={on} className={`dm-color${on ? " on" : ""}${locked ? " locked" : ""}`} style={{ background: hex(c) }}
                  onClick={() => { if (locked) { if (!me) return onNeedLogin("登录后解锁彩色弹幕"); setBuying("danmaku_color"); return; } setFx(0); setColor(c); }} />;
              })}
              {has("danmaku_color") && (
                <label className={`dm-color dm-custom${!fx && !DANMAKU_COLORS.includes(color) ? " on" : ""}`} title="自选颜色" style={!DANMAKU_COLORS.includes(color) ? { background: hex(color) } : undefined}>
                  <input type="color" value={hex(color)} onChange={(e) => { setFx(0); setColor(parseInt(e.target.value.slice(1), 16)); }} aria-label="自选颜色" />
                </label>
              )}
              <button type="button" className={`dm-color dm-rainbow-dot${fx ? " on" : ""}${has("danmaku_rainbow") ? "" : " locked"}`} aria-pressed={!!fx} aria-label={`七彩动态${has("danmaku_rainbow") ? "" : "（未解锁）"}`}
                onClick={() => { if (!me) return onNeedLogin("登录后解锁七彩弹幕"); if (!has("danmaku_rainbow")) { setBuying(has("danmaku_color") ? "danmaku_rainbow" : "danmaku_color"); return; } setFx(fx ? 0 : 1); }} />
            </div>
          </div>
          {me && (!has("danmaku_color") || !has("danmaku_rainbow")) && !buying && (
            <div className="dm-unlock-row">
              {!has("danmaku_color") && <button type="button" className="dm-unlock-chip" onClick={() => setBuying("danmaku_color")}>🎨 解锁纯色 · {DANMAKU_UNLOCKS.danmaku_color.cost} 积分</button>}
              <button type="button" className="dm-unlock-chip rainbow" onClick={() => setBuying(has("danmaku_color") ? "danmaku_rainbow" : "danmaku_color")} disabled={!has("danmaku_color")} title={has("danmaku_color") ? undefined : "需先解锁纯色"}>
                🌈 解锁七彩动态 · {DANMAKU_UNLOCKS.danmaku_rainbow.cost} 积分{has("danmaku_color") ? "" : "（先解锁纯色）"}
              </button>
            </div>
          )}
          {buying && (
            <div className="dm-unlock-confirm">
              <b>{buying === "danmaku_color" ? "解锁纯色弹幕" : "解锁七彩动态弹幕"}</b>
              <p className="muted">{buying === "danmaku_color"
                ? "10 种预设颜色 + 调色盘自选任意颜色，永久有效。"
                : <>文字带彩虹流光动画，比纯色更显眼，永久有效。<span className="dm-rainbow-text" style={{ fontWeight: 800 }}>预览：好甜啊啊啊</span></>}</p>
              <p style={{ margin: 0 }}>需要 <b>{DANMAKU_UNLOCKS[buying].cost} 积分</b> · 你现在有 {unl?.balance ?? 0} 积分</p>
              <div className="row">
                <button type="button" className="btn small" onClick={() => setBuying(null)} disabled={busy}>取消</button>
                <button type="button" className="btn small primary" onClick={() => void unlock(buying)} disabled={busy || (unl?.balance ?? 0) < DANMAKU_UNLOCKS[buying].cost}>
                  {(unl?.balance ?? 0) < DANMAKU_UNLOCKS[buying].cost ? "积分不足" : busy ? "处理中…" : `确认解锁 · ${DANMAKU_UNLOCKS[buying].cost} 积分`}
                </button>
              </div>
            </div>
          )}
        </form>
      )}
      {tab === "settings" && (
        <div className="dm-settings">
          <label>不透明度 <input type="range" min={0.2} max={1} step={0.05} value={cfg.opacity} onChange={(e) => setDanmakuConfig({ opacity: Number(e.target.value) })} /><span>{Math.round(cfg.opacity * 100)}%</span></label>
          <div className="dm-opt"><span className="muted">显示区域</span>
            {[[0.25, "1/4 屏"], [0.5, "半屏"], [0.75, "3/4 屏"], [1, "全屏"]].map(([v, l]) => <button key={l} className={`chip${cfg.area === v ? " on" : ""}`} onClick={() => setDanmakuConfig({ area: v as number })}>{l}</button>)}
          </div>
          <div className="dm-opt"><span className="muted">字号</span>
            {[[0.8, "小"], [1, "标准"], [1.25, "大"]].map(([v, l]) => <button key={l} className={`chip${cfg.size === v ? " on" : ""}`} onClick={() => setDanmakuConfig({ size: v as number })}>{l}</button>)}
          </div>
          <div className="dm-opt"><span className="muted">速度</span>
            {[[0.75, "慢"], [1, "标准"], [1.4, "快"]].map(([v, l]) => <button key={l} className={`chip${cfg.speed === v ? " on" : ""}`} onClick={() => setDanmakuConfig({ speed: v as number })}>{l}</button>)}
          </div>
          <div className="dm-opt"><span className="muted">屏蔽</span>
            <label className="dm-check"><input type="checkbox" checked={cfg.hideTop} onChange={(e) => setDanmakuConfig({ hideTop: e.target.checked })} /> 顶部</label>
            <label className="dm-check"><input type="checkbox" checked={cfg.hideBottom} onChange={(e) => setDanmakuConfig({ hideBottom: e.target.checked })} /> 底部</label>
            <label className="dm-check"><input type="checkbox" checked={cfg.hideColor} onChange={(e) => setDanmakuConfig({ hideColor: e.target.checked })} /> 彩色</label>
          </div>
          <form className="dm-input-row" onSubmit={(e) => { e.preventDefault(); const w = word.trim(); if (w && !cfg.block.includes(w)) setDanmakuConfig({ block: [...cfg.block, w].slice(0, 100) }); setWord(""); }}>
            <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="添加屏蔽词（含这个词的弹幕不显示）" maxLength={20} />
            <button className="btn">添加</button>
          </form>
          {cfg.block.length > 0 && (
            <div className="dm-words">{cfg.block.map((w) => <button key={w} className="chip" onClick={() => setDanmakuConfig({ block: cfg.block.filter((x) => x !== w) })}>{w} ×</button>)}</div>
          )}
          <small className="muted">设置只保存在这台设备上，所有视频通用。</small>
        </div>
      )}
      {tab === "list" && (
        mine.length === 0 ? <p className="muted">这个视频你还没发过弹幕。</p> : (
          <ul className="dm-list">
            {mine.map((d) => (
              <li key={d[0]}><span className="muted">{clock(d[1])}</span><span style={{ color: d[6] || d[3] === 0xffffff ? undefined : hex(d[3]) }} className={`ellipsis${d[6] ? " dm-rainbow-text" : ""}`}>{d[4]}</span><button className="btn small ghost danger" onClick={() => void remove(d[0])}>删除</button></li>
            ))}
          </ul>
        )
      )}
    </BottomSheet>
  );
}
