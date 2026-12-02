/**
 * AI 续写分享：把续写内容画成竖版长图（1080 宽），可下载或用系统分享面板发出去；也可复制文字。
 * 纯前端 Canvas 绘制，不上传服务器。
 */
export interface ShareCard {
  novelTitle: string;
  chapterNo: number;
  direction?: string;
  text: string;
  author?: string;
}

const W = 1080;
const PAD = 84;
const FONT = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif';
const SERIF = '"Songti SC","STSong","Noto Serif CJK SC","Source Han Serif SC","SimSun",serif';
const MAX_CHARS = 6000;

/** 按像素宽度断行（中文逐字，英文单词尽量不拆） */
function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    let line = "　　"; // 首行缩进两格
    for (const ch of Array.from(p)) {
      if (ctx.measureText(line + ch).width > maxW) {
        out.push(line);
        line = ch;
      } else line += ch;
    }
    if (line.trim()) out.push(line);
    out.push(""); // 段落间空行
  }
  if (out.at(-1) === "") out.pop();
  return out;
}

export async function renderShareImage(card: ShareCard): Promise<Blob> {
  const body = Array.from(card.text).length > MAX_CHARS ? Array.from(card.text).slice(0, MAX_CHARS).join("") + "……" : card.text;
  const measure = document.createElement("canvas").getContext("2d")!;
  const bodySize = 38;
  const lineH = 68;
  measure.font = `${bodySize}px ${SERIF}`;
  const lines = wrap(measure, body, W - PAD * 2);
  measure.font = `30px ${FONT}`;
  const dirLines = card.direction ? wrap(measure, `读者想看：${card.direction}`, W - PAD * 2 - 40).map((l) => l.replace(/^　　/, "")) : [];

  const headH = 300 + (dirLines.length ? dirLines.length * 46 + 50 : 0);
  const bodyH = lines.reduce((h, l) => h + (l === "" ? lineH * 0.45 : lineH), 0);
  const footH = 220;
  const H = Math.ceil(headH + bodyH + footH);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  // 纸张背景 + 顶部渐层
  ctx.fillStyle = "#f7f1e5";
  ctx.fillRect(0, 0, W, H);
  const g = ctx.createLinearGradient(0, 0, W, 260);
  g.addColorStop(0, "#1f2a44");
  g.addColorStop(1, "#c8624a");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, 250);

  ctx.fillStyle = "rgba(255,255,255,.85)";
  ctx.font = `28px ${FONT}`;
  ctx.fillText("✨ AI 续写 · 武凯凯武主群", PAD, 84);
  ctx.fillStyle = "#fff";
  ctx.font = `bold 52px ${FONT}`;
  let title = `《${card.novelTitle}》`;
  while (ctx.measureText(title).width > W - PAD * 2 && title.length > 4) title = title.slice(0, -2) + "…";
  ctx.fillText(title, PAD, 162);
  ctx.fillStyle = "rgba(255,255,255,.85)";
  ctx.font = `30px ${FONT}`;
  ctx.fillText(`接第 ${card.chapterNo} 章往下写${card.author ? ` · ${card.author} 的续写` : ""}`, PAD, 214);

  let y = 300;
  if (dirLines.length) {
    const boxH = dirLines.length * 46 + 30;
    ctx.fillStyle = "#efe4cf";
    if (typeof ctx.roundRect === "function") {
      ctx.beginPath();
      ctx.roundRect(PAD, y - 40, W - PAD * 2, boxH, 16);
      ctx.fill();
    } else ctx.fillRect(PAD, y - 40, W - PAD * 2, boxH);
    ctx.fillStyle = "#7a5a3a";
    ctx.font = `30px ${FONT}`;
    for (const l of dirLines) {
      ctx.fillText(l, PAD + 20, y);
      y += 46;
    }
    y += 50;
  }

  ctx.fillStyle = "#2f2419";
  ctx.font = `${bodySize}px ${SERIF}`;
  for (const l of lines) {
    if (l === "") { y += lineH * 0.45; continue; }
    ctx.fillText(l, PAD, y);
    y += lineH;
  }

  // 页脚
  const fy = H - 150;
  ctx.strokeStyle = "rgba(91,68,43,.25)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(PAD, fy);
  ctx.lineTo(W - PAD, fy);
  ctx.stroke();
  ctx.fillStyle = "#7a6855";
  ctx.font = `28px ${FONT}`;
  ctx.fillText("以上内容由 AI 续写生成，非原作情节，仅供娱乐", PAD, fy + 56);
  ctx.fillStyle = "#a85d34";
  ctx.font = `bold 30px ${FONT}`;
  ctx.fillText(`来武凯凯武主群一起追更 · ${location.host}`, PAD, fy + 104);

  return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png"));
}

export function shareFileName(card: ShareCard) {
  return `AI续写-${card.novelTitle.replace(/[\\/:*?"<>|\s]+/g, "").slice(0, 20)}-第${card.chapterNo}章.png`;
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 用系统分享面板发图片（手机）；不支持时返回 false，由调用方改为下载 */
export async function shareImage(blob: Blob, card: ShareCard): Promise<boolean> {
  const file = new File([blob], shareFileName(card), { type: "image/png" });
  const data: ShareData = { files: [file], title: `《${card.novelTitle}》AI 续写`, text: `我在武凯凯武主群让 AI 续写了《${card.novelTitle}》 ${location.origin}/novels` };
  if (typeof navigator.canShare === "function" && navigator.canShare(data)) {
    try {
      await navigator.share(data);
      return true;
    } catch (e) {
      if ((e as Error).name === "AbortError") return true; // 用户自己取消
    }
  }
  return false;
}

export function shareText(card: ShareCard) {
  return `《${card.novelTitle}》AI 续写（接第 ${card.chapterNo} 章）\n\n${card.text.trim()}\n\n—— 由 AI 续写生成，非原作情节 · 武凯凯武主群 ${location.origin}/novels`;
}

export async function copyText(t: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    // 旧浏览器 / 非安全上下文退回 execCommand
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}
