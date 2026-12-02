/**
 * 读取文件头判断真实格式（扩展名与浏览器给的 MIME 都不可信）。
 * 影片只判断“容器”，编码（H.264 / HEVC / VP9 / AV1 / ProRes…）一律交给转档工具，统一转成 H.264 HLS。
 */

const ascii = (b: Uint8Array, s: number, e: number) => String.fromCharCode(...b.slice(s, Math.min(e, b.length)));
const has = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const findAscii = (b: Uint8Array, s: string, limit = b.length) => {
  const t = new TextEncoder().encode(s);
  outer: for (let i = 0; i + t.length <= Math.min(limit, b.length); i++) {
    for (let j = 0; j < t.length; j++) if (b[i + j] !== t[j]) continue outer;
    return true;
  }
  return false;
};

/** 需要读取的文件头长度（MPEG-TS 需要看到第 3 个包） */
export const VIDEO_SNIFF_BYTES = 600;

/** 视频容器：mp4 / mov / m4v / 3gp / webm / mkv / avi / flv / mpeg-ts / m2ts / mpeg-ps / wmv */
export function sniffVideo(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  const box = ascii(b, 4, 8);
  if (box === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("3g2")) return "video/3gpp2";
    if (brand.startsWith("3gp") || brand.startsWith("3ge") || brand.startsWith("3gg")) return "video/3gpp";
    // HEIF / AVIF 图片也是 ftyp 开头，不是视频
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis"].includes(brand)) return null;
    return "video/mp4";
  }
  if (["moov", "mdat", "wide", "free", "skip", "pnot"].includes(box)) return "video/quicktime";
  if (has(b, [0x1a, 0x45, 0xdf, 0xa3])) return findAscii(b, "webm", 64) ? "video/webm" : "video/x-matroska";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "AVI ") return "video/x-msvideo";
  if (ascii(b, 0, 3) === "FLV" && b[3] === 1) return "video/x-flv";
  if (has(b, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) return "video/x-ms-wmv";
  if (has(b, [0x00, 0x00, 0x01, 0xba])) return "video/mpeg";
  if (b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47) return "video/mp2t";
  if (b[4] === 0x47 && b[196] === 0x47 && b[388] === 0x47) return "video/mp2t"; // M2TS / AVCHD .mts（192 字节包）
  return null;
}

/** 社区图片：jpeg / png / gif / webp（HEIC 由前端先转成 JPEG） */
export function sniffImage(b: Uint8Array): string | null {
  if (has(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (has(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** 社区音频：只收浏览器（含 iPhone Safari、微信）能直接播放的格式 */
export function sniffAudio(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (ascii(b, 0, 3) === "ID3") return "audio/mpeg";
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) {
    // MPEG 音频帧（mp3）或 ADTS（aac）：layer 位 00 为 ADTS
    return (b[1]! & 0x06) === 0 ? "audio/aac" : "audio/mpeg";
  }
  if (ascii(b, 4, 8) === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (["M4A ", "M4B ", "M4P ", "mp42", "isom", "mp41", "iso2", "iso4", "iso5", "iso6", "dash", "MSNV", "f4a ", "F4A "].includes(brand) || brand.startsWith("3gp")) return "audio/mp4";
    return null;
  }
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(b, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(b, 0, 4) === "fLaC") return "audio/flac";
  if (has(b, [0x1a, 0x45, 0xdf, 0xa3]) && findAscii(b, "webm", 64)) return "audio/webm";
  return sniffMp3Deep(b);
}

/** MPEG Layer III 帧头 → 帧长（字节）；不是有效帧返回 0 */
function mpegFrameLen(b: Uint8Array, i: number): number {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return 0;
  const ver = (b[i + 1]! >> 3) & 3, layer = (b[i + 1]! >> 1) & 3, br = b[i + 2]! >> 4, sr = (b[i + 2]! >> 2) & 3, pad = (b[i + 2]! >> 1) & 1;
  if (ver === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) return 0;
  const v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const rates = ver === 3 ? [44100, 48000, 32000] : ver === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
  const kbps = (ver === 3 ? v1 : v2)[br]!;
  return Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / rates[sr]!) + pad;
}

/** 开头有填充、垃圾数据或靠后 ID3 的 MP3：在前 256KB 内找 ID3 或连续两个有效帧 */
function sniffMp3Deep(b: Uint8Array): string | null {
  const end = Math.min(b.length - 4, 256 * 1024);
  for (let i = 0; i < end; i++) {
    if (b[i] === 0x49 && b[i + 1] === 0x44 && b[i + 2] === 0x33 && b[i + 3]! < 5) return "audio/mpeg";
    const n = mpegFrameLen(b, i);
    if (n > 20 && mpegFrameLen(b, i + n) > 20) return "audio/mpeg";
  }
  return null;
}

/**
 * 读取 PNG / JPEG / WebP 的像素尺寸（只看文件头，不解码）。读不出返回 null。
 * animated = WebP 动图（头像不收动图）。
 */
export function imageDimensions(b: Uint8Array, mime: string): { width: number; height: number; animated: boolean } | null {
  if (mime === "image/png") {
    if (b.length < 24 || ascii(b, 12, 16) !== "IHDR") return null;
    const w = ((b[16]! << 24) | (b[17]! << 16) | (b[18]! << 8) | b[19]!) >>> 0;
    const h = ((b[20]! << 24) | (b[21]! << 16) | (b[22]! << 8) | b[23]!) >>> 0;
    // acTL 出现在 IDAT 之前 = APNG 动图
    return { width: w, height: h, animated: findAscii(b, "acTL", Math.min(b.length, 4096)) };
  }
  if (mime === "image/webp") {
    if (b.length < 30) return null;
    const chunk = ascii(b, 12, 16);
    if (chunk === "VP8 ") return { width: ((b[26]! | (b[27]! << 8)) & 0x3fff), height: ((b[28]! | (b[29]! << 8)) & 0x3fff), animated: false };
    if (chunk === "VP8L") {
      const w = 1 + (((b[22]! & 0x3f) << 8) | b[21]!);
      const h = 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6));
      return { width: w, height: h, animated: false };
    }
    if (chunk === "VP8X") {
      const w = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16));
      const h = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16));
      return { width: w, height: h, animated: (b[20]! & 0x02) !== 0 };
    }
    return null;
  }
  if (mime === "image/jpeg") {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]!, animated: false };
      }
      i += 2 + ((b[i + 2]! << 8) | b[i + 3]!);
    }
    return null;
  }
  return null;
}
