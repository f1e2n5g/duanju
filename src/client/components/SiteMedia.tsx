import { useRef, useState } from "react";
import { ApiError, CSRF_HEADER, errorText } from "../api";
import { prepareImage } from "./PostMedia";
import { PhotoViewer } from "./PhotoViewer";

/** 站内附件（客服截图、投票选项图片 / 短视频）：上传、预览、删除 */
export interface SiteMedia { id: string; kind: "image" | "video"; url: string; mime: string; width: number | null; height: number | null; duration_ms: number | null; size_bytes: number }

const VIDEO_MAX = 50 * 1024 * 1024;
const GUEST_KEY = "wkkw-guest-key";

/** 访客上传用的随机钥匙（只存在本机这个分页里），提交反馈时用来证明附件是自己传的 */
export function guestKey(): string {
  try {
    let k = sessionStorage.getItem(GUEST_KEY);
    if (!k) {
      const a = new Uint8Array(24);
      crypto.getRandomValues(a);
      k = btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      sessionStorage.setItem(GUEST_KEY, k);
    }
    return k;
  } catch {
    return "";
  }
}

function videoMeta(f: File): Promise<{ w: number; h: number; ms: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f);
    const v = document.createElement("video");
    const done = (x: { w: number; h: number; ms: number } | null) => { URL.revokeObjectURL(url); resolve(x); };
    const t = setTimeout(() => done(null), 8000);
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => { clearTimeout(t); done({ w: v.videoWidth, h: v.videoHeight, ms: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : 0 }); };
    v.onerror = () => { clearTimeout(t); done(null); };
    v.src = url;
  });
}

export async function uploadSiteMedia(f: File, purpose: "support" | "poll", kind: "image" | "video", guest = false): Promise<SiteMedia> {
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1", "X-File-Name": encodeURIComponent(f.name.slice(0, 150)) };
  if (guest) headers["X-Guest-Key"] = guestKey();
  let body: Blob;
  if (kind === "image") {
    const p = await prepareImage(f);
    body = p.data;
    headers["X-Width"] = String(p.width);
    headers["X-Height"] = String(p.height);
  } else {
    if (f.size > VIDEO_MAX) throw new ApiError("FILE_TOO_LARGE", "视频不能超过 50 MB（建议 60 秒以内）", 413);
    const m = await videoMeta(f);
    if (!m) throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "这个视频浏览器播放不了，请导出成 MP4（H.264）再上传", 415);
    headers["X-Width"] = String(m.w);
    headers["X-Height"] = String(m.h);
    if (m.ms) headers["X-Duration-Ms"] = String(m.ms);
    body = f;
  }
  let res: Response;
  try {
    res = await fetch(`/api/v1/site-media?purpose=${purpose}&kind=${kind}`, { method: "PUT", credentials: "same-origin", headers, body: kind === "image" ? await body.arrayBuffer() : body });
  } catch {
    throw new ApiError("NETWORK_ERROR", "上传中断，请检查网络后重试", 0);
  }
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(j?.error?.code ?? "NETWORK_ERROR", j?.error?.message ?? `上传失败（HTTP ${res.status}）`, res.status, j?.error?.details);
  return j.data as SiteMedia;
}

export async function deleteSiteMedia(id: string, guest = false) {
  await fetch(`/api/v1/site-media/${id}`, { method: "DELETE", credentials: "same-origin", headers: { [CSRF_HEADER]: "1", ...(guest ? { "X-Guest-Key": guestKey() } : {}) } }).catch(() => undefined);
}

/** 附件选择器：选图（可多张）/ 视频，上传后回传结果 */
export function SiteMediaPicker({ items, onChange, purpose, max, allowVideo = false, guest = false, label = "添加图片" }: {
  items: SiteMedia[]; onChange: (items: SiteMedia[], busy: boolean) => void; purpose: "support" | "poll"; max: number; allowVideo?: boolean; guest?: boolean; label?: string;
}) {
  const [busy, setBusy] = useState(0);
  const [err, setErr] = useState("");
  const imgRef = useRef<HTMLInputElement>(null);
  const vidRef = useRef<HTMLInputElement>(null);
  const current = useRef(items);
  current.current = items;
  const add = async (files: FileList | null, kind: "image" | "video") => {
    if (!files?.length) return;
    setErr("");
    const list = [...files].slice(0, Math.max(0, max - current.current.length));
    if (!list.length) { setErr(`最多 ${max} 个附件`); return; }
    if (kind === "video" && current.current.some((m) => m.kind === "video")) { setErr("最多 1 段视频"); return; }
    setBusy((n) => n + list.length);
    onChange(current.current, true);
    for (const f of list) {
      try {
        const m = await uploadSiteMedia(f, purpose, kind, guest);
        current.current = [...current.current, m];
        onChange(current.current, true);
      } catch (e) {
        setErr(errorText(e));
      } finally {
        setBusy((n) => n - 1);
      }
    }
    onChange(current.current, false);
  };
  const remove = (m: SiteMedia) => {
    const next = current.current.filter((x) => x.id !== m.id);
    onChange(next, busy > 0);
    void deleteSiteMedia(m.id, guest);
  };
  return (
    <div className="site-media-picker">
      <div className="site-media-grid">
        {items.map((m) => (
          <div key={m.id} className="site-media-tile">
            {m.kind === "image" ? <img src={m.url} alt="" /> : <video src={m.url} muted playsInline preload="metadata" />}
            {m.kind === "video" && <span className="site-media-badge">视频</span>}
            <button type="button" className="site-media-x" onClick={() => remove(m)} aria-label="删除">×</button>
          </div>
        ))}
        {items.length < max && (
          <button type="button" className="site-media-add" onClick={() => imgRef.current?.click()} disabled={busy > 0}>
            {busy > 0 ? "上传中…" : `＋ ${label}`}
          </button>
        )}
        {allowVideo && items.length < max && !items.some((m) => m.kind === "video") && (
          <button type="button" className="site-media-add" onClick={() => vidRef.current?.click()} disabled={busy > 0}>＋ 短视频</button>
        )}
      </div>
      <input ref={imgRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void add(e.target.files, "image"); e.target.value = ""; }} />
      {allowVideo && <input ref={vidRef} type="file" accept="video/mp4,video/webm" hidden onChange={(e) => { void add(e.target.files, "video"); e.target.value = ""; }} />}
      {allowVideo && <small className="muted">视频：MP4 / WebM，50 MB 以内，建议 60 秒内</small>}
      {err && <div className="alert error" role="alert">{err}</div>}
    </div>
  );
}

/** 展示附件：图片点开大图，视频直接播放 */
export function SiteMediaGallery({ media, compact = false }: { media: SiteMedia[]; compact?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const images = media.filter((m) => m.kind === "image");
  const videos = media.filter((m) => m.kind === "video");
  if (!media.length) return null;
  return (
    <div className={`site-media-gallery${compact ? " compact" : ""}`}>
      {videos.map((v) => <video key={v.id} className="site-media-video" src={v.url} controls playsInline preload="metadata" />)}
      {images.length > 0 && (
        <div className="site-media-grid">
          {images.map((m, i) => (
            <button key={m.id} type="button" className="site-media-tile" onClick={() => setOpen(i)} aria-label={`查看第 ${i + 1} 张图`}>
              <img src={m.url} alt="" loading="lazy" decoding="async" />
            </button>
          ))}
        </div>
      )}
      {open !== null && <PhotoViewer images={images.map((m) => ({ id: m.id, url: m.url, width: m.width, height: m.height }))} start={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
