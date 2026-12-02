import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError, CSRF_HEADER, errorText } from "../api";
import { AVATAR_MAX_BYTES, AVATAR_OUTPUT_EDGE, AVATAR_SOURCE_MAX_BYTES, AVATAR_SOURCE_MIN_EDGE } from "../../shared/avatars";
import { Avatar } from "./Avatar";

/**
 * 更换头像的浮动视窗：
 *   「表情模板」—— 官方大头去背表情，点一下预览，按「使用」保存；
 *   「上传图片」—— 选图后在圆形裁剪框里拖动、缩放（滑杆 / 滚轮 / 双指）、旋转，导出 256×256。
 * 导出在浏览器里重新编码（WebP，不支持时 PNG / JPG），EXIF 与定位信息一并去掉。
 */

interface Template { key: string; name: string; character: string; mood: string; url: string }
interface AvatarInfo { asset_id: string | null; url: string | null; kind: "default" | "template" | "upload"; upload_enabled: boolean; templates: Template[] }

export const AVATAR_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif";
export const AVATAR_FORMATS_TEXT = "JPG、PNG、WebP、GIF（取第一帧）、iPhone 照片，15 MB 以内，至少 96×96 像素";

const MAX_ZOOM = 5;

function loadImage(f: Blob): Promise<{ img: HTMLImageElement; url: string }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
    img.src = url;
  });
}

const toBlob = (c: HTMLCanvasElement, type: string, q?: number) => new Promise<Blob | null>((r) => c.toBlob(r, type, q));

/** 导出：优先 WebP（保留透明），浏览器不支持时 PNG；仍太大再用 JPG（白底） */
async function encodeAvatar(canvas: HTMLCanvasElement): Promise<Blob> {
  for (const q of [0.9, 0.8, 0.65]) {
    const b = await toBlob(canvas, "image/webp", q);
    if (b && b.type === "image/webp" && b.size <= AVATAR_MAX_BYTES) return b;
    if (b && b.type !== "image/webp") break; // 不支持 WebP 编码（旧版 Safari）
  }
  const png = await toBlob(canvas, "image/png");
  if (png && png.size <= AVATAR_MAX_BYTES) return png;
  const flat = document.createElement("canvas");
  flat.width = canvas.width;
  flat.height = canvas.height;
  const fx = flat.getContext("2d")!;
  fx.fillStyle = "#fff";
  fx.fillRect(0, 0, flat.width, flat.height);
  fx.drawImage(canvas, 0, 0);
  for (const q of [0.9, 0.8, 0.65]) {
    const b = await toBlob(flat, "image/jpeg", q);
    if (b && b.size <= AVATAR_MAX_BYTES) return b;
  }
  throw new ApiError("FILE_TOO_LARGE", "头像压缩后仍然太大，请换一张图片", 413);
}

async function uploadAvatar(blob: Blob): Promise<{ url: string }> {
  const buf = await blob.arrayBuffer();
  let res: Response;
  try {
    res = await fetch("/api/v1/me/avatar/image", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1" }, body: buf });
  } catch {
    throw new ApiError("NETWORK_ERROR", "上传中断，请检查网络后重试", 0);
  }
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(j?.error?.code ?? "NETWORK_ERROR", j?.error?.message ?? `上传失败（HTTP ${res.status}）`, res.status, j?.error?.details);
  return j.data;
}

// ── 裁剪器 ────────────────────────────────────────────────────

interface Crop { zoom: number; rot: number; x: number; y: number }

function Cropper({ img, onCancel, onDone, busy }: { img: HTMLImageElement; onCancel: () => void; onDone: (canvas: HTMLCanvasElement) => void; busy: boolean }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [S, setS] = useState(280);
  const [crop, setCrop] = useState<Crop>({ zoom: 1, rot: 0, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ dist: number; zoom: number } | null>(null);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setS(el.clientWidth || 280);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const sideways = crop.rot % 180 !== 0;
  const ew0 = sideways ? h : w;
  const eh0 = sideways ? w : h;
  const base = S / Math.min(ew0, eh0); // zoom = 1 时短边刚好铺满圆框
  const scale = base * crop.zoom;

  /** 图片必须盖满裁剪框，不能拖出空白 */
  const clamp = useCallback((c: Crop): Crop => {
    const sw = c.rot % 180 !== 0;
    const b = S / Math.min(sw ? h : w, sw ? w : h);
    const s = b * c.zoom;
    const mx = Math.max(0, ((sw ? h : w) * s - S) / 2);
    const my = Math.max(0, ((sw ? w : h) * s - S) / 2);
    return { ...c, x: Math.min(mx, Math.max(-mx, c.x)), y: Math.min(my, Math.max(-my, c.y)) };
  }, [S, w, h]);

  const setZoom = useCallback((z: number) => {
    setCrop((c) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(1, z));
      const k = zoom / c.zoom;
      return clamp({ ...c, zoom, x: c.x * k, y: c.y * k });
    });
  }, [clamp]);

  useEffect(() => setCrop((c) => clamp(c)), [S, clamp]);

  // 滚轮缩放（需要非被动监听才能阻止页面滚动）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setCrop((c) => {
        const zoom = Math.min(MAX_ZOOM, Math.max(1, c.zoom * Math.exp(-e.deltaY * 0.0015)));
        const k = zoom / c.zoom;
        return clamp({ ...c, zoom, x: c.x * k, y: c.y * k });
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clamp]);

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom: crop.zoom };
    }
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, cur);
    if (pointers.current.size >= 2 && gesture.current) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      if (gesture.current.dist > 0) setZoom(gesture.current.zoom * (d / gesture.current.dist));
      return;
    }
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    setCrop((c) => clamp({ ...c, x: c.x + dx, y: c.y + dy }));
  };
  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
  };
  const key = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 20 : 6;
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[e.key]) {
      e.preventDefault();
      const [dx, dy] = moves[e.key]!;
      setCrop((c) => clamp({ ...c, x: c.x + dx, y: c.y + dy }));
    } else if (e.key === "+" || e.key === "=") { e.preventDefault(); setZoom(crop.zoom * 1.1); }
    else if (e.key === "-") { e.preventDefault(); setZoom(crop.zoom / 1.1); }
  };

  const transform = `translate(${crop.x}px, ${crop.y}px) rotate(${crop.rot}deg) scale(${scale})`;
  const imgStyle: React.CSSProperties = { width: w, height: h, marginLeft: -w / 2, marginTop: -h / 2, transform };

  function exportCanvas() {
    const O = AVATAR_OUTPUT_EDGE;
    const k = O / S;
    const canvas = document.createElement("canvas");
    canvas.width = O;
    canvas.height = O;
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.translate(O / 2 + crop.x * k, O / 2 + crop.y * k);
    ctx.rotate((crop.rot * Math.PI) / 180);
    ctx.scale(scale * k, scale * k);
    ctx.drawImage(img, -w / 2, -h / 2);
    onDone(canvas);
  }

  const preview = (p: number) => (
    <span className="av-prev" style={{ width: p, height: p }}>
      <span className="av-prev-inner" style={{ width: S, height: S, transform: `scale(${p / S})` }}>
        <img src={img.src} alt="" style={imgStyle} draggable={false} />
      </span>
    </span>
  );

  return (
    <div className="av-crop">
      <div
        ref={stageRef}
        className="av-stage"
        tabIndex={0}
        role="application"
        aria-label="头像裁剪区：拖动调整位置，滚轮或双指缩放，方向键微调"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
      >
        <img src={img.src} alt="" style={imgStyle} draggable={false} />
        <span className="av-mask" aria-hidden="true" />
      </div>
      <p className="av-tip muted">拖动图片调整位置 · 滚轮或双指缩放</p>
      <div className="av-tools">
        <button type="button" className="btn small ghost" onClick={() => setZoom(crop.zoom / 1.2)} aria-label="缩小">－</button>
        <input type="range" min={1} max={MAX_ZOOM} step={0.01} value={crop.zoom} onChange={(e) => setZoom(Number(e.target.value))} aria-label="缩放" />
        <button type="button" className="btn small ghost" onClick={() => setZoom(crop.zoom * 1.2)} aria-label="放大">＋</button>
        <button type="button" className="btn small ghost" onClick={() => setCrop((c) => clamp({ ...c, rot: (c.rot + 90) % 360 }))} aria-label="向右旋转 90 度">↻ 旋转</button>
        <button type="button" className="btn small ghost" onClick={() => setCrop({ zoom: 1, rot: 0, x: 0, y: 0 })}>重置</button>
      </div>
      <div className="av-previews" aria-label="预览">
        {preview(72)}
        {preview(42)}
        {preview(28)}
        <small className="muted">个人页 · 帖子 · 评论</small>
      </div>
      <div className="av-actions">
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>换一张</button>
        <button type="button" className="btn primary" onClick={exportCanvas} disabled={busy}>{busy ? "正在保存…" : "使用这张头像"}</button>
      </div>
    </div>
  );
}

// ── 浮动视窗 ──────────────────────────────────────────────────

export function AvatarEditor({ name, onClose, onSaved }: { name: string; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const [info, setInfo] = useState<AvatarInfo | null>(null);
  const [tab, setTab] = useState<"template" | "upload">("template");
  const [picked, setPicked] = useState<Template | null>(null);
  const [src, setSrc] = useState<{ img: HTMLImageElement; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<AvatarInfo>("GET", "/me/avatar")
      .then((r) => { setInfo(r.data); if (!r.data.templates.length) setTab("upload"); })
      .catch((e) => setErr(errorText(e)));
  }, []);
  useEffect(() => () => { if (src) URL.revokeObjectURL(src.url); }, [src]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose, busy]);

  async function pickFile(f: File | undefined) {
    if (!f) return;
    setErr(null);
    const lower = f.name.toLowerCase();
    if (f.size > AVATAR_SOURCE_MAX_BYTES) return setErr("图片不能超过 15 MB");
    if (f.type && !f.type.startsWith("image/")) return setErr("请选择图片文件（JPG、PNG、WebP、GIF）");
    try {
      const r = await loadImage(f);
      if (Math.min(r.img.naturalWidth, r.img.naturalHeight) < AVATAR_SOURCE_MIN_EDGE) {
        URL.revokeObjectURL(r.url);
        return setErr(`图片太小了（至少 ${AVATAR_SOURCE_MIN_EDGE}×${AVATAR_SOURCE_MIN_EDGE} 像素），换一张清楚一点的吧`);
      }
      setSrc(r);
    } catch {
      setErr(/\.(heic|heif)$/.test(lower) || /hei[cf]/.test(f.type)
        ? "这个浏览器打不开 HEIC 照片：请用 iPhone 的 Safari 上传，或在 设置 › 相机 › 格式 里选“兼容性最佳”"
        : "无法读取这张图片，请换一张 JPG / PNG / WebP 图片");
    }
  }

  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setErr(null);
    try {
      await fn();
      await onSaved();
      onClose();
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  }

  const saveCrop = (canvas: HTMLCanvasElement) => run(async () => uploadAvatar(await encodeAvatar(canvas)));
  const saveTemplate = () => picked && run(() => api("PUT", "/me/avatar", { template: picked.key }));
  const reset = () => run(() => api("DELETE", "/me/avatar"));

  const groups = new Map<string, Template[]>();
  for (const t of info?.templates ?? []) groups.set(t.character, [...(groups.get(t.character) ?? []), t]);
  const currentUrl = picked?.url ?? info?.url ?? null;
  const uploadOff = info && !info.upload_enabled;

  return createPortal(
    <div className="av-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="av-modal" role="dialog" aria-modal="true" aria-label="更换头像">
        <div className="av-head">
          <b>更换头像</b>
          <button type="button" className="btn small ghost" onClick={onClose} disabled={busy} aria-label="关闭">✕</button>
        </div>
        {!src && (
          <div className="av-current">
            <Avatar name={name} src={currentUrl} size={64} />
            <div>
              <b>{picked ? `预览：${picked.name}` : info?.kind === "template" ? "正在使用表情模板" : info?.kind === "upload" ? "正在使用自己上传的头像" : "正在使用默认头像（昵称首字）"}</b>
              {info && info.kind !== "default" && !picked && <button type="button" className="btn small ghost" onClick={reset} disabled={busy}>恢复默认</button>}
            </div>
          </div>
        )}
        {!src && info && (
          <span className="chips av-tabs" role="group" aria-label="头像来源">
            {info.templates.length > 0 && <button type="button" className="chip" aria-pressed={tab === "template"} onClick={() => setTab("template")}>表情模板</button>}
            <button type="button" className="chip" aria-pressed={tab === "upload"} onClick={() => { setTab("upload"); setPicked(null); }}>上传图片</button>
          </span>
        )}
        {err && <div className="alert error" role="alert">{err}</div>}
        <div className="av-body">
          {!info && !err && <p className="muted">正在加载…</p>}
          {info && tab === "template" && !src && (
            <>
              {[...groups.entries()].map(([who, list]) => (
                <section key={who} className="av-group">
                  <h3>{who}</h3>
                  <div className="av-grid">
                    {list.map((t) => (
                      <button type="button" key={t.key} className={`av-tpl ${picked?.key === t.key ? "on" : ""} ${info.asset_id === `tpl:${t.key}` ? "current" : ""}`} onClick={() => setPicked(t)} aria-pressed={picked?.key === t.key} title={t.name}>
                        <img src={t.url} alt="" loading="lazy" draggable={false} />
                        <small>{t.name}</small>
                      </button>
                    ))}
                  </div>
                </section>
              ))}
            </>
          )}
          {info && tab === "upload" && !src && (
            uploadOff ? (
              <div className="empty compact"><p>暂未开放上传头像{info.templates.length ? "，可以先选用表情模板" : ""}。</p></div>
            ) : (
              <div
                className={`av-drop ${dragOver ? "over" : ""}`}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => { e.preventDefault(); setDragOver(false); void pickFile(e.dataTransfer.files[0]); }}
              >
                <button type="button" className="btn primary" onClick={() => fileRef.current?.click()}>选择图片</button>
                <small className="muted">也可以把图片拖到这里</small>
                <small className="muted">{AVATAR_FORMATS_TEXT}。选好后可以裁剪成圆形，透明背景会保留。</small>
                <input ref={fileRef} type="file" accept={AVATAR_ACCEPT} hidden onChange={(e) => { void pickFile(e.target.files?.[0]); e.target.value = ""; }} />
              </div>
            )
          )}
          {src && <Cropper img={src.img} busy={busy} onCancel={() => setSrc(null)} onDone={saveCrop} />}
        </div>
        {!src && tab === "template" && info && info.templates.length > 0 && (
          <div className="av-actions">
            <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="btn primary" onClick={saveTemplate} disabled={!picked || busy}>{busy ? "正在保存…" : picked ? `使用「${picked.name}」` : "先选一个表情"}</button>
          </div>
        )}
        <small className="muted av-rule">请勿使用他人照片、广告或违规图片；违规头像会被工作人员重置。</small>
      </div>
    </div>,
    document.body,
  );
}
