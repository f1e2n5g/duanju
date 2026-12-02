import { useEffect, useRef, useState } from "react";
import { api, ApiError, CSRF_HEADER, errorText } from "../api";
import { PhotoViewer } from "./PhotoViewer";

/** 贴吧附件：图片（最多 9 张）+ 音频（最多 1 段）。视频统一到二创区投稿。 */

export interface MediaItem {
  id: string;
  kind: "image" | "audio";
  url: string;
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  name: string;
}

export const MAX_IMAGES = 9;
export const MAX_AUDIO = 1;
const IMAGE_MAX = 10 * 1024 * 1024;
const AUDIO_MAX = 20 * 1024 * 1024;
// 画质（站主 2026-11-28）：按短边与总像素限制，长条图不再被压成一条细线
const MAX_SHORT_EDGE = 2160;
const MAX_LONG_EDGE = 16000;
const MAX_PIXELS = 16_000_000; // iPhone Safari 画布上限约 1677 万像素
export const AUDIO_ACCEPT = "audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac";
export const AUDIO_FORMATS_TEXT = "MP3、M4A、AAC、WAV、OGG、FLAC，20 MB 以内";

export const fmtDuration = (ms: number | null) => {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function loadImage(f: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
    img.src = url;
  });
}

/**
 * 图片预处理：重新编码成 JPEG（去掉 EXIF/定位信息、按拍摄方向摆正；短边最多 2160、总像素最多 1600 万）。
 * GIF 原样上传以保留动画；不大的 PNG/WebP 原样上传以保留透明背景。
 * iPhone 的 HEIC 在 Safari 里可以解码，会一并转成 JPEG。
 */
export async function prepareImage(f: File): Promise<{ data: Blob; width: number; height: number }> {
  const lower = f.name.toLowerCase();
  const isGif = f.type === "image/gif" || lower.endsWith(".gif");
  let img: HTMLImageElement;
  try {
    img = await loadImage(f);
  } catch {
    throw new ApiError("VALIDATION_FAILED", /\.(heic|heif)$/.test(lower) || /hei[cf]/.test(f.type)
      ? "这个浏览器打不开 HEIC 照片：请用 iPhone 的 Safari 上传，或在 设置 › 相机 › 格式 里选“兼容性最佳”"
      : "无法读取这张图片，请换一张 JPG / PNG / GIF / WebP 图片", 422);
  }
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (isGif) {
    if (f.size > IMAGE_MAX) throw new ApiError("FILE_TOO_LARGE", "GIF 动图不能超过 10 MB", 413);
    return { data: f, width: w, height: h };
  }
  const scale = Math.min(1, MAX_SHORT_EDGE / Math.min(w, h), MAX_LONG_EDGE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
  if ((f.type === "image/png" || f.type === "image/webp") && scale === 1 && f.size <= 3 * 1024 * 1024) return { data: f, width: w, height: h };
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff"; // 透明背景转 JPEG 时填白
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(img, 0, 0, cw, ch);
  for (const q of [0.9, 0.82, 0.72, 0.6]) {
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= IMAGE_MAX) return { data: blob, width: cw, height: ch };
  }
  throw new ApiError("FILE_TOO_LARGE", "图片太大，压缩后仍超过 10 MB", 413);
}

function audioDuration(f: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f);
    const a = document.createElement("audio");
    const done = (v: number | null) => { URL.revokeObjectURL(url); resolve(v); };
    const t = setTimeout(() => done(null), 6000);
    a.preload = "metadata";
    a.onloadedmetadata = () => { clearTimeout(t); done(Number.isFinite(a.duration) ? Math.round(a.duration * 1000) : null); };
    a.onerror = () => { clearTimeout(t); done(null); };
    a.src = url;
  });
}

export async function uploadPostMedia(f: File, kind: "image" | "audio"): Promise<MediaItem> {
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1", "X-File-Name": encodeURIComponent(f.name.slice(0, 150)) };
  let data: Blob;
  if (kind === "image") {
    const p = await prepareImage(f);
    data = p.data;
    headers["X-Width"] = String(p.width);
    headers["X-Height"] = String(p.height);
  } else {
    if (f.size > AUDIO_MAX) throw new ApiError("FILE_TOO_LARGE", "音频不能超过 20 MB", 413);
    data = f;
    const d = await audioDuration(f);
    if (d) headers["X-Duration-Ms"] = String(d);
  }
  let buf: ArrayBuffer;
  try {
    buf = await data.arrayBuffer(); // 先读进内存：手机相册 / 文件 App 的文件直接发送偶尔会失败
  } catch {
    throw new ApiError("NETWORK_ERROR", "手机没能读出这个文件，请先保存到相册或“文件”后再选", 0);
  }
  let res: Response;
  try {
    res = await fetch(`/api/v1/community/media?kind=${kind}`, { method: "PUT", credentials: "same-origin", headers, body: buf });
  } catch {
    throw new ApiError("NETWORK_ERROR", "上传中断，请检查网络后重试", 0);
  }
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(j?.error?.code ?? "NETWORK_ERROR", j?.error?.message ?? `上传失败（HTTP ${res.status}）`, res.status, j?.error?.details);
  return j.data as MediaItem;
}

type Slot = { key: string; kind: "image" | "audio"; name: string; preview: string | null; item: MediaItem | null; error: string | null };

/**
 * 发帖用的附件选择器。onChange 给出已上传完成的附件（按显示顺序）与是否还有上传中的项目。
 * resetKey 改变时清空（发帖成功后）。
 */
export function MediaPicker({ onChange, resetKey }: { onChange: (items: MediaItem[], busy: boolean) => void; resetKey: number }) {
  const [slots, setSlots] = useState<Slot[]>([]);
  const imgInput = useRef<HTMLInputElement>(null);
  const audInput = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { setSlots([]); setNote(null); }, [resetKey]);
  useEffect(() => {
    onChange(slots.filter((s) => s.item).map((s) => s.item!), slots.some((s) => !s.item && !s.error));
  }, [slots]); // eslint-disable-line react-hooks/exhaustive-deps

  const images = slots.filter((s) => s.kind === "image").length;
  const audios = slots.filter((s) => s.kind === "audio").length;

  async function add(files: FileList | null, kind: "image" | "audio") {
    if (!files?.length) return;
    setNote(null);
    const room = kind === "image" ? MAX_IMAGES - images : MAX_AUDIO - audios;
    const list = [...files].slice(0, Math.max(0, room));
    if (files.length > list.length) setNote(kind === "image" ? `每篇最多 ${MAX_IMAGES} 张图片` : `每篇最多 ${MAX_AUDIO} 段音频`);
    const fresh: Slot[] = list.map((f) => ({ key: crypto.randomUUID(), kind, name: f.name, preview: kind === "image" ? URL.createObjectURL(f) : null, item: null, error: null }));
    setSlots((s) => [...s, ...fresh]);
    // 逐个上传，手机网络下比并发更稳
    for (let i = 0; i < list.length; i++) {
      const key = fresh[i]!.key;
      try {
        const item = await uploadPostMedia(list[i]!, kind);
        setSlots((s) => s.map((x) => (x.key === key ? { ...x, item } : x)));
      } catch (e) {
        setSlots((s) => s.map((x) => (x.key === key ? { ...x, error: errorText(e) } : x)));
      }
    }
  }
  const [pending, setPending] = useState<MediaItem[]>([]);
  async function findPending() {
    try {
      setPending((await api<MediaItem[]>("GET", "/community/media/pending")).data);
      setNote("已加载未发布附件。");
    } catch (e) { setNote(errorText(e)); }
  }
  async function discard(id: string) {
    try {
      await api("DELETE", `/community/media/${id}`);
      setPending((items) => items.filter((m) => m.id !== id));
      return true;
    } catch (e) { setNote(errorText(e)); return false; }
  }
  async function remove(slot: Slot) {
    if (slot.item && !(await discard(slot.item.id))) return;
    if (slot.preview) URL.revokeObjectURL(slot.preview);
    setSlots((s) => s.filter((x) => x.key !== slot.key));
  }

  return (
    <div className="stack media-picker">
      {slots.some((s) => s.kind === "image") && (
        <div className="media-thumbs">
          {slots.filter((s) => s.kind === "image").map((s) => (
            <div key={s.key} className={`media-thumb ${s.error ? "failed" : ""}`}>
              {s.preview && <img src={s.preview} alt={s.name} />}
              {!s.item && !s.error && <span className="media-thumb-state">上传中…</span>}
              {s.error && <span className="media-thumb-state" title={s.error}>失败</span>}
              <button type="button" className="media-remove" disabled={!s.item && !s.error} aria-label={`删除 ${s.name}`} onClick={() => remove(s)}>×</button>
            </div>
          ))}
        </div>
      )}
      {slots.filter((s) => s.kind === "audio").map((s) => (
        <div key={s.key} className="media-audio-row">
          <span>🎵 {s.name}{s.item?.duration_ms ? ` · ${fmtDuration(s.item.duration_ms)}` : ""}</span>
          <small className={s.error ? "err" : "muted"}>{s.error ?? (s.item ? "已上传" : "上传中…")}</small>
          <button type="button" className="btn small ghost" disabled={!s.item && !s.error} onClick={() => remove(s)}>删除</button>
        </div>
      ))}
      {[...new Set(slots.map((s) => s.error).filter(Boolean))].map((message) => <small key={message} className="err">{message}</small>)}
      <button type="button" className="btn small ghost" onClick={findPending}>找回未发布附件</button>
      {pending.filter((m) => !slots.some((s) => s.item?.id === m.id)).map((m) => (
        <div className="row" key={m.id}>
          {m.kind === "image" && <img src={m.url} width={40} height={40} alt="" loading="lazy" />}
          <span>{m.name}</span>
          <button type="button" className="btn small" disabled={m.kind === "image" ? images >= MAX_IMAGES : audios >= MAX_AUDIO}
            onClick={() => setSlots((items) => [...items, { key: m.id, item: m, kind: m.kind, name: m.name, preview: m.kind === "image" ? m.url : null, error: null }])}>用于本帖</button>
          <button type="button" className="btn small ghost" onClick={() => discard(m.id)}>删除</button>
        </div>
      ))}
      <div className="row">
        <button type="button" className="btn small" disabled={images >= MAX_IMAGES} onClick={() => imgInput.current?.click()}>🖼 图片 {images}/{MAX_IMAGES}</button>
        <button type="button" className="btn small" disabled={audios >= MAX_AUDIO} onClick={() => audInput.current?.click()}>🎵 音频</button>
        {note && <small className="muted">{note}</small>}
      </div>
      <input ref={imgInput} type="file" accept="image/*" multiple hidden onChange={(e) => { void add(e.target.files, "image"); e.target.value = ""; }} />
      <input ref={audInput} type="file" accept={AUDIO_ACCEPT} hidden onChange={(e) => { void add(e.target.files, "audio"); e.target.value = ""; }} />
    </div>
  );
}

/** 帖子详情：图片宫格，点开进入照片查看器（只有查看器里能放大） */
export function PostImages({ images }: { images: MediaItem[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!images.length) return null;
  return (
    <>
      <div className={`post-images n${Math.min(images.length, 3)}`}>
        {images.map((m, i) => {
          const tall = !!(m.width && m.height && m.height / m.width > 2.2);
          return (
            <button key={m.id} type="button" className={`post-image${tall ? " tall" : ""}`} onClick={() => setOpen(i)} aria-label={`查看第 ${i + 1} 张图片`}>
              <img src={m.url} alt="" loading="lazy" decoding="async" style={images.length === 1 && m.width && m.height && !tall ? { aspectRatio: `${m.width} / ${m.height}` } : undefined} />
              {m.mime === "image/gif" && <span className="gif-badge">GIF</span>}
              {tall && <span className="gif-badge long">长图</span>}
            </button>
          );
        })}
      </div>
      {open !== null && <PhotoViewer images={images} start={open} onClose={() => setOpen(null)} />}
    </>
  );
}

export function PostAudio({ audio }: { audio: MediaItem[] }) {
  if (!audio.length) return null;
  return (
    <div className="stack">
      {audio.map((a) => (
        <div key={a.id} className="post-audio">
          <small className="muted">🎵 {a.name || "音频"}{a.duration_ms ? ` · ${fmtDuration(a.duration_ms)}` : ""}</small>
          <audio controls preload="metadata" src={a.url} />
        </div>
      ))}
    </div>
  );
}
