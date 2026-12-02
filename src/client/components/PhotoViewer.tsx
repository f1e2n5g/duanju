import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface ViewerImage { url: string; width: number | null; height: number | null; mime?: string }

/**
 * 照片查看器（贴吧 / 官方动态）：
 * - 只有这里能放大：双指捏合、双击 / 双点、电脑滚轮；放大后拖动查看细节。整站其他页面已锁定双指缩放。
 * - 放大时改的是图片实际显示尺寸（不是 CSS 缩放），浏览器按原图像素重新绘制，放大也清楚。
 * - 长条图（长截图、条漫）默认铺满宽度、从顶部开始，上下拖动浏览。
 * - 未放大时左右滑动切换图片，下滑关闭；点一下空白处关闭。
 */
export function PhotoViewer({ images, start, onClose }: { images: ViewerImage[]; start: number; onClose: () => void }) {
  const [idx, setIdx] = useState(start);
  const [vw, setVw] = useState(() => window.innerWidth);
  const [vh, setVh] = useState(() => window.innerHeight);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const [swipe, setSwipe] = useState({ dx: 0, dy: 0 });
  const [hint, setHint] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const cur = images[idx]!;

  // 视窗尺寸
  useEffect(() => {
    const onResize = () => { setVw(window.innerWidth); setVh(window.innerHeight); };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); window.visualViewport?.removeEventListener("resize", onResize); };
  }, []);

  // 打开期间锁住背后页面的滚动
  useEffect(() => {
    const html = document.documentElement;
    const prev = html.style.overflow;
    html.style.overflow = "hidden";
    const t = window.setTimeout(() => setHint(false), 2600);
    return () => { html.style.overflow = prev; window.clearTimeout(t); };
  }, []);

  useEffect(() => {
    setNat(cur.width && cur.height ? { w: cur.width, h: cur.height } : null);
    setLoaded(false);
  }, [idx, cur.width, cur.height]);

  // 基础尺寸：普通图完整放进屏幕；长条图铺满宽度
  const w = nat?.w ?? vw;
  const h = nat?.h ?? vh;
  const tall = h / w > (vh / vw) * 1.6;
  const fit = tall ? Math.min(vw / w, 1.6) : Math.min(vw / w, vh / h);
  const bw = Math.max(1, w * fit);
  const bh = Math.max(1, h * fit);
  // 最大放大：至少 4 倍，或看清原图每个像素后再放大 2 倍
  const maxS = Math.min(12, Math.max(4, (w / bw) * 2));

  const clamp = useCallback((s: number, x: number, y: number) => {
    const W = bw * s;
    const H = bh * s;
    const cx = W <= vw ? (vw - W) / 2 : Math.min(0, Math.max(vw - W, x));
    const cy = H <= vh ? (vh - H) / 2 : Math.min(0, Math.max(vh - H, y));
    return { s, x: cx, y: cy };
  }, [bw, bh, vw, vh]);

  // 换图 / 转屏时重置：长条图从顶部开始
  useLayoutEffect(() => { setView(clamp(1, (vw - bw) / 2, tall ? 0 : (vh - bh) / 2)); setSwipe({ dx: 0, dy: 0 }); }, [idx, bw, bh, vw, vh]); // eslint-disable-line react-hooks/exhaustive-deps

  const zoomAt = useCallback((ns: number, px: number, py: number) => {
    const v = viewRef.current;
    const s = Math.min(maxS, Math.max(1, ns));
    const k = s / v.s;
    setView(clamp(s, px - (px - v.x) * k, py - (py - v.y) * k));
  }, [clamp, maxS]);

  const go = useCallback((d: number) => setIdx((i) => Math.min(images.length - 1, Math.max(0, i + d))), [images.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "+" || e.key === "=") zoomAt(viewRef.current.s * 1.5, vw / 2, vh / 2);
      else if (e.key === "-") zoomAt(viewRef.current.s / 1.5, vw / 2, vh / 2);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, go, zoomAt, vw, vh]);

  // 电脑滚轮：以鼠标位置为中心缩放（需非被动监听才能阻止页面滚动）
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        if (!e.ctrlKey && tall && v.s === 1) { setView(clamp(1, v.x, v.y - e.deltaY)); return; }
        zoomAt(v.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0022)), e.clientX, e.clientY);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt, clamp, tall]);

  // 触摸 / 鼠标手势
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const g = useRef<{ mode: "none" | "pan" | "pinch" | "swipe"; sx: number; sy: number; vx: number; vy: number; vs: number; d0: number; mx: number; my: number; moved: boolean; t: number } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const tapTimer = useRef<number | null>(null);

  const begin = () => {
    const list = [...pts.current.values()];
    const v = viewRef.current;
    if (list.length >= 2) {
      const [a, b] = list as [{ x: number; y: number }, { x: number; y: number }];
      g.current = { mode: "pinch", sx: 0, sy: 0, vx: v.x, vy: v.y, vs: v.s, d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, moved: true, t: Date.now() };
    } else if (list.length === 1) {
      const p = list[0]!;
      const pannable = v.s > 1.01 || bh > vh + 1 || bw > vw + 1;
      g.current = { mode: pannable ? "pan" : "swipe", sx: p.x, sy: p.y, vx: v.x, vy: v.y, vs: v.s, d0: 0, mx: 0, my: 0, moved: false, t: Date.now() };
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const wasMoved = g.current?.moved ?? false;
    begin();
    if (g.current && pts.current.size > 1) g.current.moved = true;
    else if (g.current && wasMoved && pts.current.size === 1) g.current.moved = true;
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pts.current.has(e.pointerId)) return;
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const st = g.current;
    if (!st) return;
    if (st.mode === "pinch") {
      const [a, b] = [...pts.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      if (!b) return;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const s = Math.min(maxS * 1.15, Math.max(0.85, st.vs * (d / st.d0)));
      const k = s / st.vs;
      // 以两指中点为中心缩放，并跟随两指平移
      const x = mx - (st.mx - st.vx) * k;
      const y = my - (st.my - st.vy) * k;
      setView({ s, x, y });
      return;
    }
    const dx = e.clientX - st.sx;
    const dy = e.clientY - st.sy;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) st.moved = true;
    if (st.mode === "pan") setView(clamp(viewRef.current.s, st.vx + dx, st.vy + dy));
    else setSwipe({ dx, dy: Math.abs(dy) > Math.abs(dx) ? dy : 0 });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!pts.current.has(e.pointerId)) return;
    pts.current.delete(e.pointerId);
    const st = g.current;
    if (!st) return;
    if (st.mode === "pinch") {
      // 松手：回弹到允许范围
      const v = viewRef.current;
      const s = Math.min(maxS, Math.max(1, v.s));
      const k = s / v.s;
      setView(clamp(s, vw / 2 - (vw / 2 - v.x) * k, vh / 2 - (vh / 2 - v.y) * k));
      if (pts.current.size === 1) { begin(); if (g.current) g.current.moved = true; } else g.current = null;
      return;
    }
    if (pts.current.size > 0) return;
    if (st.mode === "swipe" && st.moved) {
      if (swipe.dy > 110) { onClose(); return; }
      if (swipe.dx < -60 && idx < images.length - 1) go(1);
      else if (swipe.dx > 60 && idx > 0) go(-1);
      setSwipe({ dx: 0, dy: 0 });
    }
    g.current = null;
    if (st.moved) return;
    // 点击：双击放大 / 还原；单击空白处关闭
    const now = Date.now();
    const x = e.clientX, y = e.clientY;
    const lt = lastTap.current;
    if (lt && now - lt.t < 300 && Math.hypot(lt.x - x, lt.y - y) < 40) {
      if (tapTimer.current) window.clearTimeout(tapTimer.current);
      lastTap.current = null;
      const v = viewRef.current;
      if (v.s > 1.05) setView(clamp(1, (vw - bw) / 2, tall ? v.y / v.s : (vh - bh) / 2));
      else zoomAt(Math.min(maxS, Math.max(2.5, tall ? vw / bw * 2 : 2.5)), x, y);
      return;
    }
    lastTap.current = { t: now, x, y };
    const onImage = (e.target as HTMLElement).tagName === "IMG";
    tapTimer.current = window.setTimeout(() => { lastTap.current = null; if (!onImage && viewRef.current.s <= 1.01) onClose(); }, 300);
  };

  useEffect(() => () => { if (tapTimer.current) window.clearTimeout(tapTimer.current); }, []);

  const W = bw * view.s;
  const H = bh * view.s;
  const zoomed = view.s > 1.01;
  const fade = swipe.dy > 0 ? Math.max(0.35, 1 - swipe.dy / 400) : 1;

  return createPortal(
    <div
      ref={rootRef}
      className="photo-viewer"
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      style={{ background: `rgb(0 0 0 / ${0.94 * fade})` }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onContextMenu={(e) => { if (zoomed) e.preventDefault(); }}
    >
      {!loaded && <span className="pv-loading" aria-hidden="true" />}
      <img
        key={cur.url}
        src={cur.url}
        alt=""
        draggable={false}
        decoding="async"
        onLoad={(e) => { const im = e.currentTarget; setLoaded(true); if (!nat || Math.abs(nat.w / nat.h - im.naturalWidth / im.naturalHeight) > 0.01) setNat({ w: im.naturalWidth, h: im.naturalHeight }); }}
        style={{ width: W, height: H, transform: `translate3d(${view.x + swipe.dx}px, ${view.y + swipe.dy}px, 0)`, opacity: loaded ? 1 : 0.0001 }}
      />
      <div className="pv-bar" onPointerDown={(e) => e.stopPropagation()}>
        {images.length > 1 && <span className="pv-count">{idx + 1} / {images.length}</span>}
        {zoomed && <button type="button" className="pv-btn pill" onClick={() => setView(clamp(1, (vw - bw) / 2, tall ? 0 : (vh - bh) / 2))}>{Math.round(view.s * 100)}% · 还原</button>}
        <button type="button" className="pv-btn" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      {images.length > 1 && !zoomed && (
        <>
          <button type="button" className="pv-nav prev" disabled={idx === 0} aria-label="上一张" onPointerDown={(e) => e.stopPropagation()} onClick={() => go(-1)}>‹</button>
          <button type="button" className="pv-nav next" disabled={idx === images.length - 1} aria-label="下一张" onPointerDown={(e) => e.stopPropagation()} onClick={() => go(1)}>›</button>
        </>
      )}
      {hint && <span className="pv-hint">双指或双击放大{tall ? " · 上下拖动看长图" : ""}</span>}
    </div>,
    document.body,
  );
}
