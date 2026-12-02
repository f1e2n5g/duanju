import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import {
  DEFAULT_READER_PREFS,
  isDarkReaderTheme,
  type ReaderPrefs,
  type ReaderThemeKey,
} from "../shared/novels";

const PREFS_KEY = "wkkw-reader-prefs-v1";
const LOCAL_PROG_KEY = "wkkw-novel-local-progress-v1";

export interface LocalReadEntry {
  novel_id: string;
  novel_title: string;
  chapter_no: number;
  chapter_title: string;
  scroll_ratio: number;
  updated_at: number;
}

export function loadLocalPrefs(): ReaderPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_READER_PREFS };
    const p = JSON.parse(raw) as Partial<ReaderPrefs>;
    return { ...DEFAULT_READER_PREFS, ...p };
  } catch {
    return { ...DEFAULT_READER_PREFS };
  }
}

export function saveLocalPrefs(prefs: ReaderPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式忽略 */
  }
}

export function useReaderPrefs(loggedIn: boolean) {
  const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadLocalPrefs());
  const saveTimer = useRef<number | null>(null);
  const loadedRemote = useRef(false);

  useEffect(() => {
    if (!loggedIn || loadedRemote.current) return;
    loadedRemote.current = true;
    void api<ReaderPrefs>("GET", "/me/reader-prefs")
      .then((r) => {
        const merged = { ...DEFAULT_READER_PREFS, ...r.data };
        setPrefs(merged);
        saveLocalPrefs(merged);
      })
      .catch(() => undefined);
  }, [loggedIn]);

  const updatePrefs = useCallback(
    (patch: Partial<ReaderPrefs> | ((cur: ReaderPrefs) => ReaderPrefs)) => {
      setPrefs((cur) => {
        const next = typeof patch === "function" ? patch(cur) : { ...cur, ...patch };
        if (next.theme !== cur.theme) {
          if (isDarkReaderTheme(next.theme)) next.lastDarkTheme = next.theme as "sepia-dark" | "dark";
          else next.lastLightTheme = next.theme as "paper" | "green" | "white" | "warm-pink";
        }
        saveLocalPrefs(next);
        if (loggedIn) {
          if (saveTimer.current) window.clearTimeout(saveTimer.current);
          saveTimer.current = window.setTimeout(() => {
            void api("PUT", "/me/reader-prefs", next).catch(() => undefined);
          }, 500);
        }
        return next;
      });
    },
    [loggedIn],
  );

  const toggleDayNight = useCallback(() => {
    updatePrefs((cur) => {
      const target: ReaderThemeKey = isDarkReaderTheme(cur.theme) ? cur.lastLightTheme : cur.lastDarkTheme;
      return { ...cur, theme: target };
    });
  }, [updatePrefs]);

  useEffect(() => () => { if (saveTimer.current) window.clearTimeout(saveTimer.current); }, []);

  return { prefs, updatePrefs, toggleDayNight };
}

export function loadLocalReadProgress(): Record<string, LocalReadEntry> {
  try {
    const raw = localStorage.getItem(LOCAL_PROG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, LocalReadEntry>) : {};
  } catch {
    return {};
  }
}

export function saveLocalReadProgress(entry: LocalReadEntry) {
  try {
    const all = loadLocalReadProgress();
    all[entry.novel_id] = entry;
    // 只保留最近 40 本本地进度
    const sorted = Object.values(all).sort((a, b) => b.updated_at - a.updated_at).slice(0, 40);
    const next: Record<string, LocalReadEntry> = {};
    for (const x of sorted) next[x.novel_id] = x;
    localStorage.setItem(LOCAL_PROG_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function latestLocalRead(): LocalReadEntry | null {
  const vals = Object.values(loadLocalReadProgress()).sort((a, b) => b.updated_at - a.updated_at);
  return vals[0] ?? null;
}

/** 自动识别 UTF-8 或 GB18030/GBK 编码读取 TXT 文件，避免中文小说乱码 */
export async function decodeTxtFile(file: File): Promise<string> {
  if (file.size > 16 * 1024 * 1024) throw new Error("文件超过 16 MB，请拆分后再导入。");
  const buf = await file.arrayBuffer();
  const signature = new DataView(buf);
  const zip = buf.byteLength >= 4 && [0x504b0304, 0x504b0506, 0x504b0708].includes(signature.getUint32(0));
  if (/\.docx$/i.test(file.name)) {
    if (!zip) throw new Error("无法读取 Word 文档，请用 Word 另存为 .docx 后重试。");
    try {
      const { unzipSync, strFromU8 } = await import("fflate");
      const part = "word/document.xml";
      const entries = unzipSync(new Uint8Array(buf), { filter: entry => entry.name === part && entry.originalSize <= 16 * 1024 * 1024 });
      const xml = entries[part];
      if (!xml) throw new Error();
      const doc = new DOMParser().parseFromString(strFromU8(xml), "application/xml");
      if (doc.querySelector("parsererror") || doc.documentElement.localName !== "document") throw new Error();
      const ns = doc.documentElement.namespaceURI;
      return Array.from(doc.getElementsByTagNameNS(ns, "p"), paragraph =>
        Array.from(paragraph.getElementsByTagNameNS(ns, "*"), node =>
          node.localName === "t" ? node.textContent : node.localName === "br" ? "\n" : node.localName === "tab" ? "\t" : ""
        ).join("")
      ).join("\n");
    } catch {
      throw new Error("无法读取 Word 正文。请确认文档未加密，或另存为纯文本（.txt）后重试。");
    }
  }
  if (zip || /\.(doc|zip)$/i.test(file.name) || (buf.byteLength >= 4 && signature.getUint32(0) === 0xd0cf11e0)) {
    throw new Error("请选择 TXT 或 Word（.docx）文件。压缩包请先解压，旧版 .doc 请另存为 .docx。");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf);
    } catch {
      return new TextDecoder("utf-8").decode(buf);
    }
  }
}

/** 将用户选的封面图规范化为符合宽高限制（120..2400px）的 JPEG/PNG/WebP 二进制 */
export async function prepareNovelCoverBytes(file: File): Promise<Uint8Array> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法读取该图片，请换一张 JPG/PNG/WebP 图片"));
      el.src = url;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w < 120 || h < 120) throw new Error("封面尺寸太小，宽高至少需要 120 像素");
    const needConvert =
      !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
      w > 1800 ||
      h > 1800 ||
      file.size > 1.5 * 1024 * 1024;
    if (!needConvert) return new Uint8Array(await file.arrayBuffer());
    const scale = Math.min(1, 1400 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(120, Math.round(w * scale));
    canvas.height = Math.max(120, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return new Uint8Array(await file.arrayBuffer());
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.9));
    if (!blob) return new Uint8Array(await file.arrayBuffer());
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

