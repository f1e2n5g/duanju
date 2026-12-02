import { api, ApiError, CSRF_HEADER } from "./api";

/**
 * 影片上传（会员投稿与后台共用）。
 * - 格式：常见视频容器都可以（mp4 / mov / m4v / 3gp / webm / mkv / avi / flv / ts / mts / mpg / wmv），
 *   编码 HEVC(H.265)、H.264、VP9、AV1、ProRes 等都可以，服务端统一转成 H.264 播放。
 * - 每个分片先读进内存再发送：iPhone 相册影片是临时导出的文件，直接以文件切片发送时偶尔会失败或卡住；
 *   读成固定长度的数据后，浏览器一定会带正确的 Content-Length。每片失败自动重试 3 次。
 */
export const VIDEO_ACCEPT = "video/*,.mp4,.mov,.m4v,.3gp,.webm,.mkv,.avi,.flv,.ts,.mts,.m2ts,.mpg,.mpeg,.wmv";
export const VIDEO_FORMATS_TEXT = "支持 MP4、MOV（含 iPhone 的 HEVC/H.265）、M4V、3GP、WebM、MKV、AVI、FLV、TS/MTS、MPG、WMV";

const EXT_MIME: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", "3gp": "video/3gpp", webm: "video/webm", mkv: "video/x-matroska",
  avi: "video/x-msvideo", flv: "video/x-flv", ts: "video/mp2t", mts: "video/mp2t", m2ts: "video/mp2t", mpg: "video/mpeg", mpeg: "video/mpeg", wmv: "video/x-ms-wmv",
};

export function videoMime(f: File): string {
  if (/^video\/[a-z0-9.+-]+$/i.test(f.type)) return f.type.toLowerCase();
  return EXT_MIME[f.name.toLowerCase().split(".").pop() ?? ""] ?? "application/octet-stream";
}

const PART_TIMEOUT_MS = 5 * 60_000;

async function readPart(f: File, start: number, end: number): Promise<ArrayBuffer> {
  try {
    const buf = await f.slice(start, end).arrayBuffer();
    if (buf.byteLength !== end - start) throw new Error("short read");
    return buf;
  } catch {
    throw new ApiError("NETWORK_ERROR", "手机没能读出这个影片文件。请先把影片保存到相册或“文件”，再重新选择；在 QQ/微信里打开时，请改用 Safari 或系统浏览器上传", 0);
  }
}

export async function uploadVideo(
  f: File,
  contentId: string,
  onProgress: (percent: number, partNo: number, partCount: number) => void,
): Promise<{ upload_id: string; asset_id: string }> {
  const u = await api<{ upload_id: string; part_size: number; part_count: number }>("POST", "/uploads", {
    purpose: "official_video", content_id: contentId, file_name: f.name || "video", declared_mime: videoMime(f), size_bytes: f.size,
  });
  const { upload_id, part_size, part_count } = u.data;
  let completing = false;
  try {
    const parts: Array<{ part_number: number; etag: string }> = [];
    for (let n = 1; n <= part_count; n++) {
      onProgress(Math.round(((n - 1) / part_count) * 100), n, part_count);
      const data = await readPart(f, (n - 1) * part_size, Math.min(f.size, n * part_size));
      let etag = "";
      for (let attempt = 1; !etag; attempt++) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), PART_TIMEOUT_MS);
        let res: Response | null = null;
        try {
          res = await fetch(`/api/v1/uploads/${upload_id}/parts/${n}`, { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1" }, body: data, signal: ctl.signal });
        } catch {
          res = null;
        } finally {
          clearTimeout(timer);
        }
        if (res?.ok) {
          etag = (await res.json()).data.etag;
          break;
        }
        const j = res ? await res.json().catch(() => null) : null;
        // 4xx（除 408/429）重试也没用，直接报错
        const fatal = res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        if (fatal || attempt >= 3) {
          if (!res) throw new ApiError("NETWORK_ERROR", "上传中断：网络不稳定，请换到稳定的网络（如 Wi-Fi）后重试；在 QQ/微信内打开失败时，请改用 Safari 或系统浏览器", 0);
          throw new ApiError(j?.error?.code ?? "NETWORK_ERROR", `上传失败（HTTP ${res.status}）${j?.error?.message ? `：${j.error.message}` : ""}`, res.status, j?.error?.details);
        }
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
      parts.push({ part_number: n, etag });
    }
    onProgress(100, part_count, part_count);
    completing = true;
    const completed = await api<{asset_id:string}>("POST", `/uploads/${upload_id}/complete`, { parts });
    return { upload_id, asset_id: completed.data.asset_id };
  } catch (e) {
    // 分片失败就立即释放这次上传任务，避免占用名额导致后续一直“操作太频繁”
    if (!completing) void api("DELETE", `/uploads/${upload_id}`).catch(() => undefined);
    if (e instanceof ApiError && (e.details as { reason?: string } | undefined)?.reason === "unrecognized_video_container") {
      throw new ApiError(e.code, `无法识别这个影片文件。${VIDEO_FORMATS_TEXT}`, e.status, e.details);
    }
    throw e;
  }
}
