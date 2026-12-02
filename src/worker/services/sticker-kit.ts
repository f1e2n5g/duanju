import { buildZip, readZipEntries, readZipFile } from "../lib/zip";

/**
 * 微信表情素材包识别（表情开放平台的标准目录）：
 *   main-xxx/    表情原图（会员真正要用的，通常 240 或 640 见方 PNG / GIF）
 *   banner-xxx/  横幅 → 商品封面
 *   thumb-xxx/   聊天面板小图标 → 商城预览（尺寸小，兑换前不泄露原图）
 *   其余文件（总览图等）忽略
 * 没有 main 目录时返回 null，按普通压缩包处理。
 */
export interface KitImage {
  name: string; // 原文件名（不含目录）
  data: Uint8Array;
  mime: string;
  ext: string;
}
export interface StickerKit {
  stickers: KitImage[];
  banner: KitImage | null;
  thumbs: KitImage[];
}

const MAX_STICKERS = 48;
const MAX_IMAGE = 5 * 1024 * 1024;

function sniff(b: Uint8Array): { mime: string; ext: string } | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { mime: "image/gif", ext: "gif" };
  return null;
}

export async function extractStickerKit(buf: Uint8Array): Promise<StickerKit | null> {
  const entries = readZipEntries(buf);
  if (!entries) return null;
  const groups = { main: [] as typeof entries, banner: [] as typeof entries, thumb: [] as typeof entries };
  for (const e of entries) {
    if (e.name.endsWith("/") || e.name.includes("__MACOSX/") || /(^|\/)\./.test(e.name)) continue;
    if (!/\.(png|gif)$/i.test(e.name) || e.size > MAX_IMAGE) continue;
    const dirs = e.name.split("/").slice(0, -1).map((d) => d.toLowerCase());
    const g = dirs.some((d) => d.startsWith("main")) ? "main" : dirs.some((d) => d.startsWith("banner")) ? "banner" : dirs.some((d) => d.startsWith("thumb")) ? "thumb" : null;
    if (g) groups[g].push(e);
  }
  if (!groups.main.length || groups.main.length > MAX_STICKERS) return null;
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en");
  const load = async (list: typeof entries) => {
    const out: KitImage[] = [];
    for (const e of [...list].sort(byName)) {
      const data = await readZipFile(buf, e);
      const t = data && sniff(data);
      if (data && t) out.push({ name: e.name.slice(e.name.lastIndexOf("/") + 1), data, ...t });
    }
    return out;
  };
  const stickers = await load(groups.main);
  if (!stickers.length) return null;
  const [banner] = await load(groups.banner.slice(0, 1));
  const thumbs = await load(groups.thumb.slice(0, 12));
  return { stickers, banner: banner ?? null, thumbs };
}

const GUIDE = `【安装说明】

这是一套表情，共 {N} 张，图片在本压缩包里。微信、QQ、抖音私信都能用。
先把图片保存到手机相册，再按下面的方法添加。

■ 微信
方法一：聊天框点「表情」→「♡」→「＋」→ 从相册选择图片 → 完成。
方法二：把图片发给「文件传输助手」，点开这张图，长按 →「添加到表情」。
电脑微信：把图片拖进聊天窗口发送，右键这张图 →「添加到表情」。

■ QQ
方法一：聊天框点「表情」→「♡」（收藏的表情）→「＋」→ 从相册选择图片。
方法二：把图片发给「我的电脑」或好友，长按聊天里的这张图 →「添加到表情」。

■ 抖音私信
把图片发给好友（或发到自己的群聊），长按聊天里的这张图 →「添加到表情」，
之后在私信的表情面板「♡」里就能直接用。
（各 App 版本不同，按钮名称可能略有差别。）

■ 更方便的方式
在网站「积分商城 → 我的兑换 → 查看表情」可以直接长按保存，不用下载压缩包。

仅限个人使用，请勿转售或二次分发。
`;

/** 会员下载用的精简包：只放表情原图（按顺序编号）+ 安装说明 */
export function buildMemberPack(title: string, stickers: KitImage[]): Uint8Array {
  const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").trim().slice(0, 40) || "表情";
  const files = stickers.map((s, i) => ({ name: `${safe}/${String(i + 1).padStart(2, "0")}.${s.ext}`, data: s.data }));
  files.push({ name: `${safe}/安装说明.txt`, data: new TextEncoder().encode("﻿" + GUIDE.replace("{N}", String(stickers.length)).replace(/\n/g, "\r\n")) });
  return buildZip(files);
}
