/** 小说模块共享常量与纯逻辑（前后端共用） */

export const NOVEL_CATEGORIES = [
  { key: "sweet", label: "同人甜宠", gradient: "linear-gradient(155deg, #4b2545 0%, #9b4b6a 55%, #e5989b 100%)" },
  { key: "campus", label: "校园日常", gradient: "linear-gradient(155deg, #1b3a5c 0%, #3a6ea5 55%, #8ecae6 100%)" },
  { key: "urban", label: "都市情感", gradient: "linear-gradient(155deg, #2d264b 0%, #5b4b8a 55%, #a594f9 100%)" },
  { key: "ancient", label: "古风架空", gradient: "linear-gradient(155deg, #213c35 0%, #3d6b5e 55%, #95b89e 100%)" },
  { key: "suspense", label: "悬疑剧情", gradient: "linear-gradient(155deg, #181c28 0%, #323c54 55%, #67779c 100%)" },
  { key: "short", label: "短篇合集", gradient: "linear-gradient(155deg, #4f3224 0%, #8b5a3c 55%, #d4a373 100%)" },
  { key: "official_lore", label: "官方设定", gradient: "linear-gradient(155deg, #20284d 0%, #5e4c85 52%, #b56576 100%)" },
  { key: "other", label: "其他", gradient: "linear-gradient(155deg, #2b2938 0%, #4b4761 55%, #87829e 100%)" },
] as const;

export type NovelCategoryKey = (typeof NOVEL_CATEGORIES)[number]["key"];
export const NOVEL_CATEGORY_KEYS = NOVEL_CATEGORIES.map((c) => c.key) as NovelCategoryKey[];

const CAT_MAP = new Map<string, (typeof NOVEL_CATEGORIES)[number]>(NOVEL_CATEGORIES.map((c) => [c.key, c]));

export function novelCategoryInfo(key: string) {
  return CAT_MAP.get(key) ?? NOVEL_CATEGORIES[NOVEL_CATEGORIES.length - 1]!;
}

export const NOVEL_UPDATE_STATUS = {
  ongoing: "连载中",
  completed: "已完结",
  paused: "暂停更新",
} as const;
export type NovelUpdateStatus = keyof typeof NOVEL_UPDATE_STATUS;

export const NOVEL_PUB_STATUS = {
  draft: "草稿",
  pending: "审核中",
  published: "已发布",
  rejected: "未通过",
  suspended: "已下架",
  archived: "已撤回",
} as const;
export type NovelPublicationStatus = keyof typeof NOVEL_PUB_STATUS;

export const NOVEL_VISIBILITY = {
  public: "全站公开",
  owner_only: "仅站长可见",
} as const;
export type NovelVisibility = keyof typeof NOVEL_VISIBILITY;

export const NOVEL_CHAPTER_STATUS = {
  draft: "草稿",
  pending: "审核中",
  published: "已发布",
  rejected: "未通过",
  hidden: "已隐藏",
} as const;
export type NovelChapterStatus = keyof typeof NOVEL_CHAPTER_STATUS;

export function countWords(text: string): number {
  return [...text.replace(/\s+/g, "")].length;
}

export function formatWordCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")} 万字`;
  return `${n} 字`;
}

export interface ParsedChapter {
  title: string;
  body_text: string;
  word_count: number;
}

const CHAPTER_HEAD_RE =
  /^\s*(?:第[零一二三四五六七八九十百千万两〇0-9]{1,9}[章节回卷集篇部幕话](?:[\s　:：·—\-、].{0,55})?|(?:序章|楔子|引子|前言|后记|尾声|番外)(?:[\s　:：·—\-、].{0,50})?|Chapter\s+\d+(?:[\s:：\-].{0,55})?)\s*$/i;

function cleanChapterBody(lines: string[]): string {
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clipTitle(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  const chars = [...t];
  return chars.length > 80 ? chars.slice(0, 80).join("") : t;
}

/**
 * 解析 TXT 文本为章节列表（兼容 UTF-8 BOM、CRLF 及常见中英文章节标题）。
 * - 首章之前若存在正文，自动归入「序章」
 * - 若未检测到任何章节标题行，返回整篇作为「第1章」
 */
export function parseNovelTxt(raw: string): ParsedChapter[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const chapters: ParsedChapter[] = [];
  let curTitle: string | null = null;
  let curLines: string[] = [];

  const flush = () => {
    const body = cleanChapterBody(curLines);
    if (!body) return;
    const title = clipTitle(curTitle ?? "序章");
    chapters.push({ title, body_text: body, word_count: countWords(body) });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 72 && CHAPTER_HEAD_RE.test(trimmed)) {
      flush();
      curTitle = trimmed;
      curLines = [];
    } else {
      curLines.push(line);
    }
  }
  flush();

  if (chapters.length === 0) return [];
  if (chapters.length === 1 && curTitle === null) {
    chapters[0]!.title = "第1章";
  }
  return chapters;
}

/** 当 TXT 无章节号且较长时，按目标字数在段落边界切分 */
export function splitLongChapterText(raw: string, targetChars = 3000, titlePrefix = "第"): ParsedChapter[] {
  const clean = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return [];
  const paras = clean.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const out: ParsedChapter[] = [];
  let buf: string[] = [];
  let count = 0;

  const push = () => {
    if (!buf.length) return;
    const body = buf.join("\n\n");
    out.push({ title: `${titlePrefix}${out.length + 1}章`, body_text: body, word_count: countWords(body) });
    buf = [];
    count = 0;
  };

  for (const p of paras) {
    const len = countWords(p);
    if (count > 0 && count + len > targetChars) push();
    buf.push(p);
    count += len;
  }
  push();
  return out;
}

export const READER_THEMES = [
  { key: "paper", label: "羊皮纸", bg: "#f4ecd8", text: "#3b2f23", accent: "#a85d34", isDark: false },
  { key: "green", label: "护眼绿", bg: "#cce2cf", text: "#1e3325", accent: "#2d7d4f", isDark: false },
  { key: "white", label: "极简白", bg: "#fafbfc", text: "#1f2328", accent: "#6d5dfc", isDark: false },
  { key: "warm-pink", label: "樱花暖粉", bg: "#f7ebef", text: "#3a252d", accent: "#c95b7d", isDark: false },
  { key: "sepia-dark", label: "深咖暖夜", bg: "#26211d", text: "#cbbfb0", accent: "#d99b66", isDark: true },
  { key: "dark", label: "极夜深黑", bg: "#121318", text: "#b8bdc7", accent: "#c7a4ff", isDark: true },
] as const;

export type ReaderThemeKey = (typeof READER_THEMES)[number]["key"];
export type ReaderFontKey = "sans" | "serif" | "kai" | "round";
export type ReaderWidthKey = "narrow" | "medium" | "wide";
export type ReaderAlignKey = "justify" | "left";
export type ReaderModeKey = "scroll" | "page";

export interface ReaderPrefs {
  theme: ReaderThemeKey;
  lastLightTheme: "paper" | "green" | "white" | "warm-pink";
  lastDarkTheme: "sepia-dark" | "dark";
  fontSize: number;
  lineHeight: number;
  paraGap: number;
  fontFamily: ReaderFontKey;
  indent: boolean;
  pageWidth: ReaderWidthKey;
  textAlign: ReaderAlignKey;
  readMode: ReaderModeKey;
  brightness: number;
  warmth: number;
  autoScrollSpeed: number;
}

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  theme: "paper",
  lastLightTheme: "paper",
  lastDarkTheme: "dark",
  fontSize: 18,
  lineHeight: 1.85,
  paraGap: 0.9,
  fontFamily: "sans",
  indent: true,
  pageWidth: "medium",
  textAlign: "justify",
  readMode: "scroll",
  brightness: 100,
  warmth: 0,
  autoScrollSpeed: 2,
};

export function isDarkReaderTheme(t: ReaderThemeKey): boolean {
  return t === "sepia-dark" || t === "dark";
}
